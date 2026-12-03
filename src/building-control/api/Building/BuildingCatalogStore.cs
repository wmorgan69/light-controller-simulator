using System.Text.Json;
using Devices.Contracts;
using Devices.Security;
using Npgsql;

public sealed record BuildingCatalogEntry(
    Guid Id,
    string Name,
    double? Latitude,
    double? Longitude,
    int LeaseKey,
    long DetailsRevision);

public sealed record BuildingCreation(
    BuildingCatalogEntry Building,
    Guid CreatorUserId);

public enum BuildingCreationStatus
{
    Created,
    LimitReached
}

public sealed record BuildingCreationResult(BuildingCreationStatus Status, BuildingCreation? Creation);

public enum BuildingDetailsUpdateStatus { Updated, NotFound, Forbidden, Conflict }
public sealed record BuildingDetailsUpdateResult(BuildingDetailsUpdateStatus Status, BuildingCatalogEntry? Building);
public sealed class BuildingDetailsCommitUncertainException(Exception innerException)
    : Exception("The building details commit outcome is uncertain.", innerException);

public sealed class BuildingCatalogStore(string connectionString, int maximumBuildings)
{
    private const int CreateLockKey = 1936028790;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public IReadOnlyList<BuildingCatalogEntry> ReadAll()
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT id, name, latitude, longitude, runtime_lease_key, details_revision
            FROM control.building
            ORDER BY lower(name), id
            """;
        using var reader = command.ExecuteReader();
        var buildings = new List<BuildingCatalogEntry>();
        while (reader.Read())
            buildings.Add(new(
                reader.GetGuid(0),
                reader.GetString(1),
                reader.IsDBNull(2) ? null : reader.GetDouble(2),
                reader.IsDBNull(3) ? null : reader.GetDouble(3),
                reader.GetInt32(4),
                reader.GetInt64(5)));
        return buildings;
    }

    public BuildingCreationResult Create(
        string name,
        double? latitude,
        double? longitude,
        Guid creatorUserId,
        ControlAuditEvent auditEvent) =>
        BuildingRuntimeRegistration.ExecuteCatalogCreate(
            markCommitStarted => CreateCore(name, latitude, longitude, creatorUserId, auditEvent, markCommitStarted));

    public BuildingDetailsUpdateResult UpdateDetails(
        Guid buildingId, Guid actorId, string name, double? latitude, double? longitude, long expectedRevision, ControlAuditEvent auditEvent)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        long currentRevision;
        using (var building = Command(connection, transaction,
            "SELECT details_revision FROM control.building WHERE id = @building FOR UPDATE"))
        {
            building.Parameters.AddWithValue("building", buildingId);
            var value = building.ExecuteScalar();
            if (value is null)
                return new(BuildingDetailsUpdateStatus.NotFound, null);
            currentRevision = (long)value;
        }

        var access = CheckDetailsAccess(connection, transaction, buildingId, actorId);
        if (access != BuildingDetailsUpdateStatus.Updated) return new(access, null);
        if (currentRevision != expectedRevision)
            return new(BuildingDetailsUpdateStatus.Conflict, null);

        BuildingCatalogEntry updated;
        using (var command = Command(connection, transaction, """
            UPDATE control.building SET name = @name, latitude = @latitude, longitude = @longitude,
                details_revision = details_revision + 1
            WHERE id = @building
            RETURNING runtime_lease_key, details_revision
            """))
        {
            command.Parameters.AddWithValue("building", buildingId);
            command.Parameters.AddWithValue("name", name);
            command.Parameters.AddWithValue("latitude", (object?)latitude ?? DBNull.Value);
            command.Parameters.AddWithValue("longitude", (object?)longitude ?? DBNull.Value);
            using var reader = command.ExecuteReader();
            if (!reader.Read()) throw new InvalidOperationException("The locked building disappeared.");
            updated = new(buildingId, name, latitude, longitude, reader.GetInt32(0), reader.GetInt64(1));
        }
        InsertAuditEvent(connection, transaction, auditEvent with
        {
            ActorUserId = actorId,
            TargetId = buildingId.ToString("D")
        });
        try { transaction.Commit(); }
        catch (Exception exception) { throw new BuildingDetailsCommitUncertainException(exception); }
        return new(BuildingDetailsUpdateStatus.Updated, updated);
    }

    public BuildingDetailsUpdateResult ReconcileDetails(
        Guid buildingId, Guid actorId, long expectedRevision, ControlAuditEvent auditEvent)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        BuildingCatalogEntry current;
        using (var building = Command(connection, transaction, """
            SELECT id, name, latitude, longitude, runtime_lease_key, details_revision
            FROM control.building WHERE id = @building FOR UPDATE
            """))
        {
            building.Parameters.AddWithValue("building", buildingId);
            using var reader = building.ExecuteReader();
            if (!reader.Read()) return new(BuildingDetailsUpdateStatus.NotFound, null);
            current = new(reader.GetGuid(0), reader.GetString(1),
                reader.IsDBNull(2) ? null : reader.GetDouble(2),
                reader.IsDBNull(3) ? null : reader.GetDouble(3),
                reader.GetInt32(4), reader.GetInt64(5));
        }

        var access = CheckDetailsAccess(connection, transaction, buildingId, actorId);
        if (access != BuildingDetailsUpdateStatus.Updated) return new(access, null);
        if (current.DetailsRevision < expectedRevision)
            return new(BuildingDetailsUpdateStatus.Conflict, null);
        if (current.DetailsRevision == expectedRevision)
        {
            using var fence = Command(connection, transaction, """
                UPDATE control.building SET details_revision = details_revision + 1
                WHERE id = @building RETURNING details_revision
                """);
            fence.Parameters.AddWithValue("building", buildingId);
            current = current with { DetailsRevision = (long)fence.ExecuteScalar()! };
            InsertAuditEvent(connection, transaction, auditEvent with
            {
                ActorUserId = actorId,
                TargetId = buildingId.ToString("D")
            });
        }
        try { transaction.Commit(); }
        catch (Exception exception) { throw new BuildingDetailsCommitUncertainException(exception); }
        return new(BuildingDetailsUpdateStatus.Updated, current);
    }

    private static BuildingDetailsUpdateStatus CheckDetailsAccess(
        NpgsqlConnection connection, NpgsqlTransaction transaction, Guid buildingId, Guid actorId)
    {
        using var actor = Command(connection, transaction, """
            SELECT role FROM control.building_member
            WHERE building_id = @building AND user_account_id = @actor
            """);
        actor.Parameters.AddWithValue("building", buildingId);
        actor.Parameters.AddWithValue("actor", actorId);
        var role = actor.ExecuteScalar() as string;
        if (role is null) return BuildingDetailsUpdateStatus.NotFound;
        return role is "editor" or "owner" ? BuildingDetailsUpdateStatus.Updated : BuildingDetailsUpdateStatus.Forbidden;
    }

    private BuildingCreationResult CreateCore(
        string name,
        double? latitude,
        double? longitude,
        Guid creatorUserId,
        ControlAuditEvent auditEvent,
        Action markCommitStarted)
    {
        if (creatorUserId == Guid.Empty)
            throw new ArgumentException("A creator account ID is required.", nameof(creatorUserId));
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using (var catalogLock = Command(connection, transaction, """
            SELECT pg_advisory_xact_lock(
                (SELECT oid::integer FROM pg_database WHERE datname = current_database()), @key)
            """))
        {
            catalogLock.Parameters.AddWithValue("key", CreateLockKey);
            catalogLock.ExecuteNonQuery();
        }

        using (var count = Command(connection, transaction, "SELECT count(*) FROM control.building"))
        {
            if (Convert.ToInt32(count.ExecuteScalar()) >= maximumBuildings)
                return new(BuildingCreationStatus.LimitReached, null);
        }

        var buildingId = Guid.CreateVersion7();
        var designId = Guid.CreateVersion7();
        var designJson = JsonSerializer.Serialize(new BuildingDesign(1, 20, 20,
            [new FloorDesign($"floor-{Guid.NewGuid():D}", 1, $"controller-{Guid.NewGuid():D}",
                0, 0, [], [], [])]), JsonOptions);
        using (var building = Command(connection, transaction, """
            INSERT INTO control.building
                (id, name, latitude, longitude, created_by_user_id, saved_design_id, active_design_id, edit_revision)
            VALUES
                (@id, @name, @latitude, @longitude, @creator, @design, @design, 1)
            RETURNING runtime_lease_key, details_revision
            """))
        {
            building.Parameters.AddWithValue("id", buildingId);
            building.Parameters.AddWithValue("name", name);
            building.Parameters.AddWithValue("latitude", (object?)latitude ?? DBNull.Value);
            building.Parameters.AddWithValue("longitude", (object?)longitude ?? DBNull.Value);
            building.Parameters.AddWithValue("creator", creatorUserId);
            building.Parameters.AddWithValue("design", designId);
            using var reader = building.ExecuteReader();
            if (!reader.Read())
                throw new InvalidOperationException("The new building runtime lease key was not created.");
            var leaseKey = reader.GetInt32(0);
            var detailsRevision = reader.GetInt64(1);
            reader.Close();
            using (var design = Command(connection, transaction, """
                INSERT INTO control.building_design (id, building_id, design, revision)
                VALUES (@id, @building, @design::jsonb, 1)
                """))
            {
                design.Parameters.AddWithValue("id", designId);
                design.Parameters.AddWithValue("building", buildingId);
                design.Parameters.AddWithValue("design", designJson);
                design.ExecuteNonQuery();
            }

            if (BuildingMembershipStore.Bootstrap(connection, transaction, buildingId,
                    auditEvent with { ActorUserId = creatorUserId }) != BuildingMembershipChangeStatus.Changed)
                throw new InvalidOperationException("The creator's owner membership was not created.");

            InsertAuditEvent(connection, transaction, auditEvent with { TargetId = buildingId.ToString("D") });
            markCommitStarted();
            transaction.Commit();
            return new(BuildingCreationStatus.Created,
                new(new(buildingId, name, latitude, longitude, leaseKey, detailsRevision), creatorUserId));
        }
    }

    private NpgsqlConnection Open()
    {
        var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        return connection;
    }

    private static NpgsqlCommand Command(
        NpgsqlConnection connection, NpgsqlTransaction transaction, string sql)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        return command;
    }

    internal static void InsertAuditEvent(
        NpgsqlConnection connection, NpgsqlTransaction transaction, ControlAuditEvent auditEvent)
    {
        using var command = Command(connection, transaction, """
            INSERT INTO control.audit_event
                (occurred_at, actor_user_id, actor_subject, action, target_type, target_id,
                 outcome, correlation_id)
            VALUES
                (@occurred_at, @actor_user_id, @actor_subject, @action, @target_type, @target_id,
                 @outcome, @correlation_id)
            """);
        command.Parameters.AddWithValue("occurred_at", auditEvent.OccurredAt);
        command.Parameters.AddWithValue("actor_user_id", (object?)auditEvent.ActorUserId ?? DBNull.Value);
        command.Parameters.AddWithValue("actor_subject", auditEvent.ActorSubject);
        command.Parameters.AddWithValue("action", auditEvent.Action);
        command.Parameters.AddWithValue("target_type", auditEvent.TargetType);
        command.Parameters.AddWithValue("target_id", (object?)auditEvent.TargetId ?? DBNull.Value);
        command.Parameters.AddWithValue("outcome", auditEvent.Outcome);
        command.Parameters.AddWithValue("correlation_id", auditEvent.CorrelationId);
        command.ExecuteNonQuery();
    }
}
