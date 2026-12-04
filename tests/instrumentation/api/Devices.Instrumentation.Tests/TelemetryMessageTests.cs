using System.Text.Json;
using System.Text.Json.Nodes;
using Devices.Contracts;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[Collection(TelemetryDatabaseCollection.Name)]
public sealed class TelemetryMessageTests
{
    private readonly TelemetryStore store;
    private readonly TelemetryStoreRegistry stores;
    private readonly TelemetrySubscriber subscriber;
    private readonly ControllerState controller = DeviceIds.CreateBuilding().First();

    public TelemetryMessageTests()
    {
        TelemetryTestDatabase.Reset();
        var configuration = TelemetryTestDatabase.Configuration();
        store = new TelemetryStore(configuration);
        stores = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, store);
        subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance, configuration, stores,
            new TestInstrumentationTokenProvider());
    }

    [Theory]
    [InlineData("http://user:password@localhost:5197/private?token=secret#fragment", "http://localhost:5197")]
    [InlineData("https://example.test:8443/path", "https://example.test:8443")]
    [InlineData("not a url", null)]
    [InlineData("file:///private", null)]
    public void StatusReportsOnlySafeHttpSourceOrigin(string baseUrl, string? expected)
    {
        var configuration = TelemetryTestDatabase.Configuration(
            new Dictionary<string, string?> { ["Telemetry:SimulatorBaseUrl"] = baseUrl });
        var instance = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance, configuration,
            new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, store),
            new TestInstrumentationTokenProvider());
        Assert.Equal(expected, instance.Status.SimulatorHttpSource);
    }

    [Fact]
    public void StatusIncludesDefaultHttpSourceAlongsideExistingTransportFields()
    {
        using var json = JsonDocument.Parse(JsonSerializer.Serialize(subscriber.Status, JsonSerializerOptions.Web));
        var status = json.RootElement;
        Assert.Equal("http://localhost:5080", status.GetProperty("simulatorHttpSource").GetString());
        Assert.False(status.GetProperty("mqttConnected").GetBoolean());
        Assert.False(status.GetProperty("httpAvailable").GetBoolean());
        Assert.Equal(JsonValueKind.Null, status.GetProperty("lastMqttConnectedAt").ValueKind);
        Assert.False(string.IsNullOrEmpty(status.GetProperty("message").GetString()));
    }

    [Fact]
    public void MatchingTopicAndPayloadAreIngested()
    {
        subscriber.ProcessTelemetryMessage(Topic(controller.Id), Payload(controller.Id, controller));

        Assert.Equal(controller.Id, store.GetController(controller.Id)!.Id);
        Assert.Equal("event", Assert.Single(store.GetEvents()).EventId);
        var traffic = Assert.Single(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);
        Assert.Equal("mqtt", traffic.Source);
        Assert.Null(traffic.ResponseTimeMs);
        Assert.Equal(controller.Id, traffic.ControllerId);
        Assert.Equal("telemetry.received", traffic.Activity);
        Assert.Equal("received", traffic.Outcome);
        Assert.Equal(TimeSpan.Zero, traffic.Timestamp.Offset);
        Assert.False(string.IsNullOrWhiteSpace(traffic.Id));
    }

    [Fact]
    public void HeartbeatRefreshesCurrentStateWithoutEventsAndReplayCannotRefreshAfterRestart()
    {
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var configuration = TelemetryTestDatabase.Configuration();
        var current = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);
        var registry = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, current);
        var receiver = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance, configuration, registry,
            new TestInstrumentationTokenProvider());
        current.Ingest(new DeviceTelemetry("state", controller.Id, "state.changed", clock.GetUtcNow(), controller));
        clock.Advance(TimeSpan.FromSeconds(31));
        Assert.Equal(ControllerStatus.Offline, current.GetController(controller.Id)!.Status);
        var heartbeat = new DeviceTelemetry("heartbeat", controller.Id, "heartbeat", clock.GetUtcNow(), controller);
        var payload = JsonSerializer.Serialize(heartbeat);

        receiver.ProcessTelemetryMessage(Topic(controller.Id), payload);

        Assert.Equal(controller.Status, current.GetController(controller.Id)!.Status);
        Assert.Single(current.GetEvents());
        Assert.Equal("telemetry.heartbeat", Assert.Single(registry.GetTrafficSnapshot(
            TelemetryTestDatabase.BuildingId)!.Records).Activity);

        var restarted = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);
        clock.Advance(TimeSpan.FromSeconds(15));
        Assert.False(restarted.ObserveHeartbeat(heartbeat));
        clock.Advance(TimeSpan.FromSeconds(16));
        Assert.Equal(ControllerStatus.Offline, restarted.GetController(controller.Id)!.Status);
        Assert.Single(restarted.GetEvents());
    }

    [Fact]
    public void InvalidRetainedStaleAndSupersededHeartbeatsDoNotRefreshOrReplaceState()
    {
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var configuration = TelemetryTestDatabase.Configuration();
        var current = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);
        var registry = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, current);
        var receiver = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance, configuration, registry,
            new TestInstrumentationTokenProvider());
        var newer = controller with { Revision = controller.Revision + 1 };
        current.ApplySnapshot(new BuildingControllerSnapshot(1, [newer]));
        clock.Advance(TimeSpan.FromSeconds(31));
        var now = clock.GetUtcNow();
        DeviceTelemetry Heartbeat(ControllerState state, DateTimeOffset timestamp) =>
            new("hb", state.Id, "heartbeat", timestamp, state);

        receiver.ProcessTelemetryMessage(Topic(newer.Id), JsonSerializer.Serialize(Heartbeat(newer, now)), retained: true);
        Assert.False(current.ObserveHeartbeat(Heartbeat(newer, now.AddSeconds(-31))));
        Assert.False(current.ObserveHeartbeat(Heartbeat(newer, now.AddSeconds(6))));
        Assert.False(current.ObserveHeartbeat(Heartbeat(controller, now)));
        Assert.False(current.ObserveHeartbeat(Heartbeat(newer with { Floor = newer.Floor + 1 }, now)));
        Assert.False(current.ObserveHeartbeat(Heartbeat(newer with { Id = "unknown", Rooms = [] }, now)));
        Assert.Equal(ControllerStatus.Offline, current.GetController(newer.Id)!.Status);
        Assert.Equal(newer.Revision, current.GetController(newer.Id)!.Revision);
        Assert.Single(current.GetEvents());
        Assert.Empty(registry.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);

        Assert.True(current.ApplySnapshot(new BuildingControllerSnapshot(2, [])));
        Assert.False(current.ObserveHeartbeat(Heartbeat(newer, now)));
        Assert.Null(current.GetController(newer.Id));
    }

    [Fact]
    public void ExplicitlyOfflineControllerCannotBeRevivedByHeartbeat()
    {
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var current = new TelemetryStore(TelemetryTestDatabase.BuildingId, TelemetryTestDatabase.Configuration(),
            clock: clock);
        var offline = controller with { Status = ControllerStatus.Offline };
        current.Ingest(new DeviceTelemetry("offline", offline.Id, "state.changed", clock.GetUtcNow(), offline));
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.False(current.ObserveHeartbeat(new DeviceTelemetry("hb", offline.Id, "heartbeat", clock.GetUtcNow(), offline)));
        Assert.Equal(ControllerStatus.Offline, current.GetController(offline.Id)!.Status);
        Assert.Single(current.GetEvents());
    }

    [Fact]
    public void HttpObservationCannotReenableReplayOfSlightlyFutureHeartbeat()
    {
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var configuration = TelemetryTestDatabase.Configuration();
        var current = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);
        current.ApplySnapshot(new BuildingControllerSnapshot(1, [controller]));
        var heartbeat = new DeviceTelemetry("future", controller.Id, "heartbeat",
            clock.GetUtcNow().AddSeconds(4), controller);
        Assert.True(current.ObserveHeartbeat(heartbeat));
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.True(current.ApplySnapshot(new BuildingControllerSnapshot(1, [controller])));
        Assert.False(current.ObserveHeartbeat(heartbeat));
        var restarted = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);
        Assert.False(restarted.ObserveHeartbeat(heartbeat));
    }

    [Fact]
    public void TrafficLogIsBoundedAndIsolatedByBuilding()
    {
        var creationCoverageStart =
            stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.CoverageStart;
        Assert.True(stores.RecordTraffic(
            TelemetryTestDatabase.BuildingId, "http", null, "poll-0", "success"));
        var evictedTimestamp = Assert.Single(
            stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records).Timestamp;

        for (var index = 1; index < 501; index++)
            Assert.True(stores.RecordTraffic(
                TelemetryTestDatabase.BuildingId, "http", null, $"poll-{index}", "success"));

        var snapshot = stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!;
        var records = snapshot.Records;
        Assert.Equal(500, records.Count);
        Assert.Equal("poll-1", records[0].Activity);
        Assert.Equal("poll-500", records[^1].Activity);
        Assert.Equal(
            evictedTimestamp > creationCoverageStart ? evictedTimestamp : creationCoverageStart,
            snapshot.CoverageStart);
        Assert.True(snapshot.ObservedAt >= records[^1].Timestamp);
        Assert.Equal(TimeSpan.Zero, snapshot.ObservedAt.Offset);
        Assert.Equal(TimeSpan.Zero, snapshot.CoverageStart.Offset);

        var otherBuilding = Guid.NewGuid();
        Assert.False(stores.RecordTraffic(otherBuilding, "mqtt", null, "ignored", "received"));
        Assert.Null(stores.GetTrafficSnapshot(otherBuilding));
    }

    [Fact]
    public void OversizedControllerIdIsBoundedInTrafficWithoutExposingPayload()
    {
        var oversizedId = new string('c', 300);
        var oversizedController = controller with
        {
            Id = oversizedId,
            Rooms = controller.Rooms.Select(room => room with { ControllerId = oversizedId }).ToArray()
        };
        var rawPayload = Payload(oversizedId, oversizedController)
            .Replace("\"event\"", "\"raw-payload-marker\"", StringComparison.Ordinal);

        subscriber.ProcessTelemetryMessage(Topic(oversizedId), rawPayload);

        Assert.Equal(oversizedId, store.GetController(oversizedId)!.Id);
        var snapshot = stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!;
        var traffic = Assert.Single(snapshot.Records);
        Assert.Equal(256, traffic.ControllerId!.Length);
        Assert.EndsWith("...", traffic.ControllerId, StringComparison.Ordinal);
        var json = JsonSerializer.Serialize(snapshot, JsonSerializerOptions.Web);
        Assert.DoesNotContain(oversizedId, json, StringComparison.Ordinal);
        Assert.DoesNotContain("raw-payload-marker", json, StringComparison.Ordinal);
    }

    [Fact]
    public void ValidMqttReceiptIsLoggedWhenTelemetryPersistenceFails()
    {
        try
        {
            using (var connection = OpenInitialization())
            using (var command = connection.CreateCommand())
            {
                command.CommandText = """
                    DROP TRIGGER IF EXISTS reject_traffic_test_event ON telemetry.telemetry_events;
                    DROP FUNCTION IF EXISTS telemetry.reject_traffic_test_event();
                    CREATE FUNCTION telemetry.reject_traffic_test_event() RETURNS trigger
                    LANGUAGE plpgsql AS $body$
                    BEGIN
                        RAISE EXCEPTION 'rejected for traffic monitor regression test';
                    END;
                    $body$;
                    CREATE TRIGGER reject_traffic_test_event BEFORE INSERT ON telemetry.telemetry_events
                    FOR EACH ROW EXECUTE FUNCTION telemetry.reject_traffic_test_event();
                    """;
                command.ExecuteNonQuery();
            }

            subscriber.ProcessTelemetryMessage(Topic(controller.Id), Payload(controller.Id, controller));

            var traffic = Assert.Single(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);
            Assert.Equal("mqtt", traffic.Source);
            Assert.Equal(controller.Id, traffic.ControllerId);
            Assert.Equal("telemetry.received", traffic.Activity);
            Assert.Equal("received", traffic.Outcome);
            Assert.Empty(store.GetSnapshot());
        }
        finally
        {
            using var connection = OpenInitialization();
            using var command = connection.CreateCommand();
            command.CommandText = """
                DROP TRIGGER IF EXISTS reject_traffic_test_event ON telemetry.telemetry_events;
                DROP FUNCTION IF EXISTS telemetry.reject_traffic_test_event();
                """;
            command.ExecuteNonQuery();
        }
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers//telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/ /telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/+/telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/#/telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-floor-1/telemetry/extra")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-floor-1")]
    [InlineData("other/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-floor-1/telemetry")]
    [InlineData("/buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-floor-1/telemetry")]
    [InlineData("buildings/not-a-building/controllers/controller-floor-1/telemetry")]
    [InlineData("building/controllers/controller-floor-1/telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/other/telemetry")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/CONTROLLER-FLOOR-1/telemetry")]
    public void InvalidOrMismatchedTopicIsRejected(string? topic)
    {
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, controller));

        Assert.Empty(store.GetSnapshot());
        Assert.Empty(store.GetEvents());
        Assert.Empty(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);
    }

    [Fact]
    public void InvalidOrMismatchedPayloadIdsAndMalformedPayloadAreRejected()
    {
        var topic = Topic(controller.Id);
        subscriber.ProcessTelemetryMessage(topic, Payload("other", controller));
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, controller with { Id = "other" }));
        subscriber.ProcessTelemetryMessage(topic, Payload("", controller));
        subscriber.ProcessTelemetryMessage(topic, Payload(null, controller));
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, controller with { Id = "" }));
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, controller with { Id = null! }));
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, null));
        subscriber.ProcessTelemetryMessage(topic, "null");
        subscriber.ProcessTelemetryMessage(topic, "{");

        Assert.Empty(store.GetSnapshot());
        Assert.Empty(store.GetEvents());
        Assert.Empty(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);
        var restarted = new TelemetryStore(TelemetryTestDatabase.Configuration());
        Assert.Empty(restarted.GetSnapshot());
    }

    [Theory]
    [InlineData("rooms-null")]
    [InlineData("rooms-missing")]
    [InlineData("floor-missing")]
    [InlineData("last-seen-missing")]
    [InlineData("room-null")]
    [InlineData("room-id-null")]
    [InlineData("room-name-missing")]
    [InlineData("room-controller-blank")]
    [InlineData("room-controller-mismatch")]
    [InlineData("room-presence-missing")]
    [InlineData("room-sensor-triggered-missing")]
    [InlineData("strips-null")]
    [InlineData("strip-null")]
    [InlineData("strip-id-null")]
    [InlineData("strip-room-missing")]
    [InlineData("strip-room-mismatch")]
    [InlineData("strip-on-missing")]
    [InlineData("strip-faulted-missing")]
    [InlineData("faults-null")]
    [InlineData("fault-null")]
    [InlineData("fault-id-null")]
    [InlineData("fault-scope-missing")]
    [InlineData("fault-target-blank")]
    [InlineData("fault-description-null")]
    [InlineData("event-id-null")]
    [InlineData("event-type-missing")]
    [InlineData("timestamp-missing")]
    [InlineData("status-missing")]
    [InlineData("status-invalid")]
    public void MalformedStateDoesNotReplaceOrPersistValidState(string mutation)
    {
        var state = controller with { Faults = [new ControllerFault("fault", "light", "light", "Broken")] };
        var topic = Topic(controller.Id);
        subscriber.ProcessTelemetryMessage(topic, Payload(controller.Id, state));
        var json = JsonNode.Parse(Payload(controller.Id, state with { Revision = state.Revision + 1 }))!.AsObject();
        var stateNode = json["State"]!.AsObject();
        var room = stateNode["Rooms"]![0]!.AsObject();
        var strip = room["LightStrips"]![0]!.AsObject();
        var fault = stateNode["Faults"]![0]!.AsObject();
        switch (mutation)
        {
            case "rooms-null": stateNode["Rooms"] = null; break;
            case "rooms-missing": stateNode.Remove("Rooms"); break;
            case "floor-missing": stateNode.Remove("Floor"); break;
            case "last-seen-missing": stateNode.Remove("LastSeen"); break;
            case "room-null": stateNode["Rooms"]![0] = null; break;
            case "room-id-null": room["Id"] = null; break;
            case "room-name-missing": room.Remove("Name"); break;
            case "room-controller-blank": room["ControllerId"] = " "; break;
            case "room-controller-mismatch": room["ControllerId"] = "other-controller"; break;
            case "room-presence-missing": room.Remove("Presence"); break;
            case "room-sensor-triggered-missing": room.Remove("SensorTriggered"); break;
            case "strips-null": room["LightStrips"] = null; break;
            case "strip-null": room["LightStrips"]![0] = null; break;
            case "strip-id-null": strip["Id"] = null; break;
            case "strip-room-missing": strip.Remove("RoomId"); break;
            case "strip-room-mismatch": strip["RoomId"] = "other-room"; break;
            case "strip-on-missing": strip.Remove("IsOn"); break;
            case "strip-faulted-missing": strip.Remove("IsFaulted"); break;
            case "faults-null": stateNode["Faults"] = null; break;
            case "fault-null": stateNode["Faults"]![0] = null; break;
            case "fault-id-null": fault["Id"] = null; break;
            case "fault-scope-missing": fault.Remove("Scope"); break;
            case "fault-target-blank": fault["TargetId"] = " "; break;
            case "fault-description-null": fault["Description"] = null; break;
            case "event-id-null": json["EventId"] = null; break;
            case "event-type-missing": json.Remove("EventType"); break;
            case "timestamp-missing": json.Remove("Timestamp"); break;
            case "status-missing": stateNode.Remove("Status"); break;
            case "status-invalid": stateNode["Status"] = 99; break;
            default: throw new ArgumentOutOfRangeException(nameof(mutation));
        }

        subscriber.ProcessTelemetryMessage(topic, json.ToJsonString());

        Assert.Equal(state.Revision, store.GetController(controller.Id)!.Revision);
        Assert.Single(store.GetEvents());
        var restarted = new TelemetryStore(TelemetryTestDatabase.Configuration());
        Assert.Equal(state.Revision, restarted.GetController(controller.Id)!.Revision);
        Assert.Single(restarted.GetEvents());
    }

    [Fact]
    public void EmptyCollectionsAndOptionalFieldsAreAccepted()
    {
        var state = controller with { Rooms = [], Faults = [] };
        var json = JsonNode.Parse(Payload(controller.Id, state))!.AsObject();
        json["State"]!.AsObject().Remove("Revision");
        subscriber.ProcessTelemetryMessage(Topic(controller.Id), json.ToJsonString());

        Assert.Empty(store.GetController(controller.Id)!.Rooms);
        Assert.Single(store.GetEvents());
    }

    [Fact]
    public void OptionalRoomSensorIdMayBeOmitted()
    {
        var json = JsonNode.Parse(Payload(controller.Id, controller))!.AsObject();
        foreach (var room in json["State"]!["Rooms"]!.AsArray())
            room!.AsObject().Remove("SensorId");
        subscriber.ProcessTelemetryMessage(Topic(controller.Id), json.ToJsonString());

        Assert.All(store.GetController(controller.Id)!.Rooms, room => Assert.Null(room.SensorId));
        Assert.Single(store.GetEvents());
    }

    private static string Payload(string? controllerId, ControllerState? state) =>
        JsonSerializer.Serialize(new DeviceTelemetry("event", controllerId!, "state.changed", DateTimeOffset.UtcNow, state!));

    private static string Topic(string controllerId) =>
        $"buildings/{TelemetryTestDatabase.BuildingId:D}/controllers/{controllerId}/telemetry";

    private static NpgsqlConnection OpenInitialization()
    {
        var connection = new NpgsqlConnection(TelemetryTestDatabase.InitializationConnectionString);
        connection.Open();
        return connection;
    }

    private sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance(TimeSpan amount) => now += amount;
    }
}
