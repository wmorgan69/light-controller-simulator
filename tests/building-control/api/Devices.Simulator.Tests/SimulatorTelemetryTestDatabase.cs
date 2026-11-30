using Microsoft.Extensions.Configuration;
using Npgsql;

internal static class SimulatorTelemetryTestDatabase
{
    private const string ConnectionEnvironmentVariable = "DEVICES_TEST_TELEMETRY_CONNECTION";
    private const string InitializationEnvironmentVariable = "DEVICES_TEST_TELEMETRY_INITIALIZATION_CONNECTION";
    private const string RequiredDatabasePrefix = "devices_control_test_";

    public static string ConnectionString
    {
        get
        {
            var value = Environment.GetEnvironmentVariable(ConnectionEnvironmentVariable);
            if (string.IsNullOrWhiteSpace(value))
                throw new InvalidOperationException($"{ConnectionEnvironmentVariable} must point to the isolated PostgreSQL telemetry test database.");
            var builder = new NpgsqlConnectionStringBuilder(value);
            if (builder.Database is not { } database ||
                !database.StartsWith(RequiredDatabasePrefix, StringComparison.Ordinal))
                throw new InvalidOperationException($"Simulator MQTT tests only run against an explicitly isolated '{RequiredDatabasePrefix}…' database.");
            return builder.ConnectionString;
        }
    }

    public static string InitializationConnectionString
    {
        get
        {
            var value = Environment.GetEnvironmentVariable(InitializationEnvironmentVariable);
            if (string.IsNullOrWhiteSpace(value))
                throw new InvalidOperationException(
                    $"{InitializationEnvironmentVariable} must point to the isolated PostgreSQL telemetry test database.");
            var builder = new NpgsqlConnectionStringBuilder(value);
            if (builder.Database is not { } database ||
                !database.StartsWith(RequiredDatabasePrefix, StringComparison.Ordinal))
                throw new InvalidOperationException(
                    $"Simulator telemetry initialization only runs against an isolated '{RequiredDatabasePrefix}…' database.");
            if (!string.Equals(builder.Database,
                    new NpgsqlConnectionStringBuilder(ConnectionString).Database,
                    StringComparison.Ordinal))
                throw new InvalidOperationException("The telemetry runtime and initialization roles must use the same isolated database.");
            return builder.ConnectionString;
        }
    }

    public static void DropExisting()
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            DROP TABLE IF EXISTS telemetry.schema_version, telemetry.telemetry_events, telemetry.controller_latest,
                telemetry.controller_observed, telemetry.controller_design_revision,
                telemetry.controller_authoritative, telemetry.controller_tombstones CASCADE;
            DROP FUNCTION IF EXISTS telemetry.set_updated_at();
            """;
        command.ExecuteNonQuery();
    }

    public static void Reset(IConfiguration configuration)
    {
        TelemetryStore.InitializeDatabase(InitializationConnectionString);
        _ = new TelemetryStore(configuration);
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            TRUNCATE TABLE telemetry.telemetry_events, telemetry.controller_latest,
                telemetry.controller_observed, telemetry.controller_design_revision,
                telemetry.controller_authoritative, telemetry.controller_tombstones CASCADE;
            """;
        command.ExecuteNonQuery();
    }
}
