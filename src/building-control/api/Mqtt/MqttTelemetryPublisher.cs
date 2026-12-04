using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Devices.Contracts;
using MQTTnet;
using MQTTnet.Protocol;

public sealed class MqttTelemetryPublisher : IHostedService
{
    private readonly ILogger<MqttTelemetryPublisher> logger;
    private readonly IConfiguration configuration;
    private readonly BuildingRuntimeRegistry? runtimes;
    private readonly ISimulatedDeviceConnector? legacySimulator;
    private readonly BuildingDesignStore? legacyDesignStore;
    private readonly Guid legacyBuildingId;
    private readonly MqttCredentials? credentials;
    private readonly BuildingTelemetryRepublisher buildingRepublisher = new();
    private readonly HeartbeatScheduler heartbeatScheduler = new();
    private IMqttClient? client;
    private Channel<(Guid BuildingId, ControllerState State)>? outbound;
    private CancellationTokenSource? publisherCts;
    private Task? publisherTask;
    private readonly object statusGate = new();
    private bool mqttConnected;
    private bool mqttTlsFailure;
    private DateTimeOffset? lastMqttConnectedAt;
    private long nextCleanupTicks;
    private bool initialStatePublished;

    public MqttTelemetryPublisher(ILogger<MqttTelemetryPublisher> logger, IConfiguration configuration,
        BuildingRuntimeRegistry runtimes)
    {
        this.logger = logger;
        this.configuration = configuration;
        this.runtimes = runtimes;
        credentials = MqttCredentials.FromConfiguration(configuration["Mqtt:Username"], configuration["Mqtt:Password"]);
    }

    public MqttTelemetryPublisher(ILogger<MqttTelemetryPublisher> logger, IConfiguration configuration,
        ISimulatedDeviceConnector simulator, BuildingDesignStore designStore)
    {
        this.logger = logger;
        this.configuration = configuration;
        legacySimulator = simulator;
        legacyDesignStore = designStore;
        legacyBuildingId = designStore.BuildingId;
        credentials = MqttCredentials.FromConfiguration(configuration["Mqtt:Username"], configuration["Mqtt:Password"]);
    }

