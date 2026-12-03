using System.ComponentModel.DataAnnotations;
using Devices.Security;
using Npgsql;
using NpgsqlTypes;

public enum BuildingInvitationCreateStatus { Created, Duplicate, RateLimited, NotAuthorized, AttemptCompleted, AttemptFenced, AttemptConflict, AttemptRateLimited }
public enum BuildingInvitationChangeStatus { Changed, Unavailable, NotAuthorized, AttemptCompleted, AttemptFenced, AttemptConflict, AttemptRateLimited }
public enum BuildingInvitationReconcileStatus { Completed, Fenced, NotAuthorized, AttemptConflict, AttemptRateLimited }
public enum ProvisioningAttemptStatus { None, Completed, Skipped, Failed }

public sealed class BuildingInvitationProvisioningException()
    : Exception("The invitation provisioning callback failed unexpectedly.");

public sealed record BuildingInvitation(
    Guid Id, Guid BuildingId, string BuildingName, string Email, string Role, DateTimeOffset ExpiresAt);

public sealed class BuildingInvitationStore(string connectionString)
{
    public BuildingInvitationCreateStatus Create(
        Guid buildingId, Guid ownerId, string email, BuildingRole role, ControlAuditEvent audit, Guid? attemptId = null)
    {
        ValidateActor(ownerId, audit);
        if (buildingId == Guid.Empty || !Enum.IsDefined(role))
            throw new ArgumentException("A building and valid role are required.");
        email = NormalizeEmail(email);
        string? result;
        if (attemptId is { } attempt)
            result = ExecuteAttempt(buildingId, ownerId, attempt, "create", null, email, role, audit);
        else
        {
            using var connection = Open();
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT control.create_building_invitation(@building, @actor, @email, @role, @subject, @correlation)";
            command.Parameters.AddWithValue("building", buildingId);
            command.Parameters.AddWithValue("actor", ownerId);
            command.Parameters.AddWithValue("email", email);
            command.Parameters.AddWithValue("role", role.ToString().ToLowerInvariant());
            AddAudit(command, audit);
            result = command.ExecuteScalar() as string;
        }
        return result switch
        {
            "created" => BuildingInvitationCreateStatus.Created,
            "duplicate" => BuildingInvitationCreateStatus.Duplicate,
            "rate_limited" => BuildingInvitationCreateStatus.RateLimited,
            "not_authorized" => BuildingInvitationCreateStatus.NotAuthorized,
            "attempt_completed" => BuildingInvitationCreateStatus.AttemptCompleted,
            "attempt_fenced" => BuildingInvitationCreateStatus.AttemptFenced,
            "attempt_conflict" => BuildingInvitationCreateStatus.AttemptConflict,
            "attempt_rate_limited" => BuildingInvitationCreateStatus.AttemptRateLimited,
            _ => throw new InvalidDataException("Invalid invitation creation result.")
        };
    }

    public IReadOnlyList<BuildingInvitation> ListForOwner(Guid buildingId, Guid ownerId, int offset, int limit) =>
        ListForOwnerWithTotalCount(buildingId, ownerId, offset, limit).Items;

    public (IReadOnlyList<BuildingInvitation> Items, long TotalCount) ListForOwnerWithTotalCount(
        Guid buildingId, Guid ownerId, int offset, int limit)
    {
        if (buildingId == Guid.Empty || ownerId == Guid.Empty)
            throw new ArgumentException("Building and owner IDs are required.");
        ValidatePagination(offset, limit);
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            WITH filtered AS MATERIALIZED (
                SELECT i.id, i.building_id, b.name, i.email, i.role, i.expires_at, i.created_at
                FROM control.building_invitation i JOIN control.building b ON b.id = i.building_id
                WHERE i.building_id = @building AND i.status = 'pending' AND i.expires_at > clock_timestamp()
                  AND EXISTS (SELECT 1 FROM control.building_member m
                      WHERE m.building_id = i.building_id AND m.user_account_id = @owner AND m.role = 'owner')
            ), page AS (
                SELECT id, building_id, name, email, role, expires_at, created_at FROM filtered
                ORDER BY created_at, id LIMIT @limit OFFSET @offset
            )
            SELECT page.id, page.building_id, page.name, page.email, page.role, page.expires_at,
                totals.total_count
            FROM (SELECT count(*) AS total_count FROM filtered) totals
            LEFT JOIN page ON true
            ORDER BY page.created_at, page.id
            """;
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("owner", ownerId);
        command.Parameters.AddWithValue("offset", offset);
        command.Parameters.AddWithValue("limit", limit);
        using var reader = command.ExecuteReader();
        var invitations = new List<BuildingInvitation>();
        long totalCount = 0;
        while (reader.Read())
        {
            totalCount = reader.GetInt64(6);
            if (!reader.IsDBNull(0))
                invitations.Add(new(reader.GetGuid(0), reader.GetGuid(1), reader.GetString(2), reader.GetString(3),
                    reader.GetString(4), new DateTimeOffset(reader.GetDateTime(5))));
        }
        return (invitations, totalCount);
    }

    public IReadOnlyList<BuildingInvitation> ListForInvitee(string email, bool emailVerified, int offset, int limit)
    {
        ValidatePagination(offset, limit);
        if (!emailVerified)
            return [];
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT i.id, i.building_id, b.name, i.email, i.role, i.expires_at
            FROM control.building_invitation i JOIN control.building b ON b.id = i.building_id
            WHERE i.email = @email AND i.status = 'pending' AND i.expires_at > clock_timestamp()
            ORDER BY i.created_at, i.id LIMIT @limit OFFSET @offset
            """;
        command.Parameters.AddWithValue("email", NormalizeEmail(email));
        return ReadList(command, offset, limit);
    }

