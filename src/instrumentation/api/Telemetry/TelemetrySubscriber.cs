using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Devices.Contracts;
using MQTTnet;

/// <summary>Connection status and the configured HTTP polling origin, without credentials or paths.</summary>
public sealed record InstrumentationTransportStatus(
    bool MqttConnected,
    bool HttpAvailable,
    DateTimeOffset? LastMqttConnectedAt,
    string Message,
    string? SimulatorHttpSource);

public sealed class TelemetrySubscriber : IHostedService
{
    private readonly ILogger<TelemetrySubscriber> logger;
    private readonly IConfiguration configuration;
    private readonly TelemetryStoreRegistry stores;
    private readonly IInstrumentationM2MTokenProvider tokenProvider;
    private readonly TimeProvider clock;
    private readonly MqttCredentials? credentials;
    private IMqttClient? client;
    private CancellationTokenSource? pollingCts;
    private Task? pollingTask;
    private Task? reconnectTask;
    private readonly object statusGate = new();
    private bool mqttConnected;
    private bool mqttTlsFailure;
    private DateTimeOffset? lastMqttConnectedAt;
    private bool httpAvailable = false;
    private DateTimeOffset? lastHttpSuccessAt;
    private DateTimeOffset nextDiscoveryAt;

    public TelemetrySubscriber(ILogger<TelemetrySubscriber> logger, IConfiguration configuration,
        TelemetryStoreRegistry stores, IInstrumentationM2MTokenProvider tokenProvider, TimeProvider? clock = null)
    {
        this.logger = logger;
        this.configuration = configuration;
        this.stores = stores;
        this.tokenProvider = tokenProvider;
        this.clock = clock ?? TimeProvider.System;
        credentials = MqttCredentials.FromConfiguration(configuration["Mqtt:Username"], configuration["Mqtt:Password"]);
    }

    public TelemetrySubscriber(ILogger<TelemetrySubscriber> logger, IConfiguration configuration,
        TelemetryStore store, IInstrumentationM2MTokenProvider tokenProvider, TimeProvider? clock = null)
        : this(logger, configuration, new TelemetryStoreRegistry(store.BuildingId, store), tokenProvider, clock)
    {
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        await ConnectAsync(cancellationToken);
        pollingCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        pollingTask = PollSimulatorAsync(pollingCts.Token);
        reconnectTask = ReconnectAsync(pollingCts.Token);
    }

    private string SimulatorBaseUrl => configuration["Telemetry:SimulatorBaseUrl"] ?? "http://localhost:5080";