    public DeviceTransportStatus Status
    {
        get
        {
            lock (statusGate)
            {
                return new DeviceTransportStatus(
                    mqttConnected,
                    true,
                    lastMqttConnectedAt,
                    mqttConnected ? "MQTT connected" : mqttTlsFailure
                        ? "MQTT TLS unavailable; HTTP control remains available"
                        : "MQTT unavailable; HTTP control remains available");
            }
        }
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        outbound = Channel.CreateBounded<(Guid BuildingId, ControllerState State)>(new BoundedChannelOptions(128)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.DropOldest
        });
        publisherCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        publisherTask = RunAsync(publisherCts.Token);
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        publisherCts?.Cancel();
        if (publisherTask is not null)
        {
            try { await publisherTask.WaitAsync(cancellationToken); }
            catch (OperationCanceledException) { }
        }
        if (client is not null)
        {
            if (client.IsConnected)
            {
                foreach (var runtime in RuntimeTargets())
                {
                    foreach (var controller in runtime.Simulator.GetControllers())
                    {
                        await PublishRetainedAsync(runtime.BuildingId, controller with
                        {
                            Status = ControllerStatus.Offline,
                            Revision = controller.Revision + 1,
                            LastSeen = DateTimeOffset.UtcNow
                        }, requireCurrent: false);
                    }
                }
            }
            await client.DisconnectAsync(cancellationToken: cancellationToken);
        }
    }

    public Task PublishAsync(Guid buildingId, ControllerState state)
    {
        buildingRepublisher.MarkChanged(buildingId);
        outbound?.Writer.TryWrite((buildingId, state));
        return Task.CompletedTask;
    }

    public Task PublishAsync(ControllerState state) => PublishAsync(legacyBuildingId, state);

    public void RequestInitialStatePublication(Guid buildingId) => buildingRepublisher.Register(buildingId);

    public void RequestCleanup() => Interlocked.Exchange(ref nextCleanupTicks, 0);

    private async Task RunAsync(CancellationToken cancellationToken)
    {
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                if (client is null || !client.IsConnected)
                    await ConnectAsync(cancellationToken);

                if (client is not null && client.IsConnected)
                {
                    bool publishInitial;
                    lock (statusGate) publishInitial = !initialStatePublished;
                    if (publishInitial)
                    {
                        var connectedClient = client;
                        var published = true;
                        foreach (var runtime in RuntimeTargets())
                            foreach (var controller in runtime.Simulator.GetControllers())
                                published &= await PublishRetainedAsync(runtime.BuildingId, controller);
                        lock (statusGate)
                            initialStatePublished = published && ReferenceEquals(client, connectedClient) &&
                                connectedClient.IsConnected;
                    }

                    await buildingRepublisher.PublishPendingAsync(PublishCurrentBuildingAsync);
                    if (outbound is not null)
                    {
                        for (var processed = 0; processed < 128 && outbound.Reader.TryRead(out var update); processed++)
                        {
                            await PublishRetainedAsync(update.BuildingId, update.State);
                        }
                    }
                    await heartbeatScheduler.PublishDueAsync(DateTimeOffset.UtcNow, async () =>
                    {
                        foreach (var runtime in RuntimeTargets())
                            foreach (var controller in runtime.Simulator.GetControllers())
                                await PublishTelemetryAsync(runtime.BuildingId, controller, heartbeat: true);
                    });
                    if (DateTime.UtcNow.Ticks >= Interlocked.Read(ref nextCleanupTicks))
                    {
                        Interlocked.Exchange(ref nextCleanupTicks, DateTime.UtcNow.AddSeconds(5).Ticks);
                        try
                        {
                            await ProcessCleanupAsync(cancellationToken);
                        }
                        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                        {
                            throw;
                        }
                        catch (Exception exception)
                        {
                            logger.LogWarning(exception, "Could not read or update MQTT cleanup work; it will be retried");
                        }
                    }
                }
                await Task.Delay(TimeSpan.FromMilliseconds(250), cancellationToken);
            }
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "MQTT publisher stopped unexpectedly; HTTP control remains available");
        }
    }

    private async Task ConnectAsync(CancellationToken cancellationToken)
    {
        var configuringTls = true;
        var certificateRejected = false;
        try
        {
            if (client is null)
            {
                var created = new MqttClientFactory().CreateMqttClient();
                created.ApplicationMessageReceivedAsync += HandleCommandAsync;
                created.DisconnectedAsync += _ =>
                {
                    lock (statusGate)
                    {
                        if (ReferenceEquals(client, created))
                        {
                            mqttConnected = false;
                            initialStatePublished = false;
                        }
                    }
                    return Task.CompletedTask;
                };
                client = created;
            }
            var host = configuration["Mqtt:Host"] ?? "localhost";
            var port = configuration.GetValue("Mqtt:Port", 8883);
            var chainPolicy = MqttTls.CreateChainPolicy(configuration["Mqtt:CaCertificatePath"]);
            configuringTls = false;
            var builder = new MqttClientOptionsBuilder()
                .WithTcpServer(host, port)
                .WithTlsOptions(tls => tls.UseTls()
                    .WithCertificateValidationHandler(args =>
                    {
                        var valid = MqttTls.Validate(args.Certificate, args.SslPolicyErrors, chainPolicy, args.Chain);
                        certificateRejected = !valid;
                        return valid;
                    }));
            if (credentials is not null) builder.WithCredentials(credentials.Username, credentials.Password);
            var options = builder.Build();
            await client.ConnectAsync(options, cancellationToken);
            await client.SubscribeAsync("buildings/+/controllers/+/commands");
            lock (statusGate)
            {
                mqttConnected = true;
                mqttTlsFailure = false;
                lastMqttConnectedAt = DateTimeOffset.UtcNow;
            }
            logger.LogInformation("MQTT broker connected at {Host}:{Port}", host, port);
        }
        catch (Exception exception)
        {
            lock (statusGate)
            {
                mqttConnected = false;
                mqttTlsFailure = configuringTls || certificateRejected || MqttTls.IsAuthenticationFailure(exception);
            }
            client?.Dispose();
            client = null;
            logger.LogDebug(exception, "MQTT broker unavailable; HTTP control remains available");
        }
    }

    private async Task<bool> PublishCurrentBuildingAsync(Guid buildingId)
    {
        if (!TryGetRuntime(buildingId, out var simulator, out _)) return false;
        var published = true;
        foreach (var controller in simulator.GetControllers())
            published &= await PublishRetainedAsync(buildingId, controller, requireAcknowledgement: true);
        return published && client is { IsConnected: true };
    }

    private async Task<bool> PublishRetainedAsync(Guid buildingId, ControllerState state,
        bool requireCurrent = true, bool requireAcknowledgement = false)
        => await PublishTelemetryAsync(buildingId, state, heartbeat: false, requireCurrent, requireAcknowledgement);

    private async Task<bool> PublishTelemetryAsync(Guid buildingId, ControllerState state, bool heartbeat,
        bool requireCurrent = true, bool requireAcknowledgement = false)
    {
        var mqttClient = client;
        if (mqttClient is null || !mqttClient.IsConnected) return false;
        if (!TryGetRuntime(buildingId, out var simulator, out _)) return false;
        if (requireCurrent && simulator.GetController(state.Id)?.Revision != state.Revision) return false;
        try
        {
            var message = CreateTelemetryMessage(buildingId, state, heartbeat, requireAcknowledgement);
            var result = await mqttClient.PublishAsync(message);
            if (!result.IsSuccess) return false;
            lock (statusGate)
            {
                mqttConnected = true;
                lastMqttConnectedAt = DateTimeOffset.UtcNow;
            }

            return true;
        }
        catch (Exception exception)
        {
            lock (statusGate) mqttConnected = false;
            logger.LogDebug(exception, "MQTT publish failed; will retry on reconnect");
            return false;
        }
    }

    private static MqttApplicationMessage CreateTelemetryMessage(Guid buildingId, ControllerState state,
        bool heartbeat, bool requireAcknowledgement)
    {
        var telemetry = new DeviceTelemetry(Guid.NewGuid().ToString("N"), state.Id,
            heartbeat ? "heartbeat" : state.Faults.Count == 0 ? "state.changed" : "fault.changed",
            DateTimeOffset.UtcNow, state);
        var json = JsonSerializer.Serialize(telemetry, new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            Converters = { new JsonStringEnumConverter() }
        });
        var builder = new MqttApplicationMessageBuilder()
            .WithTopic($"buildings/{buildingId:D}/controllers/{state.Id}/telemetry")
            .WithPayload(Encoding.UTF8.GetBytes(json));
        if (!heartbeat) builder.WithRetainFlag();
        if (requireAcknowledgement)
            builder.WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce);
        return builder.Build();
    }

    private async Task ProcessCleanupAsync(CancellationToken cancellationToken)
    {
        var mqttClient = client;
        if (mqttClient is null || !mqttClient.IsConnected) return;
        foreach (var runtime in RuntimeTargets())
        {
            await ControllerCleanupProcessor.ProcessAsync(runtime.Store, runtime.Simulator, async (controllerId, token) =>
            {
                var message = new MqttApplicationMessageBuilder()
                    .WithTopic($"buildings/{runtime.BuildingId:D}/controllers/{controllerId}/telemetry")
                    .WithPayload(Array.Empty<byte>())
                    .WithQualityOfServiceLevel(MqttQualityOfServiceLevel.AtLeastOnce)
                    .WithRetainFlag()
                    .Build();
                var result = await mqttClient.PublishAsync(message, token);
                if (!result.IsSuccess)
                    throw new InvalidOperationException($"MQTT cleanup was rejected: {result.ReasonCode}.");
            }, logger, cancellationToken);
        }
    }

    private async Task PublishAckAsync(Guid buildingId, string controllerId, string commandId, DeviceCommandAck ack)
    {
        if (client is null || !client.IsConnected) return;
        var ackJson = JsonSerializer.Serialize(ack, new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            Converters = { new JsonStringEnumConverter() }
        });
        var ackMessage = new MqttApplicationMessageBuilder()
            .WithTopic($"buildings/{buildingId:D}/controllers/{controllerId}/commands/{commandId}/ack")
            .WithPayload(Encoding.UTF8.GetBytes(ackJson))
            .Build();
        await client.PublishAsync(ackMessage);
    }

    private async Task HandleCommandAsync(MqttApplicationMessageReceivedEventArgs args)
    {
        try
        {
            var json = Encoding.UTF8.GetString(args.ApplicationMessage.Payload);
            var command = JsonSerializer.Deserialize<DeviceCommand>(json,
                new JsonSerializerOptions(JsonSerializerDefaults.Web)
                {
                    Converters = { new JsonStringEnumConverter() }
                });
            if (command is null ||
                string.IsNullOrWhiteSpace(command.CommandId) ||
                string.IsNullOrWhiteSpace(command.ControllerId) ||
                string.IsNullOrWhiteSpace(command.Action))
                return;

            if (!MqttCommandRouting.IsValid(args.ApplicationMessage.Topic, command, out var buildingId) ||
                !TryGetRuntime(buildingId, out var simulator, out _))
            {
                logger.LogWarning("Rejected an MQTT command with an invalid topic, controller or command ID");
                return;
            }

            ControllerState? state = null;
            var accepted = false;
            var message = "Unsupported command";

            if (command.Action.Equals("trigger", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrWhiteSpace(command.RoomId))
            {
                var result = simulator.TriggerSensorForController(command.ControllerId, command.RoomId, out state);
                accepted = result == SensorTriggerResult.Triggered;
                message = result switch
                {
                    SensorTriggerResult.Triggered => "Sensor triggered",
                    SensorTriggerResult.SensorFaulted => "Room sensor has an active fault",
                    _ => "Room is not owned by the addressed controller"
                };
            }
            else if (command.Action.Equals("reset", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrWhiteSpace(command.RoomId))
            {
                accepted = simulator.ResetSensorForController(command.ControllerId, command.RoomId, out state);
                message = accepted ? "Sensor reset" : "Room is not owned by the addressed controller";
            }
            else if (command.Action.Equals("add-fault", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrWhiteSpace(command.Scope) &&
                !string.IsNullOrWhiteSpace(command.TargetId))
            {
                var request = new FaultRequest(
                    command.Scope,
                    command.TargetId,
                    string.IsNullOrWhiteSpace(command.Description) ? $"Simulated {command.Scope} fault" : command.Description);
                if (!simulator.IsFaultTargetOwnedBy(command.ControllerId, request))
                {
                    message = "Fault target is not owned by the addressed controller";
                }
                else
                {
                    var result = simulator.AddFault(command.ControllerId, request, out state);
                    accepted = result == FaultMutationResult.Added;
                    message = result switch
                    {
                        FaultMutationResult.Added => "Fault added",
                        FaultMutationResult.Duplicate => "Fault already exists for this target",
                        _ => "Fault target is invalid"
                    };
                }
            }
            else if (command.Action.Equals("clear-fault", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrWhiteSpace(command.TargetId))
            {
                accepted = simulator.ClearFaultByTarget(command.ControllerId, command.TargetId, out state);
                message = accepted ? "Fault cleared" : "Fault not found";
            }

            if (accepted && state is not null)
                _ = PublishAsync(buildingId, state);

            var ack = new DeviceCommandAck(command.CommandId, command.ControllerId, accepted, message, state, DateTimeOffset.UtcNow);
            await PublishAckAsync(buildingId, command.ControllerId, command.CommandId, ack);
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Could not process MQTT device command");
        }
    }

    private IEnumerable<(Guid BuildingId, ISimulatedDeviceConnector Simulator, BuildingDesignStore Store)> RuntimeTargets()
    {
        if (runtimes is not null)
        {
            foreach (var runtime in runtimes.All)
                yield return (runtime.Id, runtime.Simulator, runtime.Store);
        }
        else if (legacySimulator is not null && legacyDesignStore is not null)
        {
            yield return (legacyBuildingId, legacySimulator, legacyDesignStore);
        }
    }

    private bool TryGetRuntime(Guid buildingId, out ISimulatedDeviceConnector simulator, out BuildingDesignStore store)
    {
        if (runtimes is not null && runtimes.TryGet(buildingId, out var runtime))
        {
            simulator = runtime.Simulator;
            store = runtime.Store;
            return true;
        }
        if (legacySimulator is not null && legacyDesignStore is not null && buildingId == legacyBuildingId)
        {
            simulator = legacySimulator;
            store = legacyDesignStore;
            return true;
        }
        simulator = null!;
        store = null!;
        return false;
    }
}
