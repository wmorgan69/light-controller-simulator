using Npgsql;
using NpgsqlTypes;
using Devices.Security;

public enum BuildingMembershipChangeStatus { Changed, Unchanged, BuildingNotFound, MemberNotFound, LastOwner, NotAuthorized, MfaRequired }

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
        Guid buildingId, Guid userAccountId, BuildingRole role, ControlAuditEvent auditEvent)
    {
        ArgumentNullException.ThrowIfNull(auditEvent);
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
        Guid buildingId, Guid userAccountId, ControlAuditEvent auditEvent) =>
        Change(buildingId, userAccountId, null, auditEvent);

    public BuildingMembershipChangeStatus Leave(
        Guid buildingId, bool mfa, ControlAuditEvent auditEvent)
    {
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

    public IReadOnlyList<BuildingMember> ListMembers(Guid buildingId, int offset, int limit)
    {
        if (buildingId == Guid.Empty)
            throw new ArgumentException("A building ID is required.", nameof(buildingId));
        if (offset < 0 || limit is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(limit), "Bounded pagination is required.");
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT user_account_id, role
            FROM control.building_member
            WHERE building_id = @building
            ORDER BY user_account_id
            LIMIT @limit OFFSET @offset
            """;
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("limit", limit);
        command.Parameters.AddWithValue("offset", offset);
        using var reader = command.ExecuteReader();
        var members = new List<BuildingMember>();
        while (reader.Read())
            members.Add(new(reader.GetGuid(0), ParseRole(reader.GetString(1)).ToString().ToLowerInvariant()));
        return members;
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
        (command.ExecuteScalar() as string) switch
        {
            "changed" => BuildingMembershipChangeStatus.Changed,
            "unchanged" => BuildingMembershipChangeStatus.Unchanged,
            "building_not_found" => BuildingMembershipChangeStatus.BuildingNotFound,
            "member_not_found" => BuildingMembershipChangeStatus.MemberNotFound,
            "last_owner" => BuildingMembershipChangeStatus.LastOwner,
            "not_authorized" => BuildingMembershipChangeStatus.NotAuthorized,
            "mfa_required" => BuildingMembershipChangeStatus.MfaRequired,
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
            SELECT b.id, b.name, b.latitude, b.longitude, m.role, b.details_revision
            FROM control.building_member AS m
            JOIN control.building AS b ON b.id = m.building_id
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
                reader.GetInt64(5).ToString(System.Globalization.CultureInfo.InvariantCulture)));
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
