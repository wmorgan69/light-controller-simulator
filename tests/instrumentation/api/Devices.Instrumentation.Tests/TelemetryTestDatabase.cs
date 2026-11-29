using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[CollectionDefinition(TelemetryDatabaseCollection.Name, DisableParallelization = true)]
public sealed class TelemetryDatabaseCollection
{
    public const string Name = "Telemetry PostgreSQL database";
}

public static class TelemetryTestDatabase
{
    public static readonly Guid BuildingId = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c516");
    private static readonly Lazy<string> configuredConnectionString = new(() =>
    {
        var value = Environment.GetEnvironmentVariable("INSTRUMENTATION_TEST_CONNECTION_STRING");
        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException(
                "Set INSTRUMENTATION_TEST_CONNECTION_STRING to an isolated PostgreSQL 18 test database.");

        var builder = new NpgsqlConnectionStringBuilder(value);
        if (!(builder.Database ?? "").StartsWith("devices_instrumentation_test", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "Instrumentation tests may only modify a database named devices_instrumentation_test or devices_instrumentation_test_*.");
        return builder.ConnectionString;
    });

    public static string ConnectionString => configuredConnectionString.Value;

    private static readonly Lazy<string> configuredInitializationConnectionString = new(() =>
    {
        var value = Environment.GetEnvironmentVariable("INSTRUMENTATION_TEST_INITIALIZATION_CONNECTION_STRING");
        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException(
                "Set INSTRUMENTATION_TEST_INITIALIZATION_CONNECTION_STRING to the isolated PostgreSQL initialization role.");
        var builder = new NpgsqlConnectionStringBuilder(value);
        if (!(builder.Database ?? "").StartsWith("devices_instrumentation_test", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "Instrumentation initialization may only use a database named devices_instrumentation_test or devices_instrumentation_test_*.");
        if (!string.Equals(builder.Database,
                new NpgsqlConnectionStringBuilder(ConnectionString).Database,
                StringComparison.Ordinal))
            throw new InvalidOperationException("The telemetry runtime and initialization roles must use the same isolated database.");
        return builder.ConnectionString;
    });

    public static string InitializationConnectionString => configuredInitializationConnectionString.Value;

    public static IConfiguration Configuration(IReadOnlyDictionary<string, string?>? additionalSettings = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["ConnectionStrings:Telemetry"] = ConnectionString,
            ["Telemetry:BuildingId"] = BuildingId.ToString("D"),
            ["Telemetry:MaxBuildings"] = "10"
        };
        if (additionalSettings is not null)
            foreach (var setting in additionalSettings)
                settings[setting.Key] = setting.Value;
        return new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
    }

    public static IConfigurationBuilder CreateConfigurationBuilder() =>
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Telemetry:BuildingId"] = BuildingId.ToString("D")
        });

    public static void Reset()
    {
        TelemetryStore.InitializeDatabase(InitializationConnectionString);
        _ = new TelemetryStore(Configuration());
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            TRUNCATE TABLE telemetry.telemetry_events,
                telemetry.controller_latest,
                telemetry.controller_observed,
                telemetry.controller_design_revision,
                telemetry.controller_authoritative,
                telemetry.controller_tombstones CASCADE
            """;
        command.ExecuteNonQuery();
    }

    public static TelemetryStoreRegistry CreateStoreRegistry(IConfiguration? configuration = null)
    {
        var registry = new TelemetryStoreRegistry(configuration ?? Configuration(), NullLoggerFactory.Instance);
        _ = registry.GetOrCreate(BuildingId);
        return registry;
    }

    public static void RecreateFreshSchema()
    {
        using var connection = new NpgsqlConnection(InitializationConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            DROP TABLE IF EXISTS telemetry.schema_version,
                telemetry.telemetry_events, telemetry.controller_latest, telemetry.controller_observed,
                telemetry.controller_design_revision, telemetry.controller_authoritative,
                telemetry.controller_tombstones CASCADE;
            DROP FUNCTION IF EXISTS telemetry.set_updated_at();
            """;
        command.ExecuteNonQuery();
        transaction.Commit();
        TelemetryStore.InitializeDatabase(InitializationConnectionString);
    }
}
