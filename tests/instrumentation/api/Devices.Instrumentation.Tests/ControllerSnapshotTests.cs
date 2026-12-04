using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Devices.Contracts;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[Collection(TelemetryDatabaseCollection.Name)]
public sealed class ControllerSnapshotTests
{
    private readonly ControllerState[] controllers = DeviceIds.CreateBuilding().Take(2).ToArray();
    private TelemetryStore CreateStore() => new(TelemetryTestDatabase.Configuration());

    public ControllerSnapshotTests() => TelemetryTestDatabase.Reset();

    [Fact]
    public void SnapshotAvailabilityExpiresAtTheConfiguredStaleThreshold()
    {
        const int staleAfterSeconds = 30;
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var configuration = TelemetryTestDatabase.Configuration(new Dictionary<string, string?>
        {
            ["Telemetry:StaleAfterSeconds"] = staleAfterSeconds.ToString()
        });
        var store = new TelemetryStore(TelemetryTestDatabase.BuildingId, configuration, clock: clock);

        Assert.False(store.HasCurrentSnapshot);
        Assert.True(store.ApplySnapshot(new BuildingControllerSnapshot(0, [])));
        Assert.True(store.HasCurrentSnapshot);
        clock.Advance(TimeSpan.FromSeconds(staleAfterSeconds));
        Assert.True(store.HasCurrentSnapshot);
        clock.Advance(TimeSpan.FromTicks(1));
        Assert.False(store.HasCurrentSnapshot);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RestartDoesNotRecordUnchangedHttpStateAsNewEvent(bool legacy)
    {
        var original = CreateStore();
        original.ApplySnapshot(new(1, controllers));
        var eventsBefore = original.GetEvents().Count;

        var restarted = CreateStore();
        if (legacy)
            restarted.ApplyLegacyControllers(controllers);
        else
            Assert.True(restarted.ApplySnapshot(new(1, controllers)));
        Assert.Equal(eventsBefore, restarted.GetEvents().Count);

        var changed = new[] { controllers[0] with { Revision = controllers[0].Revision + 1 }, controllers[1] };
        if (legacy)
            restarted.ApplyLegacyControllers(changed);
        else
            Assert.True(restarted.ApplySnapshot(new(1, changed)));
        Assert.Equal(eventsBefore + 1, restarted.GetEvents().Count);
    }

    [Fact]
    public void RemovalIsDurableAndRejectsLateMessagesAndStaleSnapshots()
    {
        var store = CreateStore();
        store.Ingest(Event("original", controllers[1]));
        Assert.True(store.ApplySnapshot(new(4, controllers)));
        Assert.True(store.ApplySnapshot(new(5, [controllers[0]])));
        store.Ingest(Event("unknown", controllers[1] with { Id = "not-in-snapshot" }));
        store.Ingest(Event("late", controllers[1] with { Revision = 100 }));
        store.IngestFallbackChange(Event("late-http", controllers[1]));
        store.Observe(controllers[1].Id);
        Assert.Null(store.GetController(controllers[1].Id));
        Assert.Null(store.GetController("not-in-snapshot"));
        Assert.Contains(store.GetEvents(), e => e.EventId == "original");
        Assert.DoesNotContain(store.GetEvents(), e => e.EventId == "late" || e.EventId == "late-http");
        Assert.False(store.ApplySnapshot(new(4, controllers)));
        Assert.Equal(0L, CountRows("controller_latest", controllers[1].Id));
        Assert.Equal(0L, CountRows("controller_observed", controllers[1].Id));
        Assert.Equal(1L, CountRows("controller_tombstones", controllers[1].Id));

        var restarted = CreateStore();
        Assert.False(restarted.ApplySnapshot(new(4, controllers)));
        restarted.Ingest(Event("after-restart", controllers[1]));
        Assert.Null(restarted.GetController(controllers[1].Id));
        Assert.Contains(restarted.GetEvents(), e => e.EventId == "original");
        Assert.Throws<InvalidDataException>(() => restarted.ApplySnapshot(new(6, controllers)));
        Assert.True(restarted.ApplySnapshot(new(6, [controllers[0], controllers[1] with { Id = "new-controller", Rooms = [] }])));
        Assert.NotNull(restarted.GetController("new-controller"));
    }

    [Fact]
    public void SnapshotFailureRollsBackMembershipRemovalAndState()
    {
        var store = CreateStore();
        store.ApplySnapshot(new(1, controllers));
        using (var connection = OpenInitialization())
        using (var command = connection.CreateCommand())
        {
            command.CommandText = """
                CREATE FUNCTION telemetry.reject_snapshot_tombstone() RETURNS trigger
                LANGUAGE plpgsql AS $body$
                BEGIN
                    RAISE EXCEPTION 'rejected';
                END;
                $body$
                """;
            command.ExecuteNonQuery();
        }
        using (var connection = OpenInitialization())
        using (var command = connection.CreateCommand())
        {
            command.CommandText = """
                CREATE TRIGGER reject_snapshot BEFORE INSERT ON telemetry.controller_tombstones
                FOR EACH ROW EXECUTE FUNCTION telemetry.reject_snapshot_tombstone()
                """;
            command.ExecuteNonQuery();
        }
        try
        {
            Assert.Throws<PostgresException>(() => store.ApplySnapshot(new(2, [controllers[0]])));
        }
        finally
        {
            using var connection = OpenInitialization();
            using var command = connection.CreateCommand();
            command.CommandText = "DROP TRIGGER reject_snapshot ON telemetry.controller_tombstones";
            command.ExecuteNonQuery();
            command.CommandText = "DROP FUNCTION telemetry.reject_snapshot_tombstone()";
            command.ExecuteNonQuery();
        }
        Assert.NotNull(store.GetController(controllers[1].Id));
        var restarted = CreateStore();
        Assert.NotNull(restarted.GetController(controllers[1].Id));
        Assert.True(restarted.ApplySnapshot(new(1, controllers)));
    }

    [Fact]
    public void SameRevisionRequiresSameMembershipAndRetainedUpdatesAcceptResetRevision()
    {
        var store = CreateStore();
        store.ApplySnapshot(new(10, [controllers[0] with { Revision = 100, Status = ControllerStatus.Faulted }]));
        Assert.Throws<InvalidDataException>(() => store.ApplySnapshot(new(10, [])));
        store.ApplySnapshot(new(10, [controllers[0] with { Revision = 1, Status = ControllerStatus.Healthy }]));
        Assert.Equal(1, store.GetController(controllers[0].Id)!.Revision);
        Assert.Equal(ControllerStatus.Healthy, store.GetController(controllers[0].Id)!.Status);
    }

    [Theory]
    [InlineData(false, "null-room")]
    [InlineData(false, "null-strip")]
    [InlineData(false, "room-name")]
    [InlineData(false, "room-controller")]
    [InlineData(false, "room-owner")]
    [InlineData(false, "strip-id")]
    [InlineData(false, "strip-room")]
    [InlineData(false, "strip-owner")]
    [InlineData(false, "null-fault")]
    [InlineData(false, "fault-scope")]
    [InlineData(false, "fault-description")]
    [InlineData(false, "invalid-status")]
    [InlineData(true, "null-room")]
    [InlineData(true, "null-strip")]
    [InlineData(true, "room-name")]
    [InlineData(true, "room-controller")]
    [InlineData(true, "room-owner")]
    [InlineData(true, "strip-id")]
    [InlineData(true, "strip-room")]
    [InlineData(true, "strip-owner")]
    [InlineData(true, "null-fault")]
    [InlineData(true, "fault-scope")]
    [InlineData(true, "fault-description")]
    [InlineData(true, "invalid-status")]
    public void InvalidNestedControllersAreRejectedAtomically(bool legacy, string mutation)
    {
        var store = CreateStore();
        store.ApplySnapshot(new(1, controllers));
        var room = controllers[0].Rooms[0];
        var strip = room.LightStrips[0];
        var fault = new ControllerFault("fault", "light", strip.Id, "Broken");
        var invalid = mutation switch
        {
            "null-room" => controllers[0] with { Rooms = [null!] },
            "null-strip" => controllers[0] with { Rooms = [room with { LightStrips = [null!] }] },
            "room-name" => controllers[0] with { Rooms = [room with { Name = null! }] },
            "room-controller" => controllers[0] with { Rooms = [room with { ControllerId = " " }] },
            "room-owner" => controllers[0] with { Rooms = [room with { ControllerId = "other-controller" }] },
            "strip-id" => controllers[0] with { Rooms = [room with { LightStrips = [strip with { Id = null! }] }] },
            "strip-room" => controllers[0] with { Rooms = [room with { LightStrips = [strip with { RoomId = "" }] }] },
            "strip-owner" => controllers[0] with { Rooms = [room with { LightStrips = [strip with { RoomId = "other-room" }] }] },
            "null-fault" => controllers[0] with { Faults = [null!] },
            "fault-scope" => controllers[0] with { Faults = [fault with { Scope = null! }] },
            "fault-description" => controllers[0] with { Faults = [fault with { Description = "" }] },
            "invalid-status" => controllers[0] with { Status = (ControllerStatus)99 },
            _ => throw new ArgumentOutOfRangeException(nameof(mutation))
        };
        var eventCount = store.GetEvents().Count;

        if (legacy)
            Assert.Throws<InvalidDataException>(() => store.ApplyLegacyControllers(
                [controllers[1] with { Revision = 100 }, invalid]));
        else
            Assert.Throws<InvalidDataException>(() => store.ApplySnapshot(new(2, [invalid])));

        var restarted = CreateStore();
        foreach (var current in new[] { store, restarted })
        {
            Assert.Equal(2, current.GetSnapshot().Count);
            Assert.Equal(controllers[1].Revision, current.GetController(controllers[1].Id)!.Revision);
            Assert.Equal(eventCount, current.GetEvents().Count);
            Assert.True(current.ApplySnapshot(new(1, controllers)));
        }
        Assert.Equal(0L, CountRows("controller_tombstones", controllers[1].Id));
    }

    [Fact]
    public async Task HttpRejectsOmittedRequiredNestedFieldsBeforeChangingState()
    {
        var store = CreateStore();
        store.ApplySnapshot(new(1, controllers));
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var array = JsonSerializer.SerializeToNode(new[] { controllers[0] }, options)!.AsArray();
        array[0]!["rooms"]![0]!["lightStrips"]![0]!.AsObject().Remove("isOn");
        var json = new JsonObject { ["revision"] = 2, ["controllers"] = array }.ToJsonString();
        using var http = new HttpClient(new Handler(_ => Response(HttpStatusCode.OK, json)))
        { BaseAddress = new Uri("http://simulator") };
        var configuration = TelemetryTestDatabase.Configuration();
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            configuration, store, new TestInstrumentationTokenProvider());

        await Assert.ThrowsAsync<JsonException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));

        var restarted = CreateStore();
        Assert.Equal(2, restarted.GetSnapshot().Count);
        Assert.True(restarted.ApplySnapshot(new(1, controllers)));
        Assert.Equal(0L, CountRows("controller_tombstones", controllers[1].Id));
    }

    [Fact]
    public async Task HttpPollingContinuesAfterOneBuildingSnapshotFails()
    {
        TelemetryTestDatabase.Reset();
        var failedBuilding = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c516");
        var healthyBuilding = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c517");
        var controller = controllers[0];
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        await using var app = builder.Build();
        app.MapGet("/api/buildings/discovery", () =>
            Results.Json(new { buildingIds = new[] { failedBuilding, healthyBuilding } }));
        app.MapGet("/api/buildings/{buildingId:guid}/controller-snapshot", (Guid buildingId) =>
        {
            if (buildingId == failedBuilding) return Results.StatusCode(503);
            return Results.Json(new BuildingControllerSnapshot(1, [controller]));
        });
        await app.StartAsync();
        var origin = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        var configuration = TelemetryTestDatabase.Configuration(new Dictionary<string, string?>
        {
            ["Telemetry:SimulatorBaseUrl"] = origin,
            ["Mqtt:Host"] = "127.0.0.1",
            ["Mqtt:Port"] = "1"
        });
        var stores = new TelemetryStoreRegistry(configuration, NullLoggerFactory.Instance);
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            configuration, stores, new TestInstrumentationTokenProvider());

        try
        {
            await subscriber.StartAsync(CancellationToken.None);
            Assert.True(SpinWait.SpinUntil(() =>
                    subscriber.Status.HttpAvailable &&
                    stores.TryGet(healthyBuilding, out var store) &&
                    store.GetController(controller.Id) is not null,
                TimeSpan.FromSeconds(10)), "Healthy building snapshot was not polled after the preceding failure.");
            Assert.True(subscriber.Status.HttpAvailable);
            Assert.True(stores.TryGet(failedBuilding, out var failedStore));
            Assert.Empty(failedStore.GetSnapshot());
            Assert.True(stores.TryGet(healthyBuilding, out var loadedStore));
            Assert.NotNull(loadedStore.GetController(controller.Id));
            Assert.Contains("HTTP fallback active", subscriber.Status.Message);
            Assert.NotEmpty(stores.GetTrafficSnapshot(failedBuilding)!.Records);
            Assert.All(stores.GetTrafficSnapshot(failedBuilding)!.Records,
                record => Assert.Equal("error", record.Outcome));
            Assert.NotEmpty(stores.GetTrafficSnapshot(healthyBuilding)!.Records);
            Assert.All(stores.GetTrafficSnapshot(healthyBuilding)!.Records,
                record => Assert.Equal("success", record.Outcome));
        }
        finally
        {
            await subscriber.StopAsync(CancellationToken.None);
            await app.StopAsync();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task HttpValidatesNestedValuesAndAllowsOptionalFields(bool malformed)
    {
        var store = CreateStore();
        store.ApplySnapshot(new(1, controllers));
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var array = JsonSerializer.SerializeToNode(controllers, options)!.AsArray();
        array[0]!.AsObject().Remove("revision");
        array[0]!["rooms"]![0]!.AsObject().Remove("sensorId");
        if (malformed) array[0]!["rooms"]![0]!["lightStrips"]![0] = null;
        var json = new JsonObject { ["revision"] = 1, ["controllers"] = array }.ToJsonString();
        using var http = new HttpClient(new Handler(_ => Response(HttpStatusCode.OK, json)))
        { BaseAddress = new Uri("http://simulator") };
        var configuration = TelemetryTestDatabase.Configuration();
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            configuration, store, new TestInstrumentationTokenProvider());

        if (malformed)
            await Assert.ThrowsAsync<InvalidDataException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));
        else
            await subscriber.PollOnceAsync(http, CancellationToken.None);

        var restarted = CreateStore();
        Assert.Equal(2, restarted.GetSnapshot().Count);
        Assert.Null(restarted.GetController(controllers[0].Id)!.Rooms[0].SensorId);
        Assert.True(restarted.ApplySnapshot(new(1, controllers)));
    }

    [Theory]
    [InlineData(false, "null-strip")]
    [InlineData(false, "missing-field")]
    [InlineData(false, "invalid-json")]
    [InlineData(false, "room-owner")]
    [InlineData(false, "strip-owner")]
    [InlineData(true, "null-strip")]
    [InlineData(true, "missing-field")]
    [InlineData(true, "invalid-json")]
    [InlineData(true, "room-owner")]
    [InlineData(true, "strip-owner")]
    public void RestartSkipsMalformedRowsAndHttpCanRestoreLatest(bool legacy, string mutation)
    {
        var store = CreateStore();
        store.ApplySnapshot(new(1, controllers));
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        var state = JsonSerializer.SerializeToNode(controllers[0], options)!.AsObject();
        if (mutation == "null-strip")
            state["rooms"]![0]!["lightStrips"]![0] = null;
        if (mutation == "missing-field")
            state["rooms"]![0]!.AsObject().Remove("presence");
        if (mutation == "room-owner")
            state["rooms"]![0]!["controllerId"] = "other-controller";
        if (mutation == "strip-owner")
            state["rooms"]![0]!["lightStrips"]![0]!["roomId"] = "other-room";
        var badState = mutation == "invalid-json" ? "{" : state.ToJsonString();
        var existingEvent = store.GetEvents().Single(e => e.ControllerId == controllers[0].Id);
        var badEvent = JsonSerializer.SerializeToNode(existingEvent, options)!.AsObject();
        badEvent["state"] = mutation == "invalid-json" ? null : state.DeepClone();
        using (var connection = Open())
        using (var command = connection.CreateCommand())
        {
            command.CommandText = "UPDATE telemetry.controller_latest SET payload = @state WHERE controller_id = @id";
            command.Parameters.AddWithValue("state", badState);
            command.Parameters.AddWithValue("id", controllers[0].Id);
            command.ExecuteNonQuery();
            command.Parameters.Clear();
            command.CommandText = "UPDATE telemetry.telemetry_events SET payload = @event WHERE controller_id = @id";
            command.Parameters.AddWithValue("event", badEvent.ToJsonString());
            command.Parameters.AddWithValue("id", controllers[0].Id);
            command.ExecuteNonQuery();
            command.Parameters.Clear();
            command.CommandText = """
                INSERT INTO telemetry.telemetry_events
                    (building_id, event_id, controller_id, event_type, timestamp, payload)
                VALUES (@buildingId, 'broken-json', @id, 'state', '9999-01-01'::timestamptz, '{')
                """;
            command.Parameters.AddWithValue("buildingId", TelemetryTestDatabase.BuildingId);
            command.Parameters.AddWithValue("id", controllers[0].Id);
            command.ExecuteNonQuery();
        }
        var logger = new CaptureLogger();
        var configuration = TelemetryTestDatabase.Configuration();

        var restarted = new TelemetryStore(configuration, logger);

        Assert.Null(restarted.GetController(controllers[0].Id));
        Assert.NotNull(restarted.GetController(controllers[1].Id));
        Assert.Single(restarted.GetEvents());
        Assert.True(logger.Warnings >= 3);
        Assert.Equal(1L, CountRows("controller_latest", controllers[0].Id));
        Assert.Equal(2L, CountRows("telemetry_events", controllers[0].Id));

        if (legacy)
            restarted.ApplyLegacyControllers(controllers);
        else
            Assert.True(restarted.ApplySnapshot(new(1, controllers)));
        Assert.NotNull(restarted.GetController(controllers[0].Id));
        Assert.NotNull(CreateStore().GetController(controllers[0].Id));
        Assert.Equal(3L, CountRows("telemetry_events", controllers[0].Id));
    }

    [Fact]
    public async Task HttpResponseTimeIncludesBodyBufferingButExcludesTokenAcquisitionAndParsing()
    {
        var store = CreateStore();
        var stores = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, store);
        var clock = new TestClock(new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero));
        var headerDuration = TimeSpan.FromMilliseconds(10);
        var bodyDuration = TimeSpan.FromMilliseconds(25);
        using var http = new HttpClient(new Handler(_ =>
        {
            clock.Advance(headerDuration);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new TimeAdvancingContent("{", clock, bodyDuration)
            };
        }))
        { BaseAddress = new Uri("http://simulator") };
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            TelemetryTestDatabase.Configuration(), stores,
            new AdvancingTokenProvider(clock, TimeSpan.FromMinutes(1)), clock);

        await Assert.ThrowsAnyAsync<JsonException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));

        var record = Assert.Single(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records);
        Assert.Equal("error", record.Outcome);
        Assert.Equal((headerDuration + bodyDuration).TotalMilliseconds, record.ResponseTimeMs);
    }

    [Fact]
    public async Task PollUsesScopedSnapshotAndNeverFallsBackToLegacyRoutes()
    {
        var store = CreateStore();
        var calls = new List<string>();
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        options.Converters.Add(new JsonStringEnumConverter());
        var mode = 0;
        var snapshotPath = $"/api/buildings/{TelemetryTestDatabase.BuildingId:D}/controller-snapshot";
        using var http = new HttpClient(new Handler(request =>
        {
            Assert.Equal("Bearer", request.Headers.Authorization?.Scheme);
            Assert.Equal("test-access-token", request.Headers.Authorization?.Parameter);
            calls.Add(request.RequestUri!.AbsolutePath);
            return (mode, request.RequestUri.AbsolutePath) switch
            {
                (0, _) => Response(HttpStatusCode.OK, JsonSerializer.Serialize(new BuildingControllerSnapshot(1, controllers), options)),
                (1, _) => throw new HttpRequestException("Simulator is unavailable."),
                (2, _) => Response(HttpStatusCode.OK, """{"controllers":[]}"""),
                (3, _) => Response(HttpStatusCode.OK, JsonSerializer.Serialize(new BuildingControllerSnapshot(2, [controllers[0]]), options)),
                (4, _) => Response(HttpStatusCode.NotFound, ""),
                _ => throw new InvalidOperationException()
            };
        }))
        { BaseAddress = new Uri("http://simulator") };
        var stores = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, store);
        var subscriber = new TelemetrySubscriber(NullLogger<TelemetrySubscriber>.Instance,
            TelemetryTestDatabase.Configuration(), stores, new TestInstrumentationTokenProvider());
        await subscriber.PollOnceAsync(http, CancellationToken.None);
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Equal(2, store.GetSnapshot().Count);
        Assert.Collection(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records,
            record =>
            {
                Assert.Equal("http", record.Source);
                Assert.Null(record.ControllerId);
                Assert.Equal("snapshot.polled", record.Activity);
                Assert.Equal("success", record.Outcome);
                Assert.True(record.ResponseTimeMs is >= 0);
                Assert.Equal(TimeSpan.Zero, record.Timestamp.Offset);
            });
        await subscriber.PollOnceAsync(http, CancellationToken.None);
        Assert.Equal(2, stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records.Count);
        calls.Clear();
        mode = 1;
        await Assert.ThrowsAsync<HttpRequestException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));
        Assert.Equal("snapshot.failed", stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].Activity);
        Assert.Equal("error", stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].Outcome);
        Assert.Null(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].ResponseTimeMs);
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Equal(2, store.GetSnapshot().Count);
        calls.Clear();
        mode = 2;
        await Assert.ThrowsAsync<InvalidDataException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));
        Assert.Equal("error", stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].Outcome);
        Assert.True(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].ResponseTimeMs is >= 0);
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Equal(2, store.GetSnapshot().Count);
        calls.Clear();
        mode = 3;
        await subscriber.PollOnceAsync(http, CancellationToken.None);
        Assert.Equal("success", stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].Outcome);
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Null(store.GetController(controllers[1].Id));
        calls.Clear();
        mode = 4;
        await Assert.ThrowsAsync<HttpRequestException>(() => subscriber.PollOnceAsync(http, CancellationToken.None));
        Assert.Equal("error", stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].Outcome);
        Assert.True(stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records[^1].ResponseTimeMs is >= 0);
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Single(store.GetSnapshot());
        var recordsBeforeUnknownBuilding = stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records.Count;
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            subscriber.PollOnceAsync(http, Guid.NewGuid(), CancellationToken.None));
        Assert.Equal(new[] { snapshotPath }, calls);
        Assert.Equal(recordsBeforeUnknownBuilding,
            stores.GetTrafficSnapshot(TelemetryTestDatabase.BuildingId)!.Records.Count);
    }

    private static DeviceTelemetry Event(string id, ControllerState state) =>
        new(id, state.Id, "state.changed", DateTimeOffset.UtcNow, state);

    private static HttpResponseMessage Response(HttpStatusCode code, string content) =>
        new(code) { Content = new StringContent(content) };

    private long CountRows(string table, string id)
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = $"SELECT COUNT(*) FROM telemetry.{table} WHERE controller_id = @id";
        command.Parameters.AddWithValue("id", id);
        return (long)command.ExecuteScalar()!;
    }

    private static NpgsqlConnection Open()
    {
        var connection = new NpgsqlConnection(TelemetryTestDatabase.ConnectionString);
        connection.Open();
        return connection;
    }

    private static NpgsqlConnection OpenInitialization()
    {
        var connection = new NpgsqlConnection(TelemetryTestDatabase.InitializationConnectionString);
        connection.Open();
        return connection;
    }

    private sealed class Handler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(respond(request));
    }

    private sealed class AdvancingTokenProvider(TestClock clock, TimeSpan duration) : IInstrumentationM2MTokenProvider
    {
        public Task<string> GetTokenAsync(CancellationToken cancellationToken)
        {
            clock.Advance(duration);
            return Task.FromResult("test-access-token");
        }
    }

    private sealed class TimeAdvancingContent(string content, TestClock clock, TimeSpan duration) : HttpContent
    {
        private readonly byte[] contentBytes = Encoding.UTF8.GetBytes(content);

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            WriteContentAsync(stream, CancellationToken.None);

        protected override Task SerializeToStreamAsync(
            Stream stream, TransportContext? context, CancellationToken cancellationToken) =>
            WriteContentAsync(stream, cancellationToken);

        protected override bool TryComputeLength(out long length)
        {
            length = contentBytes.Length;
            return true;
        }

        private async Task WriteContentAsync(Stream stream, CancellationToken cancellationToken)
        {
            await stream.WriteAsync(contentBytes, cancellationToken);
            clock.Advance(duration);
        }
    }

    private sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset current = now;
        private long timestampTicks;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override DateTimeOffset GetUtcNow() => current;
        public override long GetTimestamp() => timestampTicks;

        public void Advance(TimeSpan duration)
        {
            current += duration;
            timestampTicks += duration.Ticks;
        }
    }

    private sealed class CaptureLogger : ILogger<TelemetryStore>
    {
        public int Warnings { get; private set; }
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (logLevel == LogLevel.Warning) Warnings++;
        }
    }
}
