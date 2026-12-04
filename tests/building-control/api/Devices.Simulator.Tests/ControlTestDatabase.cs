using Npgsql;
using System.Text.Json;

[CollectionDefinition(ControlDatabaseCollection.Name, DisableParallelization = true)]
public sealed class ControlDatabaseCollection
{
    public const string Name = "Control PostgreSQL database";
}

internal static class ControlTestDatabase
{
    private const string ConnectionEnvironmentVariable = "DEVICES_TEST_CONTROL_CONNECTION";
    private const string InitializationConnectionEnvironmentVariable = "DEVICES_TEST_CONTROL_INITIALIZATION_CONNECTION";
    private const string RequiredDatabasePrefix = "devices_control_test_";

    public static string ConnectionString
    {
        get
        {
            var value = Environment.GetEnvironmentVariable(ConnectionEnvironmentVariable);
            if (string.IsNullOrWhiteSpace(value))
                throw new InvalidOperationException($"{ConnectionEnvironmentVariable} must point to the isolated PostgreSQL test database.");
            var builder = new NpgsqlConnectionStringBuilder(value);
            if (builder.Database is not { } database ||
                !database.StartsWith(RequiredDatabasePrefix, StringComparison.Ordinal))
                throw new InvalidOperationException($"Simulator persistence tests only run against an explicitly isolated '{RequiredDatabasePrefix}…' database.");
            return builder.ConnectionString;
        }
    }

    public static string InitializationConnectionString
    {
        get
        {
            var value = Environment.GetEnvironmentVariable(InitializationConnectionEnvironmentVariable);
            if (string.IsNullOrWhiteSpace(value))
                throw new InvalidOperationException(
                    $"{InitializationConnectionEnvironmentVariable} must point to the isolated PostgreSQL test database.");
            var builder = new NpgsqlConnectionStringBuilder(value);
            if (builder.Database is not { } database ||
                !database.StartsWith(RequiredDatabasePrefix, StringComparison.Ordinal))
                throw new InvalidOperationException(
                    $"Simulator persistence tests only run against an explicitly isolated '{RequiredDatabasePrefix}…' database.");
            if (!string.Equals(builder.Database,
                    new NpgsqlConnectionStringBuilder(ConnectionString).Database,
                    StringComparison.Ordinal))
                throw new InvalidOperationException("The control runtime and initialization roles must use the same isolated database.");
            return builder.ConnectionString;
        }
    }

    public static void Reset()
    {
        ResetEmpty();
        var catalog = new BuildingCatalogStore(ConnectionString, 10);
        var user = Guid.NewGuid();
        var building = catalog.Create("Building", null, null, user,
            new(DateTimeOffset.UtcNow, user, "test-fixture", "building.created",
                "building", null, "success", Guid.NewGuid().ToString("N"))).Creation!.Building;
        SeedTemplate(building.Id);
        Execute("DELETE FROM control.audit_event");
        _ = new BuildingDesignStore(ConnectionString);
    }

    public static void SeedTemplate(Guid buildingId)
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            UPDATE control.building_design SET design = @design::jsonb
            WHERE id = (SELECT saved_design_id FROM control.building WHERE id = @building)
            """;
        command.Parameters.AddWithValue("design", JsonSerializer.Serialize(
            BuildingDesignSeed.Create(), new JsonSerializerOptions(JsonSerializerDefaults.Web)));
        command.Parameters.AddWithValue("building", buildingId);
        if (command.ExecuteNonQuery() != 1)
            throw new InvalidOperationException("The test building design was not found.");
    }

    public static void ResetEmpty()
    {
        DropExisting();
        BuildingDesignStore.InitializeDatabase(InitializationConnectionString);
        BuildingDesignStore.ValidateDatabase(ConnectionString);
    }

    private static void DropExisting()
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using (var command = connection.CreateCommand())
        {
            command.CommandText = """
                DROP TABLE IF EXISTS control.audit_event;
                DROP FUNCTION IF EXISTS control.delete_expired_audit_events(integer);
                DROP FUNCTION IF EXISTS control.execute_building_invitation_attempt(uuid, uuid, uuid, text, uuid, text, text, text, text);
                DROP TABLE IF EXISTS control.building_invitation_attempt;
                DROP FUNCTION IF EXISTS control.execute_building_membership_attempt(uuid, uuid, uuid, text, uuid, text, boolean, text, text);
                DROP TABLE IF EXISTS control.building_membership_attempt;
                DROP TABLE IF EXISTS control.account_provisioning_request;
                DROP TABLE IF EXISTS control.building_invitation;
                DROP FUNCTION IF EXISTS control.create_building_invitation(uuid, uuid, text, text, text, text);
                DROP FUNCTION IF EXISTS control.respond_building_invitation(uuid, uuid, text, text, text, text);
                DROP FUNCTION IF EXISTS control.revoke_building_invitation(uuid, uuid, uuid, text, text);
                DROP FUNCTION IF EXISTS control.expire_building_invitations(integer);
                DROP FUNCTION IF EXISTS control.lock_provisioning_request();
                DROP FUNCTION IF EXISTS control.finish_provisioning_request(uuid, boolean, boolean);
                DROP FUNCTION IF EXISTS control.check_accepted_invitation_membership();
                DROP TABLE IF EXISTS control.controller_mqtt_retained_cleanup;
                DROP TABLE IF EXISTS control.retired_design_entity_id;
                DROP TABLE IF EXISTS control.building_member;
                DROP TABLE IF EXISTS control.building, control.building_design CASCADE;
                DROP TABLE IF EXISTS control.schema_version;
                DROP FUNCTION IF EXISTS control.lock_membership_buildings();
                DROP FUNCTION IF EXISTS control.check_building_owner();
                DROP FUNCTION IF EXISTS control.change_building_membership(uuid, uuid, text, uuid, text, text);
                DROP FUNCTION IF EXISTS control.apply_building_membership(uuid, uuid, text, uuid, text, text);
                DROP FUNCTION IF EXISTS control.bootstrap_building_membership(uuid, uuid, text, text);
                DROP FUNCTION IF EXISTS control.leave_building_membership(uuid, uuid, boolean, text, text);
                DROP FUNCTION IF EXISTS control.set_updated_at();
                DROP FUNCTION IF EXISTS control.test_reject_design_write();
                DROP FUNCTION IF EXISTS control.test_reject_activation();
                DROP FUNCTION IF EXISTS control.test_reject_audit_event();
                """;
            command.ExecuteNonQuery();
        }

        SimulatorTelemetryTestDatabase.DropExisting();
    }

    public static void Execute(string sql)
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    public static object? Scalar(string sql)
    {
        using var connection = new NpgsqlConnection(ConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    public static object? InitializationScalar(string sql)
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

}
