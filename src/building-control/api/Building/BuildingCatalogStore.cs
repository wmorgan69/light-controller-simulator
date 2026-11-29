using System.Text.Json;
using Devices.Contracts;
using Devices.Security;
using Npgsql;

public sealed record BuildingCatalogEntry(
    Guid Id,
    string Name,
    double? Latitude,
    double? Longitude,
    int LeaseKey);

public sealed record BuildingCreation(
    BuildingCatalogEntry Building,
    Guid CreatorUserId);

public enum BuildingCreationStatus
{
    Created,
    LimitReached
}

public sealed record BuildingCreationResult(BuildingCreationStatus Status, BuildingCreation? Creation);

public sealed class BuildingCatalogStore(string connectionString, int maximumBuildings)
{
    private const int CreateLockKey = 1936028790;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public IReadOnlyList<BuildingCatalogEntry> ReadAll()
    {
        using var connection = Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT id, name, latitude, longitude, runtime_lease_key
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
                reader.GetInt32(4)));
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
        var designJson = JsonSerializer.Serialize(BuildingDesignSeed.Create(), JsonOptions);
        using (var building = Command(connection, transaction, """
            INSERT INTO control.building
                (id, name, latitude, longitude, created_by_user_id, saved_design_id, active_design_id, edit_revision)
            VALUES
                (@id, @name, @latitude, @longitude, @creator, @design, @design, 1)
            RETURNING runtime_lease_key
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
                new(new(buildingId, name, latitude, longitude, leaseKey), creatorUserId));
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
