using Npgsql;
using NpgsqlTypes;
using Devices.Security;

public enum BuildingMembershipChangeStatus
{
    Changed, Unchanged, BuildingNotFound, MemberNotFound, LastOwner, NotAuthorized, MfaRequired,
    AttemptCompleted, AttemptFenced, AttemptConflict, AttemptRateLimited
}
public enum BuildingMembershipReconcileStatus { Completed, Fenced, BuildingNotFound, NotAuthorized, MfaRequired, AttemptConflict, AttemptRateLimited }

public sealed record BuildingMember(Guid UserAccountId, string Role);

public sealed class BuildingMembershipStore(string connectionString)
{
    public BuildingRole? FindRole(Guid buildingId, Guid userAccountId)
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT role FROM control.building_member
            WHERE building_id = @building AND user_account_id = @user
            """;
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("user", userAccountId);
        return command.ExecuteScalar() is string role ? ParseRole(role) : null;
    }

    public BuildingMembershipChangeStatus SetRole(
        Guid buildingId, Guid userAccountId, BuildingRole role, ControlAuditEvent auditEvent) =>
        Change(buildingId, userAccountId, role, auditEvent);

    public BuildingMembershipChangeStatus SetExistingRole(
        Guid buildingId, Guid userAccountId, BuildingRole role, ControlAuditEvent auditEvent, Guid? attemptId = null, bool mfa = true)
    {
        ArgumentNullException.ThrowIfNull(auditEvent);
        if (buildingId == Guid.Empty || userAccountId == Guid.Empty || !Enum.IsDefined(role))
            throw new ArgumentException("A building, account, and valid role are required.");
        if (attemptId is { } attempt)
            return ParseChangeStatus(ExecuteAttempt(buildingId, attempt, "role", userAccountId, role, mfa, auditEvent));
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using (var building = Command(connection, transaction,
            "SELECT id FROM control.building WHERE id = @building FOR UPDATE"))
        {
            building.Parameters.AddWithValue("building", buildingId);
            if (building.ExecuteScalar() is null)
                return BuildingMembershipChangeStatus.BuildingNotFound;
        }

        using (var actor = Command(connection, transaction,
            "SELECT 1 FROM control.building_member WHERE building_id = @building AND user_account_id = @actor AND role = 'owner'"))
        {
            actor.Parameters.AddWithValue("building", buildingId);
            actor.Parameters.AddWithValue("actor", NpgsqlDbType.Uuid, (object?)auditEvent.ActorUserId ?? DBNull.Value);
            if (actor.ExecuteScalar() is null)
                return BuildingMembershipChangeStatus.NotAuthorized;
        }

        using (var member = Command(connection, transaction,
            "SELECT 1 FROM control.building_member WHERE building_id = @building AND user_account_id = @user"))
        {
            member.Parameters.AddWithValue("building", buildingId);
            member.Parameters.AddWithValue("user", userAccountId);
            if (member.ExecuteScalar() is null)
                return BuildingMembershipChangeStatus.MemberNotFound;
        }

        var result = Change(connection, transaction, buildingId, userAccountId, role, auditEvent);
        transaction.Commit();
        return result;
    }

    public BuildingMembershipChangeStatus Remove(
        Guid buildingId, Guid userAccountId, ControlAuditEvent auditEvent, Guid? attemptId = null, bool mfa = true)
    {
        if (buildingId == Guid.Empty || userAccountId == Guid.Empty)
            throw new ArgumentException("Building and account IDs are required.");
        return attemptId is { } attempt
            ? ParseChangeStatus(ExecuteAttempt(buildingId, attempt, "remove", userAccountId, null, mfa, auditEvent))
            : Change(buildingId, userAccountId, null, auditEvent);
    }

    public BuildingMembershipChangeStatus Leave(
        Guid buildingId, bool mfa, ControlAuditEvent auditEvent, Guid? attemptId = null)
    {
        if (attemptId is { } attempt)
            return ParseChangeStatus(ExecuteAttempt(buildingId, attempt, "leave", null, null, mfa, auditEvent));
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using var command = Command(connection, transaction, """
            SELECT control.leave_building_membership(@building, @actor, @mfa, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("mfa", mfa);
        AddAudit(command, auditEvent);
        var result = ReadStatus(command);
        transaction.Commit();
        return result;
    }

