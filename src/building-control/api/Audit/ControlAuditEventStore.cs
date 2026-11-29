using Npgsql;

public interface IControlAuditEventStore
{
    const int RetentionBatchSize = 1000;

    Task WriteAsync(ControlAuditEvent auditEvent, CancellationToken cancellationToken);
    Task<int> DeleteExpiredAsync(CancellationToken cancellationToken);
}

public sealed class PostgresControlAuditEventStore(IConfiguration configuration) : IControlAuditEventStore
{
    private readonly string connectionString = Required(configuration, "ConnectionStrings:Control");

    public async Task WriteAsync(ControlAuditEvent auditEvent, CancellationToken cancellationToken)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = """
            INSERT INTO control.audit_event
                (occurred_at, actor_user_id, actor_subject, action, target_type, target_id,
                 outcome, correlation_id)
            VALUES
                (@occurred_at, @actor_user_id, @actor_subject, @action, @target_type, @target_id,
                 @outcome, @correlation_id)
            """;
        command.Parameters.AddWithValue("occurred_at", auditEvent.OccurredAt);
        command.Parameters.AddWithValue("actor_user_id", (object?)auditEvent.ActorUserId ?? DBNull.Value);
        command.Parameters.AddWithValue("actor_subject", auditEvent.ActorSubject);
        command.Parameters.AddWithValue("action", auditEvent.Action);
        command.Parameters.AddWithValue("target_type", auditEvent.TargetType);
        command.Parameters.AddWithValue("target_id", (object?)auditEvent.TargetId ?? DBNull.Value);
        command.Parameters.AddWithValue("outcome", auditEvent.Outcome);
        command.Parameters.AddWithValue("correlation_id", auditEvent.CorrelationId);
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<int> DeleteExpiredAsync(CancellationToken cancellationToken)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT control.delete_expired_audit_events(@batch_size)";
        command.Parameters.AddWithValue("batch_size", IControlAuditEventStore.RetentionBatchSize);
        return Convert.ToInt32(await command.ExecuteScalarAsync(cancellationToken));
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");
}
