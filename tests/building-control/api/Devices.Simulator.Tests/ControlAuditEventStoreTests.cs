using Microsoft.Extensions.Configuration;
using Npgsql;

[Collection(ControlDatabaseCollection.Name)]
public sealed class ControlAuditEventStoreTests
{
    [Fact]
    public async Task RuntimeRoleCanAppendAndReadAuditEventsButCannotChangeThem()
    {
        ControlTestDatabase.Reset();
        var store = CreateStore();
        await store.WriteAsync(Event(DateTimeOffset.UtcNow, "test.append"), CancellationToken.None);

        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'test.append'")!);
        Assert.True((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.audit_event', 'INSERT')")!);
        Assert.True((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.audit_event', 'SELECT')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.audit_event', 'UPDATE')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.audit_event', 'DELETE')")!);
        Assert.True((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.schema_version', 'SELECT')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.schema_version', 'INSERT')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.schema_version', 'UPDATE')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_table_privilege(current_user, 'control.schema_version', 'DELETE')")!);

        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "UPDATE control.audit_event SET outcome = 'changed' WHERE action = 'test.append'";
        var error = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync());
        Assert.Equal("42501", error.SqlState);
    }

    [Fact]
    public void AuditEventTimestampsDefaultAndUpdateWithMigrationRole()
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("""
            INSERT INTO control.audit_event
                (actor_subject, action, target_type, outcome, correlation_id)
            VALUES ('test', 'timestamp-test', 'test', 'success', 'timestamp-test')
            """);

        Assert.Equal(2L, (long)ControlTestDatabase.InitializationScalar("""
            SELECT count(*)
            FROM information_schema.columns
            WHERE table_schema = 'control' AND table_name = 'audit_event'
              AND column_name IN ('created_at', 'updated_at')
              AND data_type = 'timestamp with time zone'
              AND is_nullable = 'NO'
              AND column_default = 'clock_timestamp()'
            """)!);
        Assert.True((bool)ControlTestDatabase.InitializationScalar("""
            SELECT created_at IS NOT NULL AND updated_at IS NOT NULL
            FROM control.audit_event WHERE action = 'timestamp-test'
            """)!);
        Assert.True((bool)ControlTestDatabase.InitializationScalar("""
            WITH before_update AS MATERIALIZED (SELECT clock_timestamp() AS checked_at),
            changed AS (
                UPDATE control.audit_event AS target SET outcome = 'updated'
                FROM before_update
                WHERE target.action = 'timestamp-test'
                RETURNING target.updated_at, before_update.checked_at
            )
            SELECT bool_and(updated_at >= checked_at) FROM changed
            """)!);
    }

    [Fact]
    public void RuntimeRoleCannotCreateSchemaObjectsOrAssumeInitializationRole()
    {
        ControlTestDatabase.Reset();
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT has_schema_privilege(current_user, 'control', 'CREATE')")!);
        Assert.False((bool)ControlTestDatabase.Scalar(
            "SELECT pg_has_role(current_user, 'control_migrator', 'MEMBER')")!);
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "CREATE TABLE control.runtime_role_must_not_create (id integer)";
        var error = Assert.Throws<PostgresException>(() => command.ExecuteNonQuery());
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, error.SqlState);
    }

    [Fact]
    public async Task RetentionRemovesOnlyRowsOlderThanNinetyDays()
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("""
            INSERT INTO control.audit_event
                (occurred_at, actor_subject, action, target_type, outcome, correlation_id)
            VALUES
                (clock_timestamp() - interval '91 days', 'test', 'expired', 'test', 'success', 'expired'),
                (clock_timestamp() - interval '89 days', 'test', 'retained', 'test', 'success', 'retained')
            """);

        var deleted = await CreateStore().DeleteExpiredAsync(CancellationToken.None);

        Assert.Equal(1, deleted);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'expired'")!);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'retained'")!);
    }

    [Fact]
    public async Task RetentionRejectsNullBatchSizeWithoutDeletingExpiredEvents()
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("""
            INSERT INTO control.audit_event
                (occurred_at, actor_subject, action, target_type, outcome, correlation_id)
            VALUES
                (clock_timestamp() - interval '91 days', 'test', 'expired', 'test', 'success', 'expired')
            """);

        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT control.delete_expired_audit_events(NULL::integer)";

        var error = await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync());

        Assert.Equal("P0001", error.SqlState);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'expired'")!);
    }

    private static PostgresControlAuditEventStore CreateStore()
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString
        }).Build();
        return new PostgresControlAuditEventStore(configuration);
    }

    private static ControlAuditEvent Event(DateTimeOffset occurredAt, string action) =>
        new(occurredAt, null, "test-subject", action, "test-target", "target-id", "success", "test-correlation");
}