    public BuildingMembershipReconcileStatus ReconcileAttempt(
        Guid buildingId, Guid attemptId, bool asOwner, bool mfa, ControlAuditEvent auditEvent) =>
        ExecuteAttempt(buildingId, attemptId, asOwner ? "reconcile_owner" : "reconcile_leave",
            null, null, mfa, auditEvent) switch
        {
            "completed" => BuildingMembershipReconcileStatus.Completed,
            "fenced" => BuildingMembershipReconcileStatus.Fenced,
            "building_not_found" => BuildingMembershipReconcileStatus.BuildingNotFound,
            "not_authorized" => BuildingMembershipReconcileStatus.NotAuthorized,
            "mfa_required" => BuildingMembershipReconcileStatus.MfaRequired,
            "attempt_conflict" => BuildingMembershipReconcileStatus.AttemptConflict,
            "attempt_rate_limited" => BuildingMembershipReconcileStatus.AttemptRateLimited,
            _ => throw new InvalidDataException("Invalid membership reconciliation result.")
        };

    private string ExecuteAttempt(Guid buildingId, Guid attemptId, string operation, Guid? userId,
        BuildingRole? role, bool mfa, ControlAuditEvent auditEvent)
    {
        ArgumentNullException.ThrowIfNull(auditEvent);
        if (buildingId == Guid.Empty || attemptId == Guid.Empty || auditEvent.ActorUserId is not Guid actor || actor == Guid.Empty ||
            string.IsNullOrWhiteSpace(auditEvent.ActorSubject) || string.IsNullOrWhiteSpace(auditEvent.CorrelationId))
            throw new ArgumentException("Building, attempt, and audit actor are required.");
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using var command = Command(connection, transaction, """
            SELECT control.execute_building_membership_attempt(
                @building, @actor, @attempt, @operation, @user, @role, @mfa, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("attempt", attemptId);
        command.Parameters.AddWithValue("operation", operation);
        command.Parameters.AddWithValue("user", NpgsqlDbType.Uuid, (object?)userId ?? DBNull.Value);
        command.Parameters.AddWithValue("role", NpgsqlDbType.Text, (object?)role?.ToString().ToLowerInvariant() ?? DBNull.Value);
        command.Parameters.AddWithValue("mfa", mfa);
        AddAudit(command, auditEvent);
        var result = command.ExecuteScalar() as string ?? throw new InvalidDataException("Missing membership attempt result.");
        transaction.Commit();
        return result;
    }

    internal static BuildingMembershipChangeStatus Bootstrap(
        NpgsqlConnection connection, NpgsqlTransaction transaction, Guid buildingId, ControlAuditEvent auditEvent)
    {
        using var command = Command(connection, transaction, """
            SELECT control.bootstrap_building_membership(@building, @actor, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        AddAudit(command, auditEvent);
        return ReadStatus(command);
    }

    public IReadOnlyList<BuildingMember> ListMembers(Guid buildingId, int offset, int limit) =>
        ListMembersWithTotalCount(buildingId, offset, limit).Items;

    public (IReadOnlyList<BuildingMember> Items, long TotalCount) ListMembersWithTotalCount(
        Guid buildingId, int offset, int limit)
    {
        var page = ReadMembers(buildingId, null, offset, limit);
        return (page.Items, page.TotalCount!.Value);
    }

    public (IReadOnlyList<BuildingMember> Items, long? TotalCount, BuildingRole? Role) ListMembersForOwnerWithTotalCount(
        Guid buildingId, Guid ownerId, int offset, int limit)
    {
        if (ownerId == Guid.Empty)
            throw new ArgumentException("An owner ID is required.", nameof(ownerId));
        return ReadMembers(buildingId, ownerId, offset, limit);
    }

    private (IReadOnlyList<BuildingMember> Items, long? TotalCount, BuildingRole? Role) ReadMembers(
        Guid buildingId, Guid? ownerId, int offset, int limit)
    {
        if (buildingId == Guid.Empty)
            throw new ArgumentException("A building ID is required.", nameof(buildingId));
        if (offset < 0 || limit is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(limit), "Bounded pagination is required.");
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            WITH access AS MATERIALIZED (
                SELECT (SELECT role FROM control.building_member
                    WHERE building_id = @building AND user_account_id = @owner) AS role
            ), filtered AS MATERIALIZED (
                SELECT m.user_account_id, m.role
                FROM control.building_member m CROSS JOIN access
                WHERE m.building_id = @building AND (@owner IS NULL OR access.role = 'owner')
            ), page AS (
                SELECT user_account_id, role FROM filtered
                ORDER BY user_account_id LIMIT @limit OFFSET @offset
            )
            SELECT page.user_account_id, page.role,
                CASE WHEN @owner IS NULL OR access.role = 'owner' THEN totals.total_count END,
                access.role
            FROM (SELECT count(*) AS total_count FROM filtered) totals
            CROSS JOIN access
            LEFT JOIN page ON true
            ORDER BY page.user_account_id
            """;
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("owner", NpgsqlDbType.Uuid, (object?)ownerId ?? DBNull.Value);
        command.Parameters.AddWithValue("limit", limit);
        command.Parameters.AddWithValue("offset", offset);
        using var reader = command.ExecuteReader();
        var members = new List<BuildingMember>();
        long? totalCount = null;
        BuildingRole? role = null;
        while (reader.Read())
        {
            totalCount = reader.IsDBNull(2) ? null : reader.GetInt64(2);
            role = reader.IsDBNull(3) ? null : ParseRole(reader.GetString(3));
            if (!reader.IsDBNull(0))
                members.Add(new(reader.GetGuid(0), ParseRole(reader.GetString(1)).ToString().ToLowerInvariant()));
        }
        return (members, totalCount, role);
    }

    private BuildingMembershipChangeStatus Change(
        Guid buildingId, Guid userAccountId, BuildingRole? role, ControlAuditEvent auditEvent)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var result = Change(connection, transaction, buildingId, userAccountId, role, auditEvent);
        transaction.Commit();
        return result;
    }

    internal static BuildingMembershipChangeStatus Change(
        NpgsqlConnection connection, NpgsqlTransaction transaction, Guid buildingId,
        Guid userAccountId, BuildingRole? role, ControlAuditEvent auditEvent)
    {
        if (buildingId == Guid.Empty || userAccountId == Guid.Empty)
            throw new ArgumentException("Building and account IDs are required.");
        if (role is not null && !Enum.IsDefined(role.Value))
            throw new ArgumentOutOfRangeException(nameof(role));
        ArgumentNullException.ThrowIfNull(auditEvent);
        using var command = Command(connection, transaction, """
            SELECT control.change_building_membership(
                @building, @user, @role, @actor, @subject, @correlation)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("user", userAccountId);
        command.Parameters.AddWithValue("role", NpgsqlDbType.Text, (object?)role?.ToString().ToLowerInvariant() ?? DBNull.Value);
        AddAudit(command, auditEvent);
        return ReadStatus(command);
    }

    private static void AddAudit(NpgsqlCommand command, ControlAuditEvent auditEvent)
    {
        ArgumentNullException.ThrowIfNull(auditEvent);
        command.Parameters.AddWithValue("actor", NpgsqlDbType.Uuid, (object?)auditEvent.ActorUserId ?? DBNull.Value);
        command.Parameters.AddWithValue("subject", auditEvent.ActorSubject);
        command.Parameters.AddWithValue("correlation", auditEvent.CorrelationId);
    }

    private static BuildingMembershipChangeStatus ReadStatus(NpgsqlCommand command) =>
        ParseChangeStatus(command.ExecuteScalar() as string);

    private static BuildingMembershipChangeStatus ParseChangeStatus(string? result) =>
        result switch
        {
            "changed" => BuildingMembershipChangeStatus.Changed,
            "unchanged" => BuildingMembershipChangeStatus.Unchanged,
            "building_not_found" => BuildingMembershipChangeStatus.BuildingNotFound,
            "member_not_found" => BuildingMembershipChangeStatus.MemberNotFound,
            "last_owner" => BuildingMembershipChangeStatus.LastOwner,
            "not_authorized" => BuildingMembershipChangeStatus.NotAuthorized,
            "mfa_required" => BuildingMembershipChangeStatus.MfaRequired,
            "attempt_completed" => BuildingMembershipChangeStatus.AttemptCompleted,
            "attempt_fenced" => BuildingMembershipChangeStatus.AttemptFenced,
            "attempt_conflict" => BuildingMembershipChangeStatus.AttemptConflict,
            "attempt_rate_limited" => BuildingMembershipChangeStatus.AttemptRateLimited,
            _ => throw new InvalidDataException("The membership operation returned an invalid status.")
        };

    private static BuildingRole ParseRole(string role) => role switch
    {
        "viewer" => BuildingRole.Viewer,
        "operator" => BuildingRole.Operator,
        "editor" => BuildingRole.Editor,
        "owner" => BuildingRole.Owner,
        _ => throw new InvalidDataException("The database contains an invalid building member role.")
    };

    public IReadOnlyList<AuthorizedBuilding> ListForUser(Guid userAccountId)
    {
        if (userAccountId == Guid.Empty)
            throw new ArgumentException("A user account ID is required.", nameof(userAccountId));

        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT b.id, b.name, b.latitude, b.longitude, m.role, b.details_revision,
                jsonb_array_length(d.design -> 'floors')
            FROM control.building_member AS m
            JOIN control.building AS b ON b.id = m.building_id
            JOIN control.building_design AS d ON d.id = b.active_design_id AND d.building_id = b.id
            WHERE m.user_account_id = @user
            ORDER BY lower(b.name), b.id
            """;
        command.Parameters.AddWithValue("user", userAccountId);
        using var reader = command.ExecuteReader();
        var buildings = new List<AuthorizedBuilding>();
        while (reader.Read())
        {
            var role = ParseRole(reader.GetString(4));
            buildings.Add(new(
                reader.GetGuid(0),
                reader.GetString(1),
                reader.IsDBNull(2) ? null : reader.GetDouble(2),
                reader.IsDBNull(3) ? null : reader.GetDouble(3),
                role.ToString().ToLowerInvariant(),
                reader.GetInt64(5).ToString(System.Globalization.CultureInfo.InvariantCulture),
                reader.GetInt32(6)));
        }

        return buildings;
    }

    public BuildingCreatedResponse? FindDetailsForUser(Guid buildingId, Guid userAccountId)
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT b.id, b.name, b.latitude, b.longitude, b.details_revision
            FROM control.building_member AS m
            JOIN control.building AS b ON b.id = m.building_id
            WHERE m.user_account_id = @user AND b.id = @building
            """;
        command.Parameters.AddWithValue("user", userAccountId);
        command.Parameters.AddWithValue("building", buildingId);
        using var reader = command.ExecuteReader();
        return reader.Read()
            ? new(reader.GetGuid(0), reader.GetString(1),
                reader.IsDBNull(2) ? null : reader.GetDouble(2),
                reader.IsDBNull(3) ? null : reader.GetDouble(3),
                reader.GetInt64(4).ToString(System.Globalization.CultureInfo.InvariantCulture))
            : null;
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
