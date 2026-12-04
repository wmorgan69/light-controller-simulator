using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using System.Reflection;
using System.Threading.Channels;
using Devices.Contracts;

[Collection(ControlDatabaseCollection.Name)]
public sealed class Phase6PostgresTests
{
    [Fact]
    public void FreshCurrentSchemaInitializesIdempotentlyWithoutLegacyCutoverObjects()
    {
        ControlTestDatabase.ResetEmpty();

        BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString);

        Assert.Equal(3, ControlTestDatabase.Scalar(
            "SELECT version FROM control.schema_version WHERE singleton_key = 1"));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building_design")!);
        Assert.False((bool)ControlTestDatabase.InitializationScalar("""
            SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'control' AND table_name = 'building'
                  AND column_name = 'singleton_key'
            )
            """)!);
        Assert.True((bool)ControlTestDatabase.InitializationScalar("""
            SELECT count(*) = 3
            FROM information_schema.columns
            WHERE table_schema = 'control' AND table_name = 'building'
              AND column_name IN ('latitude', 'longitude', 'created_by_user_id')
            """)!);
        Assert.False((bool)ControlTestDatabase.InitializationScalar(
            "SELECT to_regclass('control.legacy_mqtt_topic_cleanup') IS NOT NULL")!);
    }

    [Fact]
    public void InitializationRejectsIncompatibleBuildingShapeWithoutChangingItsData()
    {
        ControlTestDatabase.Reset();
        var buildingId = (Guid)ControlTestDatabase.Scalar("SELECT id FROM control.building LIMIT 1")!;
        var design = ControlTestDatabase.Scalar("SELECT design::text FROM control.building_design LIMIT 1");
        ControlTestDatabase.Execute("""
            ALTER TABLE control.building
                DROP COLUMN latitude, DROP COLUMN longitude, DROP COLUMN created_by_user_id,
                DROP COLUMN runtime_lease_key,
                ADD COLUMN singleton_key smallint NOT NULL DEFAULT 1 UNIQUE CHECK (singleton_key = 1);
            DROP TABLE control.audit_event;
            """);

        var error = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));

        Assert.Contains("incompatible", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(buildingId, ControlTestDatabase.Scalar("SELECT id FROM control.building LIMIT 1"));
        Assert.Equal(design, ControlTestDatabase.Scalar("SELECT design::text FROM control.building_design LIMIT 1"));
        Assert.Equal(3, ControlTestDatabase.Scalar("SELECT version FROM control.schema_version"));
        Assert.Contains("incompatible", Assert.Throws<InvalidOperationException>(() =>
            new BuildingDesignStore(ControlTestDatabase.ConnectionString, buildingId)).Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void FreshSchemaProvidesPositiveDetailsRevisionAndRuntimeGrants()
    {
        ControlTestDatabase.Reset();
        BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString);
        Assert.Equal(3, ControlTestDatabase.Scalar("SELECT version FROM control.schema_version"));
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT details_revision FROM control.building"));
        Assert.True((bool)ControlTestDatabase.Scalar("SELECT has_table_privilege(current_user, 'control.building', 'SELECT,INSERT,UPDATE')")!);
        Assert.False((bool)ControlTestDatabase.Scalar("SELECT has_table_privilege(current_user, 'control.schema_version', 'UPDATE')")!);
        Assert.Throws<PostgresException>(() => ControlTestDatabase.Execute("UPDATE control.building SET details_revision = 0"));
        Assert.Throws<PostgresException>(() => ControlTestDatabase.Execute("UPDATE control.building SET details_revision = NULL"));
    }

    [Fact]
    public void RuntimeRejectsMissingDetailsRevisionConstraint()
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("ALTER TABLE control.building DROP CONSTRAINT building_details_revision_positive");
        var error = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Contains("details revision", error.Message);
    }

    [Fact]
    public void CurrentVersionMissingDetailsRevisionIsRejectedWithoutChangingData()
    {
        ControlTestDatabase.Reset();
        var building = ControlTestDatabase.Scalar("SELECT id FROM control.building");
        ControlTestDatabase.Execute("ALTER TABLE control.building DROP COLUMN details_revision");
        var initializationError = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        var runtimeError = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Contains("details revision", initializationError.Message);
        Assert.Contains("details revision", runtimeError.Message);
        Assert.Equal(3, ControlTestDatabase.Scalar("SELECT version FROM control.schema_version"));
        Assert.Equal(building, ControlTestDatabase.Scalar("SELECT id FROM control.building"));
    }

    [Fact]
    public void VersionOneSchemaIsRejectedWithoutChangingDataOrGrants()
    {
        ControlTestDatabase.Reset();
        var building = ControlTestDatabase.Scalar("SELECT id FROM control.building");
        var owner = ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'");
        var design = ControlTestDatabase.Scalar("SELECT design::text FROM control.building_design");
        ControlTestDatabase.Execute("""
            ALTER TABLE control.building DROP COLUMN details_revision;
            UPDATE control.schema_version SET version = 1 WHERE singleton_key = 1;
            """);
        var initializationError = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Contains("Unsupported control schema version 1", initializationError.Message);
        var runtimeError = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Contains("Unsupported control schema version 1", runtimeError.Message);
        Assert.Equal(1, ControlTestDatabase.Scalar("SELECT version FROM control.schema_version"));
        Assert.Equal(building, ControlTestDatabase.Scalar("SELECT id FROM control.building"));
        Assert.Equal(owner, ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'"));
        Assert.Equal(design, ControlTestDatabase.Scalar("SELECT design::text FROM control.building_design"));
        Assert.True((bool)ControlTestDatabase.Scalar("SELECT has_table_privilege(current_user, 'control.building', 'SELECT,INSERT,UPDATE')")!);
        Assert.False((bool)ControlTestDatabase.InitializationScalar("""
            SELECT EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'control' AND table_name = 'building' AND column_name = 'details_revision')
            """)!);
    }

    [Fact]
    public void InitializationAndRuntimeRolesRemainSeparateAndLeastPrivileged()
    {
        ControlTestDatabase.Reset();
        Assert.False((bool)ControlTestDatabase.InitializationScalar(
            "SELECT pg_has_role(current_user, 'telemetry_app', 'MEMBER')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT pg_has_role(current_user, 'control_migrator', 'MEMBER')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_schema_privilege(current_user, 'telemetry', 'USAGE')")!);

        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SET ROLE telemetry_app";
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege,
            Assert.Throws<PostgresException>(() => command.ExecuteNonQuery()).SqlState);
    }

    [Fact]
    public async Task ConcurrentBuildingCreationHonorsTheDeploymentLimit()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 2);
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<BuildingCreationResult> Create(string name) => Task.Run(async () =>
        {
            await start.Task;
            return catalog.Create(name, null, null, Guid.NewGuid(), AuditEvent());
        });

        var first = Create("Concurrent Alpha");
        var second = Create("Concurrent Beta");
        start.SetResult();
        var results = await Task.WhenAll(first, second);

        Assert.Single(results, result => result.Status == BuildingCreationStatus.Created);
        Assert.Single(results, result => result.Status == BuildingCreationStatus.LimitReached);
        Assert.Equal(2L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.created'")!);
        Assert.Equal(results.Single(result => result.Creation is not null).Creation!.Building.Id.ToString("D"),
            ControlTestDatabase.Scalar("SELECT target_id FROM control.audit_event WHERE action = 'building.created'"));
    }

    [Fact]
    public void FailedCatalogInsertDoesNotStopHostOrPersistBuilding()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var stopped = false;

        Assert.Throws<PostgresException>(() => BuildingRuntimeRegistration.Create(
            () => catalog.Create(" ", null, null, Guid.NewGuid(), AuditEvent()),
            () => stopped = true));

        Assert.False(stopped);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public void RegisteredNewBuildingStartsWithOnlyItsBlankFloorController()
    {
        ControlTestDatabase.ResetEmpty();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString,
            ["BuildingControl:MaxBuildings"] = "3"
        }).Build();
        var runtimes = new BuildingRuntimeRegistry(configuration, catalog);
        var publisher = new MqttTelemetryPublisher(NullLogger<MqttTelemetryPublisher>.Instance, configuration, runtimes);
        var created = catalog.Create("Blank", null, null, Guid.NewGuid(), AuditEvent()).Creation!;

        Assert.True(runtimes.Register(created.Building, publisher, NullLoggerFactory.Instance));
        Assert.True(runtimes.TryGet(created.Building.Id, out var runtime));
        var controller = Assert.Single(runtime.Simulator.GetControllers());
        Assert.Equal(1, controller.Floor);
        Assert.Equal(Assert.Single(runtime.Store.Read().Active.Floors).ControllerId, controller.Id);
        Assert.Empty(controller.Rooms);
    }

    [Fact]
    public async Task RegisterSchedulesLatestStatesIndependentlyOfFullMutationQueue()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString,
            ["BuildingControl:MaxBuildings"] = "3"
        }).Build();
        var runtimes = new BuildingRuntimeRegistry(configuration, catalog);
        var publisher = new MqttTelemetryPublisher(NullLogger<MqttTelemetryPublisher>.Instance, configuration, runtimes);
        var outbound = Channel.CreateBounded<(Guid BuildingId, ControllerState State)>(new BoundedChannelOptions(128)
        {
            FullMode = BoundedChannelFullMode.DropOldest
        });
        typeof(MqttTelemetryPublisher).GetField("outbound", BindingFlags.Instance | BindingFlags.NonPublic)!
            .SetValue(publisher, outbound);
        var created = catalog.Create("New building", null, null, Guid.NewGuid(), AuditEvent()).Creation!;
        ControlTestDatabase.SeedTemplate(created.Building.Id);

        Assert.True(runtimes.Register(created.Building, publisher, NullLoggerFactory.Instance));

        Assert.True(runtimes.TryGet(created.Building.Id, out var runtime));
        var controllers = runtime.Simulator.GetControllers();
        Assert.NotEmpty(controllers);
        var roomId = controllers[0].Rooms[0].Id;
        Assert.Equal(SensorTriggerResult.Triggered, runtime.Simulator.TriggerSensor(roomId, out var updated));
        await publisher.PublishAsync(runtime.Id, updated!);
        for (var i = 0; i < 256; i++)
            await publisher.PublishAsync(Guid.Empty, controllers[0]);
        var tracker = (BuildingTelemetryRepublisher)typeof(MqttTelemetryPublisher)
            .GetField("buildingRepublisher", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(publisher)!;
        var published = new List<ControllerState>();
        await tracker.PublishPendingAsync(id =>
        {
            Assert.Equal(runtime.Id, id);
            published.AddRange(runtime.Simulator.GetControllers());
            return Task.FromResult(true);
        });
        Assert.Equal(runtime.Simulator.GetControllers(), published);
        Assert.True(published.Single(controller => controller.Id == updated!.Id).Rooms
            .Single(room => room.Id == roomId).SensorTriggered);
        Assert.True(outbound.Reader.TryRead(out var queued));
        Assert.Equal(Guid.Empty, queued.BuildingId);
    }

    [Fact]
    public void BuildingRuntimesKeepDuplicateControllerIdsIndependent()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var created = catalog.Create("Second building", null, null, Guid.NewGuid(), AuditEvent());
        Assert.Equal(BuildingCreationStatus.Created, created.Status);
        ControlTestDatabase.SeedTemplate(created.Creation!.Building.Id);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString,
            ["BuildingControl:MaxBuildings"] = "3"
        }).Build();
        var runtimes = new BuildingRuntimeRegistry(configuration, catalog).All;
        var first = Assert.Single(runtimes, runtime => runtime.Catalog.Name == "Building");
        var second = Assert.Single(runtimes, runtime => runtime.Catalog.Name == "Second building");
        first.Simulator.ActivateDesign(first.Store.Read().Active);
        second.Simulator.ActivateDesign(second.Store.Read().Active);

        var sharedControllerId = first.Simulator.GetControllers()[0].Id;
        Assert.Equal(sharedControllerId, second.Simulator.GetControllers()[0].Id);
        var roomId = first.Simulator.GetControllers()[0].Rooms[0].Id;
        Assert.Equal(SensorTriggerResult.Triggered, first.Simulator.TriggerSensor(roomId, out _));
        Assert.True(first.Simulator.GetController(sharedControllerId)!.Rooms[0].SensorTriggered);
        Assert.False(second.Simulator.GetController(sharedControllerId)!.Rooms[0].SensorTriggered);
    }

    private static ControlAuditEvent AuditEvent() =>
        new(DateTimeOffset.UtcNow, Guid.NewGuid(), "test-subject", "building.created",
            "building", null, "success", Guid.NewGuid().ToString("N"));
}
