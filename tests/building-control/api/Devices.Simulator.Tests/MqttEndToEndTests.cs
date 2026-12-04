using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Devices.Contracts;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using MQTTnet;
using Xunit.Sdk;

[Collection(ControlDatabaseCollection.Name)]
public sealed class MqttEndToEndTests
{
    [LocalMosquittoFact]
    public async Task RegisteredBuildingPublishesLatestRetainedStatesAfterBrokerReconnect()
    {
        await using var firstBroker = await LocalMqttBroker.StartOrSkipAsync();
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Mqtt:Host"] = "localhost",
            ["Mqtt:Port"] = firstBroker.Port.ToString(),
            ["Mqtt:CaCertificatePath"] = firstBroker.CaPath,
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString,
            ["BuildingControl:MaxBuildings"] = "3"
        }).Build();
        var runtimes = new BuildingRuntimeRegistry(configuration, catalog);
        var publisher = new MqttTelemetryPublisher(NullLogger<MqttTelemetryPublisher>.Instance, configuration, runtimes);
        runtimes.InitializeEditors(publisher, NullLoggerFactory.Instance);
        var existing = Assert.Single(runtimes.All);
        var initialIds = existing.Simulator.GetControllers().Select(controller => controller.Id).ToHashSet();
        var initialSeen = new ConcurrentDictionary<string, bool>();
        var initialPublished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var newSeen = new ConcurrentDictionary<string, bool>();
        var newPublished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string? newBuildingPrefix = null;
        using var firstObserver = new MqttClientFactory().CreateMqttClient();
        firstObserver.ApplicationMessageReceivedAsync += args =>
        {
            using var json = JsonDocument.Parse(args.ApplicationMessage.Payload);
            var id = json.RootElement.GetProperty("controllerId").GetString()!;
            if (args.ApplicationMessage.Topic.StartsWith($"buildings/{existing.Id:D}/", StringComparison.Ordinal) &&
                initialIds.Contains(id))
                initialSeen[id] = true;
            if (initialIds.All(initialSeen.ContainsKey)) initialPublished.TrySetResult();
            var prefix = Volatile.Read(ref newBuildingPrefix);
            if (prefix is not null && args.ApplicationMessage.Topic.StartsWith(prefix, StringComparison.Ordinal))
            {
                newSeen[id] = true;
                if (initialIds.All(newSeen.ContainsKey)) newPublished.TrySetResult();
            }
            return Task.CompletedTask;
        };
        await firstObserver.ConnectAsync(TlsOptions("localhost", firstBroker.Port, firstBroker.CaPath));
        await firstObserver.SubscribeAsync("buildings/+/controllers/+/telemetry");
        try
        {
            await publisher.StartAsync(CancellationToken.None);
            await initialPublished.Task.WaitAsync(TimeSpan.FromSeconds(15));
            var created = catalog.Create("Reconnect building", null, null, Guid.NewGuid(),
                new(DateTimeOffset.UtcNow, Guid.NewGuid(), "test", "building.created",
                    "building", null, "success", Guid.NewGuid().ToString("N"))).Creation!;
            ControlTestDatabase.SeedTemplate(created.Building.Id);
            Volatile.Write(ref newBuildingPrefix, $"buildings/{created.Building.Id:D}/");
            Assert.True(runtimes.Register(created.Building, publisher, NullLoggerFactory.Instance));
            Assert.True(runtimes.TryGet(created.Building.Id, out var runtime));
            await newPublished.Task.WaitAsync(TimeSpan.FromSeconds(15));

            await firstObserver.DisconnectAsync();
            await firstBroker.StopAsync();
            await WaitUntilAsync(() => !publisher.Status.MqttConnected, "Publisher did not observe broker disconnection.");
            var initial = runtime.Simulator.GetControllers()[0];
            var roomId = initial.Rooms[0].Id;
            Assert.Equal(SensorTriggerResult.Triggered, runtime.Simulator.TriggerSensor(roomId, out var latest));
            await publisher.PublishAsync(runtime.Id, latest!);
            for (var i = 0; i < 256; i++)
                await publisher.PublishAsync(Guid.Empty, initial);

            await using var secondBroker = await LocalMqttBroker.StartOrSkipAsync();
            using var secondObserver = new MqttClientFactory().CreateMqttClient();
            var expected = runtime.Simulator.GetControllers().ToDictionary(controller => controller.Id, controller => controller.Revision);
            var seen = new ConcurrentDictionary<string, int>();
            var published = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            secondObserver.ApplicationMessageReceivedAsync += args =>
            {
                using var json = JsonDocument.Parse(args.ApplicationMessage.Payload);
                var id = json.RootElement.GetProperty("controllerId").GetString()!;
                seen[id] = json.RootElement.GetProperty("state").GetProperty("revision").GetInt32();
                if (expected.All(pair => seen.TryGetValue(pair.Key, out var revision) && revision == pair.Value))
                    published.TrySetResult();
                return Task.CompletedTask;
            };
            await secondObserver.ConnectAsync(TlsOptions("localhost", secondBroker.Port, secondBroker.CaPath));
            await secondObserver.SubscribeAsync($"buildings/{runtime.Id:D}/controllers/+/telemetry");
            configuration["Mqtt:CaCertificatePath"] = secondBroker.CaPath;
            configuration["Mqtt:Port"] = secondBroker.Port.ToString();
            await published.Task.WaitAsync(TimeSpan.FromSeconds(15));

            var topic = $"buildings/{runtime.Id:D}/controllers/{latest!.Id}/telemetry";
            var retained = Assert.Single(await ReadRetainedPayloadsAsync(secondBroker, topic));
            using var message = JsonDocument.Parse(retained);
            Assert.Equal(latest.Revision, message.RootElement.GetProperty("state").GetProperty("revision").GetInt32());
            Assert.True(message.RootElement.GetProperty("state").GetProperty("rooms").EnumerateArray()
                .Single(room => room.GetProperty("id").GetString() == roomId)
                .GetProperty("sensorTriggered").GetBoolean());
            await secondObserver.DisconnectAsync();
        }
        finally
        {
            await publisher.StopAsync(CancellationToken.None);
        }
    }

    [LocalMosquittoFact]
    public async Task PublishedStateIsIngestedAndRemovedControllerRetainedStateIsCleared()
    {
        await using var broker = await LocalMqttBroker.StartOrSkipAsync();
        ControlTestDatabase.Reset();
        var designStore = new BuildingDesignStore(ControlTestDatabase.ConnectionString);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Mqtt:Host"] = "localhost",
            ["Mqtt:Port"] = broker.Port.ToString(),
            ["Mqtt:CaCertificatePath"] = broker.CaPath,
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString,
            ["ConnectionStrings:Telemetry"] = SimulatorTelemetryTestDatabase.ConnectionString,
            ["Telemetry:BuildingId"] = designStore.BuildingId.ToString("D"),
            ["Telemetry:SimulatorBaseUrl"] = "http://127.0.0.1:1"
        }).Build();
        SimulatorTelemetryTestDatabase.Reset(configuration);
        var simulator = new BuildingSimulator();
        var publisher = new MqttTelemetryPublisher(NullLogger<MqttTelemetryPublisher>.Instance,
            configuration, simulator, designStore);
        var editor = new BuildingEditorService(designStore, simulator, publisher,
            NullLogger<BuildingEditorService>.Instance);
        var telemetryStore = new TelemetryStore(configuration, NullLogger<TelemetryStore>.Instance);
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            configuration, telemetryStore, new TestInstrumentationTokenProvider());

        try
        {
            await subscriber.StartAsync(CancellationToken.None);
            Assert.True(subscriber.Status.MqttConnected, subscriber.Status.Message);
            await publisher.StartAsync(CancellationToken.None);
            await WaitUntilAsync(() => publisher.Status.MqttConnected, "Simulator did not connect to the broker.");

            foreach (var (host, ca) in new[] { ("127.0.0.1", broker.CaPath), ("localhost", broker.OtherCaPath) })
            {
                var invalidConfiguration = new ConfigurationBuilder().AddConfiguration(configuration)
                    .AddInMemoryCollection(new Dictionary<string, string?>
                    {
                        ["Mqtt:Host"] = host,
                        ["Mqtt:CaCertificatePath"] = ca
                    }).Build();
                var rejectedPublisher = new MqttTelemetryPublisher(NullLogger<MqttTelemetryPublisher>.Instance,
                    invalidConfiguration, simulator, designStore);
                var rejectedSubscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
                    invalidConfiguration, telemetryStore, new TestInstrumentationTokenProvider());
                try
                {
                    await rejectedSubscriber.StartAsync(CancellationToken.None);
                    await rejectedPublisher.StartAsync(CancellationToken.None);
                    await WaitUntilAsync(() => rejectedPublisher.Status.Message.Contains("TLS"),
                        "Publisher did not report the TLS failure.");
                    Assert.False(rejectedPublisher.Status.MqttConnected);
                    Assert.False(rejectedSubscriber.Status.MqttConnected);
                    Assert.Contains("TLS", rejectedSubscriber.Status.Message);
                }
                finally
                {
                    await rejectedPublisher.StopAsync(CancellationToken.None);
                    await rejectedSubscriber.StopAsync(CancellationToken.None);
                }
            }

            var initialControllers = simulator.GetControllers();
            await WaitUntilAsync(() => telemetryStore.GetSnapshot().Count == initialControllers.Count,
                "Instrumentation did not ingest the simulator's retained controller states.");

            var changedController = initialControllers[0];
            var room = changedController.Rooms[0];
            Assert.Equal(SensorTriggerResult.Triggered, simulator.TriggerSensor(room.Id, out var triggered));
            await publisher.PublishAsync(triggered!);
            await WaitUntilAsync(
                () => telemetryStore.GetController(changedController.Id)?.Rooms
                    .Single(candidate => candidate.Id == room.Id).SensorTriggered == true,
                "Instrumentation did not ingest the published sensor state.");

            var state = editor.Read();
            var removedFloor = state.Design.Floors.OrderBy(floor => floor.Number).Last();
            var reducedDesign = state.Design with
            {
                Floors = state.Design.Floors.Where(floor => floor.Id != removedFloor.Id).ToArray()
            };
            var removedControllerId = removedFloor.ControllerId;
            var topic = $"buildings/{designStore.BuildingId:D}/controllers/{removedControllerId}/telemetry";
            Assert.NotEmpty(await ReadRetainedPayloadsAsync(broker, topic));

            var save = editor.Save(new BuildingEditorWriteRequest(state.EditRevision, reducedDesign));
            Assert.Equal(200, ((IStatusCodeHttpResult)save).StatusCode);
            Assert.True(telemetryStore.ApplySnapshot(simulator.GetControllerSnapshot()));
            Assert.Null(telemetryStore.GetController(removedControllerId));

            publisher.RequestCleanup();
            await WaitUntilAsync(
                () => editor.Read().Cleanup.Single(item => item.ControllerId == removedControllerId).Status
                    == BuildingDesignCleanupStatus.Completed,
                "The simulator did not complete retained-state cleanup.");
            Assert.Empty(await ReadRetainedPayloadsAsync(broker, topic));
            Assert.Contains(telemetryStore.GetEvents(), item => item.ControllerId == removedControllerId);

            await broker.StopAsync();
            await WaitUntilAsync(() => !publisher.Status.MqttConnected && !subscriber.Status.MqttConnected,
                "The MQTT statuses did not report the disconnected broker.");
        }
        finally
        {
            await publisher.StopAsync(CancellationToken.None);
            await subscriber.StopAsync(CancellationToken.None);
        }
    }

    private static async Task WaitUntilAsync(Func<bool> condition, string failureMessage)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!condition())
        {
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
            }
            catch (OperationCanceledException)
            {
                throw new XunitException(failureMessage);
            }
        }
    }

    private static async Task WaitUntilAsync(Func<Task<bool>> condition, string failureMessage)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!await condition())
        {
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(25), timeout.Token);
            }
            catch (OperationCanceledException)
            {
                throw new XunitException(failureMessage);
            }
        }
    }

    private static async Task<IReadOnlyList<string>> ReadRetainedPayloadsAsync(LocalMqttBroker broker, string topic)
    {
        var client = new MqttClientFactory().CreateMqttClient();
        var payloads = new ConcurrentQueue<string>();
        var barrierPayload = $"mqtt-read-barrier-{Guid.NewGuid():N}";
        var barrierReceived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        client.ApplicationMessageReceivedAsync += args =>
        {
            var payload = Encoding.UTF8.GetString(args.ApplicationMessage.Payload);
            if (payload == barrierPayload)
                barrierReceived.TrySetResult();
            else
                payloads.Enqueue(payload);
            return Task.CompletedTask;
        };
        try
        {
            await client.ConnectAsync(TlsOptions("localhost", broker.Port, broker.CaPath));
            await client.SubscribeAsync(topic);
            await client.PublishAsync(new MqttApplicationMessageBuilder()
                .WithTopic(topic)
                .WithPayload(barrierPayload)
                .Build());
            await barrierReceived.Task.WaitAsync(TimeSpan.FromSeconds(5));
            return payloads.Where(payload => payload.Length > 0).ToArray();
        }
        finally
        {
            if (client.IsConnected)
                await client.DisconnectAsync();
            client.Dispose();
        }
    }

    private static MqttClientOptions TlsOptions(string host, int port, string caPath, SslProtocols? protocols = null)
    {
        var policy = MqttTls.CreateChainPolicy(caPath);
        return new MqttClientOptionsBuilder().WithTcpServer(host, port)
            .WithTlsOptions(tls =>
            {
                tls.UseTls().WithCertificateValidationHandler(args =>
                    MqttTls.Validate(args.Certificate, args.SslPolicyErrors, policy));
                if (protocols is not null) tls.WithSslProtocols(protocols.Value);
            })
            .Build();
    }

    [LocalMosquittoFact]
    public async Task BrokerRequiresTlsAndClientsRejectWrongHostnameAndUntrustedCa()
    {
        await using var broker = await LocalMqttBroker.StartOrSkipAsync();
        using var valid = new MqttClientFactory().CreateMqttClient();
        await valid.ConnectAsync(TlsOptions("localhost", broker.Port, broker.CaPath));
        Assert.True(valid.IsConnected);
        await valid.DisconnectAsync();

        using var tls12 = new MqttClientFactory().CreateMqttClient();
        await tls12.ConnectAsync(TlsOptions("localhost", broker.Port, broker.CaPath, SslProtocols.Tls12));
        Assert.True(tls12.IsConnected);
        await tls12.DisconnectAsync();

        using var mismatch = new MqttClientFactory().CreateMqttClient();
        await Assert.ThrowsAnyAsync<Exception>(() => mismatch.ConnectAsync(TlsOptions("127.0.0.1", broker.Port, broker.CaPath)));
        using var untrusted = new MqttClientFactory().CreateMqttClient();
        await Assert.ThrowsAnyAsync<Exception>(() => untrusted.ConnectAsync(TlsOptions("localhost", broker.Port, broker.OtherCaPath)));
        using var plaintext = new MqttClientFactory().CreateMqttClient();
        await Assert.ThrowsAnyAsync<Exception>(() => plaintext.ConnectAsync(
            new MqttClientOptionsBuilder().WithTcpServer("localhost", broker.Port).Build()));
    }

    [LocalMosquittoFact]
    public async Task HttpSnapshotsRemainAvailableWhenMqttTlsValidationFails()
    {
        await using var broker = await LocalMqttBroker.StartOrSkipAsync();
        var simulator = new BuildingSimulator();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        await using var app = builder.Build();
        var buildingId = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c516");
        app.MapGet("/api/buildings/discovery", (HttpContext context) =>
        {
            if (context.Request.Headers.Authorization != "Bearer test-access-token")
                return Results.Unauthorized();
            return Results.Json(new { buildingIds = new[] { buildingId } });
        });
        app.MapGet("/api/buildings/{id:guid}/controller-snapshot", (Guid id, HttpContext context) =>
        {
            if (context.Request.Headers.Authorization != "Bearer test-access-token")
                return Results.Unauthorized();
            return id == buildingId
                ? Results.Json(simulator.GetControllerSnapshot())
                : Results.NotFound();
        });
        await app.StartAsync();
        var origin = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();

        foreach (var (host, ca) in new[] { ("127.0.0.1", broker.CaPath), ("localhost", broker.OtherCaPath) })
        {
            var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Mqtt:Host"] = host,
                ["Mqtt:Port"] = broker.Port.ToString(),
                ["Mqtt:CaCertificatePath"] = ca,
                ["ConnectionStrings:Telemetry"] = SimulatorTelemetryTestDatabase.ConnectionString,
                ["Telemetry:BuildingId"] = buildingId.ToString("D"),
                ["Telemetry:SimulatorBaseUrl"] = origin
            }).Build();
            SimulatorTelemetryTestDatabase.Reset(configuration);
            var store = new TelemetryStore(configuration, NullLogger<TelemetryStore>.Instance);
            var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
                configuration, store, new TestInstrumentationTokenProvider());
            try
            {
                await subscriber.StartAsync(CancellationToken.None);
                await WaitUntilAsync(() => subscriber.Status.HttpAvailable,
                    "HTTP snapshot polling did not become available after MQTT TLS failure.");
                var status = subscriber.Status;
                Assert.False(status.MqttConnected);
                Assert.True(status.HttpAvailable);
                Assert.Equal("MQTT TLS unavailable; HTTP fallback active", status.Message);
                var expected = simulator.GetControllerSnapshot();
                Assert.Equal(expected.Controllers.Count, store.GetSnapshot().Count);
                foreach (var controller in expected.Controllers)
                    Assert.Equal(controller.Revision, store.GetController(controller.Id)?.Revision);
            }
            finally
            {
                await subscriber.StopAsync(CancellationToken.None);
            }
        }
    }

    private sealed class LocalMqttBroker : IAsyncDisposable
    {
        private readonly string containerName;
        private readonly string certificateDirectory;
        private bool stopped;

        private LocalMqttBroker(string containerName, int port, string certificateDirectory)
        {
            this.containerName = containerName;
            this.certificateDirectory = certificateDirectory;
            Port = port;
        }

        public int Port { get; }
        public string CaPath => Path.Combine(certificateDirectory, "ca.crt");
        public string OtherCaPath => Path.Combine(certificateDirectory, "other-ca.crt");

        public static async Task<LocalMqttBroker> StartOrSkipAsync()
        {
            (int ExitCode, string Output, string Error) image;
            try
            {
                image = await RunDockerAsync("image", "inspect", "eclipse-mosquitto:2");
            }
            catch (Win32Exception exception)
            {
                throw new InvalidOperationException("Docker became unavailable after test discovery.", exception);
            }

            if (image.ExitCode != 0)
                throw new InvalidOperationException("The local eclipse-mosquitto:2 image became unavailable after test discovery.");

            var name = $"devices-mqtt-test-{Guid.NewGuid():N}";
            var directory = Path.GetFullPath(Path.Combine("mqtt-test-" + Guid.NewGuid().ToString("N")));
            Directory.CreateDirectory(directory);
            var containerStarted = false;
            try
            {
                CreateCertificates(directory);
                var started = await RunDockerAsync("run", "--pull=never", "--detach", "--rm", "--name", name,
                    "--publish", "127.0.0.1::8883", "--mount", $"type=bind,source={directory},target=/certs,readonly",
                    "--entrypoint", "/bin/sh", "eclipse-mosquitto:2", "-c",
                    "cp /certs/broker.* /mosquitto/config/ && chown mosquitto:mosquitto /mosquitto/config/broker.* && printf 'listener 8883 0.0.0.0\\nallow_anonymous true\\ncertfile /mosquitto/config/broker.crt\\nkeyfile /mosquitto/config/broker.key\\n' > /mosquitto/config/test.conf && exec mosquitto -c /mosquitto/config/test.conf -v");
                if (started.ExitCode != 0)
                    throw new InvalidOperationException($"Could not start the local MQTT test broker: {started.Error}");
                containerStarted = true;

                var portResult = await RunDockerAsync("port", name, "8883/tcp");
                if (portResult.ExitCode != 0)
                    throw new InvalidOperationException($"Could not find the local MQTT test broker port: {portResult.Error}");
                var portText = portResult.Output.Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries)
                    .Select(line => line[(line.LastIndexOf(':') + 1)..].Trim())
                    .FirstOrDefault(value => int.TryParse(value, out _));
                if (!int.TryParse(portText, out var port))
                    throw new InvalidOperationException("Docker did not report a host port for the MQTT test broker.");

                var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
                while (DateTime.UtcNow < deadline)
                {
                    using var socket = new TcpClient();
                    try
                    {
                        await socket.ConnectAsync("127.0.0.1", port);
                        return new LocalMqttBroker(name, port, directory);
                    }
                    catch (SocketException)
                    {
                        await Task.Delay(TimeSpan.FromMilliseconds(50));
                    }
                }
                throw new InvalidOperationException("The local MQTT test broker did not become ready.");
            }
            catch
            {
                if (containerStarted)
                    await RunDockerAsync("stop", name);
                Directory.Delete(directory, true);
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            await StopAsync();
            Directory.Delete(certificateDirectory, true);
        }

        public async Task StopAsync()
        {
            if (!stopped)
            {
                var result = await RunDockerAsync("stop", containerName);
                if (result.ExitCode != 0)
                    throw new InvalidOperationException($"Could not stop the MQTT test broker: {result.Error}");
                stopped = true;
            }
        }

        private static void CreateCertificates(string directory)
        {
            using var caKey = RSA.Create(2048);
            var caRequest = new CertificateRequest("CN=MQTT test CA", caKey, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            caRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
            caRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true));
            using var ca = caRequest.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
            using var otherKey = RSA.Create(2048);
            var otherRequest = new CertificateRequest("CN=Other CA", otherKey, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            otherRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
            otherRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true));
            using var other = otherRequest.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
            using var key = RSA.Create(2048);
            var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            var names = new SubjectAlternativeNameBuilder();
            names.AddDnsName("localhost");
            request.CertificateExtensions.Add(names.Build());
            request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
            request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
            using var certificate = request.Create(ca, DateTimeOffset.UtcNow.AddHours(-1), DateTimeOffset.UtcNow.AddHours(1), RandomNumberGenerator.GetBytes(16));
            File.WriteAllText(Path.Combine(directory, "ca.crt"), ca.ExportCertificatePem());
            File.WriteAllText(Path.Combine(directory, "other-ca.crt"), other.ExportCertificatePem());
            File.WriteAllText(Path.Combine(directory, "broker.crt"), certificate.ExportCertificatePem());
            File.WriteAllText(Path.Combine(directory, "broker.key"), key.ExportPkcs8PrivateKeyPem());
        }

        private static async Task<(int ExitCode, string Output, string Error)> RunDockerAsync(params string[] arguments)
        {
            var startInfo = new ProcessStartInfo("docker")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            };
            foreach (var argument in arguments)
                startInfo.ArgumentList.Add(argument);

            using var process = Process.Start(startInfo)
                ?? throw new InvalidOperationException("Could not start Docker.");
            var output = process.StandardOutput.ReadToEndAsync();
            var error = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync();
            return (process.ExitCode, await output, await error);
        }
    }

}

public sealed class LocalMosquittoFactAttribute : FactAttribute
{
    public LocalMosquittoFactAttribute()
    {
        const string skipReason = "MQTT end-to-end test requires Docker and the already-cached eclipse-mosquitto:2 image.";
        try
        {
            var startInfo = new ProcessStartInfo("docker")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            };
            startInfo.ArgumentList.Add("image");
            startInfo.ArgumentList.Add("inspect");
            startInfo.ArgumentList.Add("--format={{.Id}}");
            startInfo.ArgumentList.Add("eclipse-mosquitto:2");
            using var process = Process.Start(startInfo);
            if (process is null || !process.WaitForExit(5000))
            {
                process?.Kill(true);
                process?.WaitForExit();
                Skip = skipReason;
            }
            else if (process.ExitCode != 0)
                Skip = skipReason;
        }
        catch (Win32Exception)
        {
            Skip = skipReason;
        }
    }
}