    public InstrumentationTransportStatus Status
    {
        get
        {
            lock (statusGate)
            {
                var source = Uri.TryCreate(SimulatorBaseUrl, UriKind.Absolute, out var uri) &&
                    (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
                    ? uri.GetComponents(UriComponents.SchemeAndServer, UriFormat.UriEscaped)
                    : null;
                return new InstrumentationTransportStatus(
                    mqttConnected,
                    httpAvailable,
                    lastMqttConnectedAt,
                    mqttConnected
                        ? httpAvailable
                            ? "MQTT connected"
                            : "MQTT connected; HTTP snapshot polling unavailable"
                        : mqttTlsFailure
                            ? httpAvailable
                                ? "MQTT TLS unavailable; HTTP fallback active"
                                : "MQTT TLS unavailable; HTTP fallback unavailable"
                            : httpAvailable
                                ? "MQTT unavailable; HTTP fallback active"
                                : "MQTT unavailable; HTTP fallback unavailable",
                    source);
            }
        }
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        pollingCts?.Cancel();
        if (pollingTask is not null)
        {
            try { await pollingTask.WaitAsync(cancellationToken); }
            catch (OperationCanceledException) { }
        }
        if (reconnectTask is not null)
        {
            try { await reconnectTask.WaitAsync(cancellationToken); }
            catch (OperationCanceledException) { }
        }
        if (client is not null)
            await client.DisconnectAsync(cancellationToken: cancellationToken);
    }

    private async Task ReconnectAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken);
                if (client is null || !client.IsConnected)
                    await ConnectAsync(cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
        }
    }

    private async Task PollSimulatorAsync(CancellationToken cancellationToken)
    {
        using var http = new HttpClient { BaseAddress = new Uri(SimulatorBaseUrl), Timeout = TimeSpan.FromSeconds(3) };
        while (!cancellationToken.IsCancellationRequested)
        {
            var discoverySucceeded = false;
            var snapshotSucceeded = false;
            try
            {
                if (DateTimeOffset.UtcNow >= nextDiscoveryAt)
                {
                    nextDiscoveryAt = DateTimeOffset.UtcNow.AddSeconds(5);
                    try
                    {
                        var buildings = await DiscoverBuildingsAsync(http, cancellationToken);
                        discoverySucceeded = true;
                        snapshotSucceeded = await PollBuildingsIndependentlyAsync(http, buildings, cancellationToken);
                    }
                    catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception exception)
                    {
                        logger.LogDebug(exception, "Simulator building discovery unavailable");
                    }
                    if (!discoverySucceeded)
                        snapshotSucceeded = await PollBuildingsIndependentlyAsync(
                            http, stores.BuildingIds, cancellationToken);
                }
                else
                {
                    snapshotSucceeded = await PollBuildingsIndependentlyAsync(
                        http, stores.BuildingIds, cancellationToken);
                }
                lock (statusGate)
                {
                    httpAvailable = snapshotSucceeded || (discoverySucceeded && stores.BuildingIds.Count == 0);
                    if (httpAvailable) lastHttpSuccessAt = DateTimeOffset.UtcNow;
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception exception)
            {
                lock (statusGate) httpAvailable = false;
                logger.LogDebug(exception, "Simulator HTTP fallback unavailable");
            }

            try { await Task.Delay(TimeSpan.FromSeconds(1), cancellationToken); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task<IReadOnlyList<Guid>> DiscoverBuildingsAsync(HttpClient http, CancellationToken cancellationToken)
    {
        using var response = await SendAuthorizedGetAsync(http, "/api/buildings/discovery", cancellationToken);
        response.EnsureSuccessStatusCode();
        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        using var document = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
        if (document.RootElement.ValueKind != JsonValueKind.Object ||
            !document.RootElement.TryGetProperty("buildingIds", out var idsElement) ||
            idsElement.ValueKind != JsonValueKind.Array)
            throw new InvalidDataException("Simulator returned invalid building discovery.");
        var ids = new HashSet<Guid>();
        foreach (var element in idsElement.EnumerateArray())
            if (element.ValueKind != JsonValueKind.String ||
                !Guid.TryParse(element.GetString(), out var id) || !ids.Add(id))
                throw new InvalidDataException("Simulator returned an invalid or duplicate building ID.");
        foreach (var id in ids)
            stores.GetOrCreate(id);
        return ids.Order().ToArray();
    }

    private async Task<bool> PollBuildingsIndependentlyAsync(
        HttpClient http, IEnumerable<Guid> buildingIds, CancellationToken cancellationToken)
    {
        var anySnapshotSucceeded = false;
        foreach (var buildingId in buildingIds)
        {
            try
            {
                await PollOnceAsync(http, buildingId, cancellationToken);
                anySnapshotSucceeded = true;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                logger.LogWarning(exception,
                    "Simulator snapshot polling failed for building {BuildingId}; other buildings will continue",
                    buildingId);
            }
        }
        return anySnapshotSucceeded;
    }

    public Task PollOnceAsync(HttpClient http, CancellationToken cancellationToken)
    {
        var buildingId = stores.BuildingIds.FirstOrDefault();
        return buildingId == Guid.Empty
            ? throw new InvalidOperationException("No discovered building is available for polling.")
            : PollOnceAsync(http, buildingId, cancellationToken);
    }

    public async Task PollOnceAsync(HttpClient http, Guid buildingId, CancellationToken cancellationToken)
    {
        if (!stores.TryGet(buildingId, out var store))
            throw new InvalidOperationException("The building is not registered for snapshot polling.");
        double? responseTimeMs = null;
        try
        {
            var accessToken = await tokenProvider.GetTokenAsync(cancellationToken);
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"/api/buildings/{buildingId:D}/controller-snapshot");
            request.Headers.Authorization =
                new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", accessToken);
            var requestStartedAt = clock.GetTimestamp();
            using var response = await http.SendAsync(request, cancellationToken);
            responseTimeMs = clock.GetElapsedTime(requestStartedAt).TotalMilliseconds;
            response.EnsureSuccessStatusCode();
            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            using var document = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
            if (document.RootElement.ValueKind != JsonValueKind.Object ||
                !document.RootElement.TryGetProperty("revision", out var revision) ||
                !revision.TryGetInt64(out _) ||
                !document.RootElement.TryGetProperty("controllers", out var controllersElement) ||
                controllersElement.ValueKind != JsonValueKind.Array)
                throw new InvalidDataException("Simulator returned an invalid controller snapshot.");
            var snapshot = document.RootElement.Deserialize<BuildingControllerSnapshot>(InputJsonOptions)
                ?? throw new InvalidDataException("Simulator returned a null controller snapshot.");
            if (!store.ApplySnapshot(snapshot))
                throw new InvalidDataException("Simulator returned a stale controller snapshot.");
            stores.RecordTraffic(buildingId, "http", null, "snapshot.polled", "success", responseTimeMs);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception)
        {
            stores.RecordTraffic(buildingId, "http", null, "snapshot.failed", "error", responseTimeMs);
            throw;
        }
    }

    private static readonly JsonSerializerOptions InputJsonOptions = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter() },
        RespectRequiredConstructorParameters = true
    };

    private async Task<HttpResponseMessage> SendAuthorizedGetAsync(
        HttpClient http, string path, CancellationToken cancellationToken)
    {
        var accessToken = await tokenProvider.GetTokenAsync(cancellationToken);
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", accessToken);
        return await http.SendAsync(request, cancellationToken);
    }

    public void ProcessTelemetryMessage(string? topic, string json, bool retained = false)
    {
        try
        {
            var parts = topic?.Split('/');
            if (parts is not { Length: 5 } || parts[0] != "buildings" ||
                !Guid.TryParseExact(parts[1], "D", out var buildingId) ||
                parts[2] != "controllers" || parts[4] != "telemetry" ||
                string.IsNullOrWhiteSpace(parts[3]) || parts[3].IndexOfAny(['+', '#', '\0']) >= 0 ||
                !stores.TryGet(buildingId, out var store))
            {
                logger.LogWarning("Rejected telemetry with an invalid topic or unknown building");
                return;
            }

            var telemetry = JsonSerializer.Deserialize<DeviceTelemetry>(json, InputJsonOptions);
            if (!TelemetryStore.ValidTelemetry(telemetry) || parts[3] != telemetry!.ControllerId)
            {
                logger.LogWarning("Rejected telemetry with an invalid identity or state");
                return;
            }
            var heartbeat = telemetry.EventType == "heartbeat";
            if (heartbeat && retained) return;
            stores.RecordTraffic(buildingId, "mqtt", telemetry.ControllerId,
                heartbeat ? "telemetry.heartbeat" : "telemetry.received", "received");
            if (heartbeat) store.ObserveHeartbeat(telemetry);
            else store.Ingest(telemetry);
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception, "Could not process telemetry message");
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
                created.ApplicationMessageReceivedAsync += args =>
                {
                    ProcessTelemetryMessage(args.ApplicationMessage.Topic, Encoding.UTF8.GetString(args.ApplicationMessage.Payload),
                        args.ApplicationMessage.Retain);
                    return Task.CompletedTask;
                };
                created.DisconnectedAsync += _ =>
                {
                    lock (statusGate)
                        if (ReferenceEquals(client, created)) mqttConnected = false;
                    return Task.CompletedTask;
                };
                client = created;
            }

            var host = configuration["Mqtt:Host"] ?? "localhost";
            var port = configuration.GetValue("Mqtt:Port", 8883);
            var chainPolicy = MqttTls.CreateChainPolicy(configuration["Mqtt:CaCertificatePath"]);
            configuringTls = false;
            var builder = new MqttClientOptionsBuilder().WithTcpServer(host, port)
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
            await client.SubscribeAsync("buildings/+/controllers/+/telemetry");
            lock (statusGate)
            {
                mqttConnected = true;
                mqttTlsFailure = false;
                lastMqttConnectedAt = DateTimeOffset.UtcNow;
            }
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
            logger.LogWarning(exception, "MQTT broker unavailable; reconnect will be attempted when telemetry arrives");
        }
    }
}