    public BuildingInvitationChangeStatus Respond(
        Guid invitationId, Guid userId, string email, bool emailVerified, bool accept, ControlAuditEvent audit)
    {
        ValidateActor(userId, audit);
        if (invitationId == Guid.Empty)
            throw new ArgumentException("An invitation ID is required.", nameof(invitationId));
        if (!emailVerified)
            return BuildingInvitationChangeStatus.Unavailable;
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using var command = Command(connection, transaction, """
            SELECT control.respond_building_invitation(@invitation, @actor, @email, @response, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("invitation", invitationId);
        command.Parameters.AddWithValue("actor", userId);
        command.Parameters.AddWithValue("email", NormalizeEmail(email));
        command.Parameters.AddWithValue("response", accept ? "accepted" : "declined");
        AddAudit(command, audit);
        var result = command.ExecuteScalar() as string;
        if (result == "unavailable")
            return BuildingInvitationChangeStatus.Unavailable;
        if (result != "changed")
            throw new InvalidDataException("Invalid invitation response result.");
        transaction.Commit();
        return BuildingInvitationChangeStatus.Changed;
    }

    public BuildingInvitationChangeStatus Revoke(
        Guid buildingId, Guid invitationId, Guid ownerId, ControlAuditEvent audit, Guid? attemptId = null)
    {
        ValidateActor(ownerId, audit);
        if (buildingId == Guid.Empty || invitationId == Guid.Empty)
            throw new ArgumentException("Building and invitation IDs are required.");
        string? result;
        if (attemptId is { } attempt)
            result = ExecuteAttempt(buildingId, ownerId, attempt, "revoke", invitationId, null, null, audit);
        else
        {
            using var connection = Open();
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT control.revoke_building_invitation(@building, @invitation, @actor, @subject, @correlation)";
            command.Parameters.AddWithValue("building", buildingId);
            command.Parameters.AddWithValue("invitation", invitationId);
            command.Parameters.AddWithValue("actor", ownerId);
            AddAudit(command, audit);
            result = command.ExecuteScalar() as string;
        }
        return result switch
        {
            "changed" => BuildingInvitationChangeStatus.Changed,
            "unavailable" => BuildingInvitationChangeStatus.Unavailable,
            "not_authorized" => BuildingInvitationChangeStatus.NotAuthorized,
            "attempt_completed" => BuildingInvitationChangeStatus.AttemptCompleted,
            "attempt_fenced" => BuildingInvitationChangeStatus.AttemptFenced,
            "attempt_conflict" => BuildingInvitationChangeStatus.AttemptConflict,
            "attempt_rate_limited" => BuildingInvitationChangeStatus.AttemptRateLimited,
            _ => throw new InvalidDataException("Invalid invitation revocation result.")
        };
    }

    public BuildingInvitationReconcileStatus Reconcile(
        Guid buildingId, Guid ownerId, Guid attemptId, ControlAuditEvent audit) =>
        ExecuteAttempt(buildingId, ownerId, attemptId, "reconcile", null, null, null, audit) switch
        {
            "completed" => BuildingInvitationReconcileStatus.Completed,
            "fenced" => BuildingInvitationReconcileStatus.Fenced,
            "not_authorized" => BuildingInvitationReconcileStatus.NotAuthorized,
            "attempt_conflict" => BuildingInvitationReconcileStatus.AttemptConflict,
            "attempt_rate_limited" => BuildingInvitationReconcileStatus.AttemptRateLimited,
            _ => throw new InvalidDataException("Invalid invitation reconciliation result.")
        };

    private string ExecuteAttempt(
        Guid buildingId, Guid ownerId, Guid attemptId, string operation, Guid? invitationId,
        string? email, BuildingRole? role, ControlAuditEvent audit)
    {
        ValidateActor(ownerId, audit);
        if (buildingId == Guid.Empty || attemptId == Guid.Empty)
            throw new ArgumentException("Building and attempt IDs are required.");
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using var command = Command(connection, transaction, """
            SELECT control.execute_building_invitation_attempt(
                @building, @actor, @attempt, @operation, @invitation, @email, @role, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("actor", ownerId);
        command.Parameters.AddWithValue("attempt", attemptId);
        command.Parameters.AddWithValue("operation", operation);
        command.Parameters.AddWithValue("invitation", NpgsqlDbType.Uuid, (object?)invitationId ?? DBNull.Value);
        command.Parameters.AddWithValue("email", NpgsqlDbType.Text, (object?)email ?? DBNull.Value);
        command.Parameters.AddWithValue("role", NpgsqlDbType.Text, (object?)role?.ToString().ToLowerInvariant() ?? DBNull.Value);
        AddAudit(command, audit);
        var result = command.ExecuteScalar() as string
            ?? throw new InvalidDataException("Missing invitation attempt result.");
        transaction.Commit();
        return result;
    }

    public int Expire(int limit)
    {
        if (limit is < 1 or > 1000)
            throw new ArgumentOutOfRangeException(nameof(limit));
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT control.expire_building_invitations(@limit)";
        command.Parameters.AddWithValue("limit", limit);
        return (int)command.ExecuteScalar()!;
    }

    public async Task<ProvisioningAttemptStatus> ProcessNextAsync(
        Func<string, CancellationToken, Task<bool>> provision, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(provision);
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync(cancellationToken);
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
        await using var select = Command(connection, transaction, "SELECT request_id, email, eligible FROM control.lock_provisioning_request()");
        await using var reader = await select.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken))
            return ProvisioningAttemptStatus.None;
        var requestId = reader.GetGuid(0);
        var email = reader.GetString(1);
        var eligible = reader.GetBoolean(2);
        await reader.DisposeAsync();
        var success = false;
        var callbackFailedUnexpectedly = false;
        if (eligible)
        {
            try { success = await provision(email, cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
            catch (Exception) { callbackFailedUnexpectedly = true; }
        }
        await using var finish = Command(connection, transaction,
            "SELECT control.finish_provisioning_request(@request, @success, @skipped)");
        finish.Parameters.AddWithValue("request", requestId);
        finish.Parameters.AddWithValue("success", success);
        finish.Parameters.AddWithValue("skipped", !eligible);
        await finish.ExecuteNonQueryAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        if (callbackFailedUnexpectedly)
            throw new BuildingInvitationProvisioningException();
        return !eligible ? ProvisioningAttemptStatus.Skipped :
            success ? ProvisioningAttemptStatus.Completed : ProvisioningAttemptStatus.Failed;
    }

    public static string NormalizeEmail(string email)
    {
        ArgumentNullException.ThrowIfNull(email);
        var normalized = email.Trim().ToLowerInvariant();
        if (normalized.Length > 320 || !new EmailAddressAttribute().IsValid(normalized) || normalized.Contains('\0'))
            throw new ArgumentException("A valid email address is required.", nameof(email));
        return normalized;
    }

    private static void ValidateActor(Guid actor, ControlAuditEvent audit)
    {
        ArgumentNullException.ThrowIfNull(audit);
        if (actor == Guid.Empty || audit.ActorUserId != actor ||
            string.IsNullOrWhiteSpace(audit.ActorSubject) || string.IsNullOrWhiteSpace(audit.CorrelationId))
            throw new ArgumentException("A matching actor and audit context are required.");
    }

    private static void AddAudit(NpgsqlCommand command, ControlAuditEvent audit)
    {
        command.Parameters.AddWithValue("subject", audit.ActorSubject);
        command.Parameters.AddWithValue("correlation", audit.CorrelationId);
    }

    private static IReadOnlyList<BuildingInvitation> ReadList(NpgsqlCommand command, int offset, int limit)
    {
        ValidatePagination(offset, limit);
        command.Parameters.AddWithValue("offset", offset);
        command.Parameters.AddWithValue("limit", limit);
        using var reader = command.ExecuteReader();
        var result = new List<BuildingInvitation>();
        while (reader.Read())
            result.Add(new(reader.GetGuid(0), reader.GetGuid(1), reader.GetString(2), reader.GetString(3),
                reader.GetString(4), new DateTimeOffset(reader.GetDateTime(5))));
        return result;
    }

    private static void ValidatePagination(int offset, int limit)
    {
        if (offset < 0 || limit is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(limit), "Bounded pagination is required.");
    }

    private NpgsqlConnection Open()
    {
        var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        return connection;
    }

    private static NpgsqlCommand Command(NpgsqlConnection connection, NpgsqlTransaction transaction, string sql)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        return command;
    }
}
