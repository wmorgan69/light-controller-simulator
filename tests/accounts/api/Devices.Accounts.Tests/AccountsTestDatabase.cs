using Npgsql;

[CollectionDefinition(Name, DisableParallelization = true)]
public sealed class AccountsDatabaseCollection : ICollectionFixture<AccountsDatabaseLock>
{
    public const string Name = "Accounts and gateway PostgreSQL databases";
}

public sealed class AccountsDatabaseLock : IDisposable
{
    private readonly NpgsqlConnection connection;

    public AccountsDatabaseLock()
    {
        connection = new NpgsqlConnection(AccountsTestDatabase.GatewayConnectionString);
        connection.Open();
        // The gateway test assembly uses the same database while these tests reset its schema.
        using var command = new NpgsqlCommand("SELECT pg_advisory_lock(72491721)", connection) { CommandTimeout = 120 };
        command.ExecuteNonQuery();
    }

    public void Dispose()
    {
        using var command = new NpgsqlCommand("SELECT pg_advisory_unlock(72491721)", connection);
        command.ExecuteNonQuery();
        connection.Dispose();
    }
}

internal static class AccountsTestDatabase
{
    public const string AccountsEnvironmentVariable = "DEVICES_ACCOUNTS_TEST_CONNECTION_STRING";
    public const string GatewayEnvironmentVariable = "DEVICES_GATEWAY_TEST_CONNECTION_STRING";
    public const string AccountsMigrationEnvironmentVariable = "DEVICES_ACCOUNTS_MIGRATION_TEST_CONNECTION_STRING";
    public const string GatewayMigrationEnvironmentVariable = "DEVICES_GATEWAY_MIGRATION_TEST_CONNECTION_STRING";
    private const string DatabasePrefix = "devices_accounts_test_";

    public static string AccountsConnectionString => ReadConnectionString(AccountsEnvironmentVariable, "accounts_app");
    public static string GatewayConnectionString => ReadConnectionString(GatewayEnvironmentVariable, "gateway_app");
    private static string AccountsMigrationConnectionString =>
        ReadConnectionString(AccountsMigrationEnvironmentVariable, "accounts_migrator");
    private static string GatewayMigrationConnectionString =>
        ReadConnectionString(GatewayMigrationEnvironmentVariable, "gateway_migrator");

    public static void ResetAccounts()
    {
        using var connection = new NpgsqlConnection(AccountsMigrationConnectionString);
        connection.Open();
        using var command = new NpgsqlCommand(
            "DROP SCHEMA IF EXISTS accounts CASCADE; CREATE SCHEMA accounts AUTHORIZATION accounts_migrator;",
            connection);
        command.ExecuteNonQuery();
        _ = new Devices.Accounts.Api.Persistence.AccountsStore(Configuration("Accounts"));
    }

    public static void ResetGateway()
    {
        using var connection = new NpgsqlConnection(GatewayMigrationConnectionString);
        connection.Open();
        using var command = new NpgsqlCommand(
            "DROP SCHEMA IF EXISTS gateway CASCADE; CREATE SCHEMA gateway AUTHORIZATION gateway_migrator;",
            connection);
        command.ExecuteNonQuery();
    }

    public static void Execute(string connectionString, string sql)
    {
        using var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        using var command = new NpgsqlCommand(sql, connection);
        command.ExecuteNonQuery();
    }

    public static object? Scalar(string connectionString, string sql)
    {
        using var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        using var command = new NpgsqlCommand(sql, connection);
        return command.ExecuteScalar();
    }

    public static Microsoft.Extensions.Configuration.IConfiguration Configuration(string schema)
    {
        var configuration = new Microsoft.Extensions.Configuration.ConfigurationManager();
        configuration[$"ConnectionStrings:{schema}"] = schema == "Accounts"
            ? AccountsConnectionString
            : GatewayConnectionString;
        configuration[$"ConnectionStrings:{schema}Migrations"] = schema == "Accounts"
            ? AccountsMigrationConnectionString
            : GatewayMigrationConnectionString;
        return configuration;
    }

    private static string ReadConnectionString(string environmentVariable, string expectedRole)
    {
        var value = Environment.GetEnvironmentVariable(environmentVariable);
        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException($"{environmentVariable} must point to an isolated PostgreSQL test database.");
        var builder = new NpgsqlConnectionStringBuilder(value);
        if (!(builder.Database ?? "").StartsWith(DatabasePrefix, StringComparison.Ordinal) ||
            !string.Equals(builder.Username, expectedRole, StringComparison.Ordinal))
            throw new InvalidOperationException(
                $"{environmentVariable} must use a '{DatabasePrefix}…' database and the {expectedRole} role.");
        return builder.ConnectionString;
    }
}
