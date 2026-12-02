using System.Text.Json;
using Npgsql;

public enum BuildingDesignStoreStatus { Success, RevisionConflict, InvalidDesign }
public enum BuildingDesignCleanupStatus { Pending, Completed, Cancelled, Failed }
public sealed record BuildingDesignCleanup(string ControllerId, long ActiveRevision, BuildingDesignCleanupStatus Status);
public sealed record BuildingDesignSnapshot(BuildingDesign Saved, BuildingDesign Active, long EditRevision);
public sealed record BuildingDesignWriteResult(BuildingDesignStoreStatus Status, BuildingDesignSnapshot Snapshot, IReadOnlyList<BuildingDesignValidationError> Errors);

public sealed class BuildingDesignStore
{
    private const int SchemaVersion = 3;
    private const string InitializationResourceName = "Devices.BuildingControl.Web.database.control.001_initial.sql";
    private readonly string connectionString;
    private readonly Guid buildingId;
    public Guid BuildingId => buildingId;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public BuildingDesignStore(string connectionString) : this(connectionString, ReadDefaultBuildingId(connectionString))
    {
    }

    public BuildingDesignStore(string connectionString, Guid buildingId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        if (buildingId == Guid.Empty)
            throw new ArgumentException("A building ID is required.", nameof(buildingId));
        this.connectionString = connectionString;
        this.buildingId = buildingId;
        ValidateSchema();
    }

    public static void InitializeDatabase(string initializationConnectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(initializationConnectionString);
        using var connection = OpenMigration(initializationConnectionString);
        using var transaction = connection.BeginTransaction();
        using (var advisoryLock = Command(connection, transaction, "SELECT pg_advisory_xact_lock(1936028788, 1)"))
            advisoryLock.ExecuteNonQuery();

        if (!ScalarBool(connection, transaction,
                "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'control')"))
            throw new InvalidOperationException("The PostgreSQL control schema must be provisioned before Building Control starts.");

        var versionTableExists = ScalarBool(connection, transaction,
            "SELECT to_regclass('control.schema_version') IS NOT NULL");
        if (!versionTableExists)
        {
            var objectCount = ScalarLong(connection, transaction, """
                SELECT count(*) FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'control' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                """);
            if (objectCount != 0)
                throw new InvalidOperationException("Cannot initialize an unversioned non-empty control schema.");

            using var initialization = Command(connection, transaction, ReadInitializationScript());
            initialization.ExecuteNonQuery();
        }

        var version = ReadSchemaVersion(connection, transaction);
        if (version != SchemaVersion)
            throw new InvalidOperationException(
                $"Unsupported control schema version {version}; automatic upgrades are not supported. Preserve existing data and provision a fresh current schema.");
        EnsureSchemaObjects(connection, transaction);
        EnsureBuildingsHaveOwners(connection, transaction);

        transaction.Commit();
    }

    public BuildingDesignSnapshot Read()
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var snapshot = ReadSnapshot(connection, transaction, buildingId);
        transaction.Commit();
        return snapshot;
    }

    public BuildingDesignWriteResult ActivateSaved(
        long expectedSavedRevision, ControlAuditEvent? auditEvent = null)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var snapshot = ReadSnapshot(connection, transaction, buildingId, lockForUpdate: true);
        var status = expectedSavedRevision == snapshot.Saved.Revision
            ? BuildingDesignStoreStatus.Success : BuildingDesignStoreStatus.RevisionConflict;
        if (status != BuildingDesignStoreStatus.Success) return Result(status, snapshot);

        var savedControllers = snapshot.Saved.Floors.Select(f => f.ControllerId).ToHashSet(StringComparer.Ordinal);
        using (var refence = Command(connection, transaction, """
            UPDATE control.controller_mqtt_retained_cleanup SET active_design_revision = @revision
            WHERE building_id = @building
              AND status IN (@pending, @failed)
            """))
        {
            refence.Parameters.AddWithValue("building", buildingId);
            refence.Parameters.AddWithValue("revision", snapshot.Saved.Revision);
            refence.Parameters.AddWithValue("pending", (short)BuildingDesignCleanupStatus.Pending);
            refence.Parameters.AddWithValue("failed", (short)BuildingDesignCleanupStatus.Failed);
            refence.ExecuteNonQuery();
        }

        foreach (var controller in snapshot.Active.Floors.Select(f => f.ControllerId).Where(id => !savedControllers.Contains(id)))
        {
            using var enqueue = Command(connection, transaction, """
                INSERT INTO control.controller_mqtt_retained_cleanup (building_id, controller_id, active_design_revision, status)
                VALUES (@building, @id, @revision, @pending)
                ON CONFLICT (building_id, controller_id) DO UPDATE
                SET active_design_revision = EXCLUDED.active_design_revision, status = EXCLUDED.status
                """);
            enqueue.Parameters.AddWithValue("building", buildingId);
            enqueue.Parameters.AddWithValue("id", controller);
            enqueue.Parameters.AddWithValue("revision", snapshot.Saved.Revision);
            enqueue.Parameters.AddWithValue("pending", (short)BuildingDesignCleanupStatus.Pending);
            enqueue.ExecuteNonQuery();
        }

        using (var update = Command(connection, transaction,
            "UPDATE control.building SET active_design_id = saved_design_id WHERE id = @building"))
        {
            update.Parameters.AddWithValue("building", buildingId);
            update.ExecuteNonQuery();
        }
        if (auditEvent is not null)
            InsertAuditEvent(connection, transaction, auditEvent);
        var updated = ReadSnapshot(connection, transaction, buildingId);
        transaction.Commit();
        return Result(status, updated);
    }

    public IReadOnlyList<BuildingDesignCleanup> ReadCleanup()
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        using var command = Command(connection, transaction, """
            SELECT controller_id, active_design_revision, status
            FROM control.controller_mqtt_retained_cleanup
            WHERE building_id = @building
            ORDER BY controller_id
            """);
        command.Parameters.AddWithValue("building", buildingId);
        using var reader = command.ExecuteReader();
        var items = new List<BuildingDesignCleanup>();
        while (reader.Read())
            items.Add(new(reader.GetString(0), reader.GetInt64(1), (BuildingDesignCleanupStatus)reader.GetInt16(2)));
        reader.Close();
        transaction.Commit();
        return items;
    }

    public BuildingDesignStoreStatus CompleteCleanup(string controllerId, long activeRevision) =>
        FinishCleanup(controllerId, activeRevision, BuildingDesignCleanupStatus.Completed);

    public BuildingDesignStoreStatus CancelCleanup(string controllerId, long activeRevision) =>
        FinishCleanup(controllerId, activeRevision, BuildingDesignCleanupStatus.Cancelled);

    public BuildingDesignStoreStatus MarkCleanupFailed(string controllerId, long activeRevision) =>
        FinishCleanup(controllerId, activeRevision, BuildingDesignCleanupStatus.Failed);

    private BuildingDesignStoreStatus FinishCleanup(string controllerId, long activeRevision, BuildingDesignCleanupStatus target)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var snapshot = ReadSnapshot(connection, transaction, buildingId, lockForUpdate: true);
        if (snapshot.Active.Revision != activeRevision || snapshot.Active.Floors.Any(f => f.ControllerId == controllerId))
            return BuildingDesignStoreStatus.RevisionConflict;

        using var command = Command(connection, transaction, """
            UPDATE control.controller_mqtt_retained_cleanup SET status = @target
            WHERE building_id = @building
              AND controller_id = @id AND active_design_revision = @revision AND status IN (@pending, @failed)
            """);
        command.Parameters.AddWithValue("building", buildingId);
        command.Parameters.AddWithValue("target", (short)target);
        command.Parameters.AddWithValue("id", controllerId);
        command.Parameters.AddWithValue("revision", activeRevision);
        command.Parameters.AddWithValue("pending", (short)BuildingDesignCleanupStatus.Pending);
        command.Parameters.AddWithValue("failed", (short)BuildingDesignCleanupStatus.Failed);
        if (command.ExecuteNonQuery() != 1)
        {
            using var existing = Command(connection, transaction, """
                SELECT count(*) FROM control.controller_mqtt_retained_cleanup
                WHERE building_id = @building
                  AND controller_id = @id AND active_design_revision = @revision AND status = @target
                """);
            existing.Parameters.AddWithValue("building", buildingId);
            existing.Parameters.AddWithValue("id", controllerId);
            existing.Parameters.AddWithValue("revision", activeRevision);
            existing.Parameters.AddWithValue("target", (short)target);
            if ((long)existing.ExecuteScalar()! != 1) return BuildingDesignStoreStatus.RevisionConflict;
        }

        transaction.Commit();
        return BuildingDesignStoreStatus.Success;
    }

    public BuildingDesignWriteResult Save(
        long expectedRevision, BuildingDesign? design, ControlAuditEvent? auditEvent = null)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var snapshot = ReadSnapshot(connection, transaction, buildingId, lockForUpdate: true);
        var status = expectedRevision == snapshot.EditRevision
            ? BuildingDesignStoreStatus.Success : BuildingDesignStoreStatus.RevisionConflict;
        if (status != BuildingDesignStoreStatus.Success) return Result(status, snapshot);
        var errors = BuildingDesignValidator.ValidateForSave(design);
        if (errors.Count != 0) return new(BuildingDesignStoreStatus.InvalidDesign, snapshot, errors);

        var oldIds = DesignIds(snapshot.Saved);
        var newIds = DesignIds(design!);
        var idErrors = new List<BuildingDesignValidationError>();
        foreach (var (id, kind) in newIds)
        {
            if (oldIds.TryGetValue(id, out var oldKind) && oldKind != kind)
                idErrors.Add(new("ids", $"ID '{id}' cannot change entity type."));
            using var lookup = Command(connection, transaction,
                "SELECT EXISTS (SELECT 1 FROM control.retired_design_entity_id WHERE building_id = @building AND external_id = @id)");
            lookup.Parameters.AddWithValue("building", buildingId);
            lookup.Parameters.AddWithValue("id", id);
            if ((bool)lookup.ExecuteScalar()!)
                idErrors.Add(new("ids", $"ID '{id}' is retired and cannot be reused."));
        }
        if (idErrors.Count != 0) return new(BuildingDesignStoreStatus.InvalidDesign, snapshot, idErrors);

        foreach (var id in oldIds.Keys.Except(newIds.Keys, StringComparer.Ordinal))
        {
            using var retire = Command(connection, transaction, """
                INSERT INTO control.retired_design_entity_id (building_id, external_id, entity_type)
                VALUES (@building, @id, @type)
                ON CONFLICT (building_id, external_id) DO NOTHING
                """);
            retire.Parameters.AddWithValue("building", buildingId);
            retire.Parameters.AddWithValue("id", id);
            retire.Parameters.AddWithValue("type", oldIds[id]);
            retire.ExecuteNonQuery();
        }

        var revision = checked(snapshot.EditRevision + 1);
        var json = JsonSerializer.Serialize(design! with { Revision = revision }, JsonOptions);
        var designId = Guid.CreateVersion7();
        using (var insert = Command(connection, transaction, """
            INSERT INTO control.building_design (id, building_id, design, revision)
            VALUES (@id, @building, @design::jsonb, @revision)
            """))
        {
            insert.Parameters.AddWithValue("id", designId);
            insert.Parameters.AddWithValue("building", buildingId);
            insert.Parameters.AddWithValue("design", json);
            insert.Parameters.AddWithValue("revision", revision);
            insert.ExecuteNonQuery();
        }
        using (var update = Command(connection, transaction, """
            UPDATE control.building SET saved_design_id = @id, edit_revision = @revision
            WHERE id = @building
            """))
        {
            update.Parameters.AddWithValue("building", buildingId);
            update.Parameters.AddWithValue("id", designId);
            update.Parameters.AddWithValue("revision", revision);
            update.ExecuteNonQuery();
        }
        if (auditEvent is not null)
            InsertAuditEvent(connection, transaction, auditEvent);
        var updated = ReadSnapshot(connection, transaction, buildingId);
        transaction.Commit();
        return Result(status, updated);
    }

    public BuildingDesignWriteResult FenceSave(long expectedRevision, ControlAuditEvent? auditEvent = null)
    {
        using var connection = Open();
        using var transaction = connection.BeginTransaction();
        var snapshot = ReadSnapshot(connection, transaction, buildingId, lockForUpdate: true);
        if (expectedRevision < 1 || expectedRevision > snapshot.EditRevision)
            return Result(BuildingDesignStoreStatus.RevisionConflict, snapshot);

        if (expectedRevision == snapshot.EditRevision)
        {
            using var update = Command(connection, transaction, """
                UPDATE control.building SET edit_revision = @revision WHERE id = @building
                """);
            update.Parameters.AddWithValue("revision", checked(snapshot.EditRevision + 1));
            update.Parameters.AddWithValue("building", buildingId);
            update.ExecuteNonQuery();
            snapshot = snapshot with { EditRevision = snapshot.EditRevision + 1 };
        }
        if (auditEvent is not null)
            InsertAuditEvent(connection, transaction, auditEvent);
        transaction.Commit();
        return Result(BuildingDesignStoreStatus.Success, snapshot);
    }

    private void ValidateSchema()
    {
        using var connection = Open();
        ValidateDatabase(connection, buildingId);
    }

    public static void ValidateDatabase(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        using var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        ValidateDatabase(connection, null);
    }

    private static void ValidateDatabase(NpgsqlConnection connection, Guid? buildingId)
    {
        using var transaction = connection.BeginTransaction();

        if (!ScalarBool(connection, transaction,
                "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'control')"))
            throw new InvalidOperationException("The PostgreSQL control schema must be provisioned before Building Control starts.");

        var versionTableExists = ScalarBool(connection, transaction,
            "SELECT to_regclass('control.schema_version') IS NOT NULL");
        if (!versionTableExists)
        {
            var objectCount = ScalarLong(connection, transaction, """
                SELECT count(*) FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'control' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                """);
            if (objectCount != 0)
                throw new InvalidOperationException("Cannot initialize an unversioned non-empty control schema.");
            throw new InvalidOperationException("The PostgreSQL control schema must be initialized before Building Control starts.");
        }

        var version = ReadSchemaVersion(connection, transaction);
        if (version != SchemaVersion)
            throw new InvalidOperationException(
                $"Unsupported control schema version {version}; automatic upgrades are not supported. Preserve existing data and provision a fresh current schema.");
        EnsureSchemaObjects(connection, transaction);

        if (ScalarBool(connection, transaction, """
            SELECT has_table_privilege(current_user, 'control.building_member',
                'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(current_user, 'control.building_member', 'INSERT,UPDATE,REFERENCES')
                OR has_table_privilege(current_user, 'control.building_invitation', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(current_user, 'control.building_invitation', 'INSERT,UPDATE,REFERENCES')
                OR has_table_privilege(current_user, 'control.account_provisioning_request', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(current_user, 'control.account_provisioning_request', 'INSERT,UPDATE,REFERENCES')
                OR has_table_privilege(current_user, 'control.audit_event', 'UPDATE,DELETE,TRUNCATE')
                OR has_any_column_privilege(current_user, 'control.audit_event', 'UPDATE')
                OR has_function_privilege(current_user,
                    'control.apply_building_membership(uuid,uuid,text,uuid,text,text)', 'EXECUTE')
            """))
            throw new InvalidOperationException("The Building Control runtime role has unsafe membership or audit privileges.");

        EnsureBuildingsHaveOwners(connection, transaction);

        if (buildingId is not null)
            using (var building = Command(connection, transaction,
                "SELECT EXISTS (SELECT 1 FROM control.building WHERE id = @building)"))
            {
                building.Parameters.AddWithValue("building", buildingId.Value);
                if (!(bool)building.ExecuteScalar()!)
                    throw new InvalidOperationException($"Building '{buildingId}' does not exist.");
            }

        transaction.Commit();
    }

    private static void EnsureBuildingsHaveOwners(NpgsqlConnection connection, NpgsqlTransaction transaction)
    {
        if (ScalarBool(connection, transaction, """
            SELECT EXISTS (
                SELECT 1 FROM control.building b
                WHERE NOT EXISTS (
                    SELECT 1 FROM control.building_member m
                    WHERE m.building_id = b.id AND m.role = 'owner'
                )
            )
            """))
            throw new InvalidOperationException("The control schema contains a building without an owner.");
    }

    private static int ReadSchemaVersion(NpgsqlConnection connection, NpgsqlTransaction transaction)
    {
        using var command = Command(connection, transaction,
            "SELECT version FROM control.schema_version WHERE singleton_key = 1");
        var value = command.ExecuteScalar();
        if (value is null or DBNull)
            throw new InvalidOperationException("The control schema has no supported schema version marker.");
        return (int)value;
    }

    private static void EnsureSchemaObjects(NpgsqlConnection connection, NpgsqlTransaction transaction)
    {
        EnsureTableExists(connection, transaction, "building");
        if (!ScalarBool(connection, transaction, """
            SELECT NOT EXISTS (
                SELECT 1 FROM pg_attribute
                WHERE attrelid = 'control.building'::regclass
                  AND attname = 'singleton_key' AND attnum > 0 AND NOT attisdropped
            ) AND (
                SELECT count(*) = 4 FROM pg_attribute
                WHERE attrelid = 'control.building'::regclass AND attnum > 0 AND NOT attisdropped
                  AND attname IN ('latitude', 'longitude', 'created_by_user_id', 'runtime_lease_key')
            )
            """))
            throw new InvalidOperationException(
                "The control schema has an incompatible building shape; preserve the data and plan a separate migration.");

        if (!ScalarBool(connection, transaction, """
            SELECT EXISTS (
                SELECT 1 FROM pg_attribute a
                JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = 'control.building'::regclass
                  AND a.attname = 'details_revision' AND a.attnum > 0 AND NOT a.attisdropped
                  AND a.atttypid = 'bigint'::regtype AND a.attnotnull
                  AND pg_get_expr(d.adbin, d.adrelid) IN ('1', '1::bigint')
            ) AND EXISTS (
                SELECT 1 FROM pg_constraint c
                WHERE c.conrelid = 'control.building'::regclass
                  AND c.conname = 'building_details_revision_positive'
                  AND c.contype = 'c' AND c.convalidated
                  AND pg_get_constraintdef(c.oid) = 'CHECK ((details_revision > 0))'
            )
            """))
            throw new InvalidOperationException("The control schema has an incompatible details revision.");

        foreach (var table in new[]
                 {
                     "schema_version", "building_design", "retired_design_entity_id",
                     "controller_mqtt_retained_cleanup", "audit_event", "building_member",
                     "building_invitation", "account_provisioning_request", "building_invitation_attempt",
                     "building_membership_attempt"
                 })
            EnsureTableExists(connection, transaction, table);

        if (!ScalarBool(connection, transaction, """
            SELECT count(*) = 4
            FROM (VALUES
                ('control.building'::regclass, 'building_requires_owner', 5,
                    to_regprocedure('control.check_building_owner()'), true),
                ('control.building_member'::regclass, 'building_member_requires_owner', 29,
                    to_regprocedure('control.check_building_owner()'), true),
                ('control.building_member'::regclass, 'building_member_lock', 31,
                    to_regprocedure('control.lock_membership_buildings()'), false),
                ('control.building_member'::regclass, 'building_member_updated_at', 19,
                    to_regprocedure('control.set_updated_at()'), false)
            ) AS required(relation_id, trigger_name, trigger_type, function_id, deferred)
            JOIN pg_trigger t ON t.tgrelid = required.relation_id AND t.tgname = required.trigger_name
            LEFT JOIN pg_constraint c ON c.oid = t.tgconstraint
            WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
              AND t.tgtype = required.trigger_type AND t.tgfoid = required.function_id
              AND t.tgqual IS NULL AND t.tgnargs = 0
              AND t.tgdeferrable = required.deferred AND t.tginitdeferred = required.deferred
              AND ((required.deferred AND c.contype = 't' AND c.conrelid = t.tgrelid
                    AND c.condeferrable AND c.condeferred AND c.convalidated)
                   OR (NOT required.deferred AND t.tgconstraint = 0))
            """) || !HasMembershipConstraints(connection, transaction))
            throw new InvalidOperationException("The control schema is missing required membership owner constraints.");

        var script = ReadInitializationScript();
        if (!HasInvitationConstraints(connection, transaction))
            throw new InvalidOperationException("The control schema has incompatible invitation or outbox constraints.");
        if (!HasInvitationAttemptConstraints(connection, transaction))
            throw new InvalidOperationException("The control schema has incompatible invitation attempt constraints.");
        if (!HasMembershipAttemptConstraints(connection, transaction))
            throw new InvalidOperationException("The control schema has incompatible membership attempt constraints.");

        foreach (var (function, signature, securityDefiner, returnType) in new[]
                 {
                     ("lock_membership_buildings", "control.lock_membership_buildings()", false, "trigger"),
                     ("check_building_owner", "control.check_building_owner()", false, "trigger"),
                     ("set_updated_at", "control.set_updated_at()", false, "trigger"),
                     ("change_building_membership", "control.change_building_membership(uuid,uuid,text,uuid,text,text)", true, "text"),
                     ("apply_building_membership", "control.apply_building_membership(uuid,uuid,text,uuid,text,text)", true, "text"),
                     ("bootstrap_building_membership", "control.bootstrap_building_membership(uuid,uuid,text,text)", true, "text"),
                     ("leave_building_membership", "control.leave_building_membership(uuid,uuid,boolean,text,text)", true, "text"),
                     ("check_accepted_invitation_membership", "control.check_accepted_invitation_membership()", false, "trigger"),
                     ("create_building_invitation", "control.create_building_invitation(uuid,uuid,text,text,text,text)", true, "text"),
                     ("respond_building_invitation", "control.respond_building_invitation(uuid,uuid,text,text,text,text)", true, "text"),
                     ("revoke_building_invitation", "control.revoke_building_invitation(uuid,uuid,uuid,text,text)", true, "text"),
                     ("execute_building_invitation_attempt", "control.execute_building_invitation_attempt(uuid,uuid,uuid,text,uuid,text,text,text,text)", true, "text"),
                     ("execute_building_membership_attempt", "control.execute_building_membership_attempt(uuid,uuid,uuid,text,uuid,text,boolean,text,text)", true, "text"),
                     ("expire_building_invitations", "control.expire_building_invitations(integer)", true, "integer"),
                     ("lock_provisioning_request", "control.lock_provisioning_request()", true, "record"),
                     ("finish_provisioning_request", "control.finish_provisioning_request(uuid,boolean,boolean)", true, "void")
                 })
        {
            var start = script.IndexOf($"CREATE FUNCTION control.{function}(", StringComparison.Ordinal);
            if (start < 0)
                throw new InvalidOperationException($"The embedded schema is missing function '{function}'.");
            var bodyStart = script.IndexOf("AS $$", start, StringComparison.Ordinal);
            if (bodyStart < 0)
                throw new InvalidOperationException($"The embedded schema is missing function '{function}'.");
            bodyStart += "AS $$".Length;
            var bodyEnd = script.IndexOf("$$;", bodyStart, StringComparison.Ordinal);
            if (bodyEnd < 0)
                throw new InvalidOperationException($"The embedded schema is missing function '{function}'.");
            using var command = Command(connection, transaction, """
                SELECT EXISTS (
                    SELECT 1 FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                    JOIN pg_language l ON l.oid = p.prolang
                    WHERE p.oid = to_regprocedure(@signature) AND n.nspname = 'control'
                      AND p.proowner = n.nspowner AND l.lanname = 'plpgsql'
                      AND p.prosecdef = @security_definer
                      AND p.prokind = 'f' AND NOT p.proisstrict AND p.provolatile = 'v'
                      AND p.prorettype = to_regtype(@return_type)
                      AND replace(p.prosrc, chr(13), '') = @body
                      AND ((@security_definer AND p.proconfig = ARRAY['search_path=pg_catalog, control'])
                           OR (NOT @security_definer AND p.proconfig IS NULL))
                )
                """);
            command.Parameters.AddWithValue("signature", signature);
            command.Parameters.AddWithValue("security_definer", securityDefiner);
            command.Parameters.AddWithValue("return_type", returnType);
            command.Parameters.AddWithValue("body", script[bodyStart..bodyEnd].Replace("\r", ""));
            if (!(bool)command.ExecuteScalar()!)
                throw new InvalidOperationException($"The control schema has an incompatible control function '{function}'.");
        }
    }

    private static bool HasMembershipAttemptConstraints(NpgsqlConnection connection, NpgsqlTransaction transaction) =>
        ScalarBool(connection, transaction, """
            SELECT
                (SELECT count(*) = 9 FROM pg_attribute a
                    JOIN (VALUES ('id', 'uuid'), ('attempt_id', 'uuid'), ('building_id', 'uuid'),
                        ('actor_user_id', 'uuid'), ('operation', 'text'), ('requires_mfa', 'boolean'), ('status', 'text'),
                        ('created_at', 'timestamptz'), ('updated_at', 'timestamptz')) r(col, typ)
                        ON a.attname = r.col
                    WHERE a.attrelid = 'control.building_membership_attempt'::regclass
                        AND a.atttypid = to_regtype(r.typ) AND a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped)
                AND (SELECT count(*) = 3 FROM pg_attribute a JOIN pg_attrdef d
                    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                    WHERE a.attrelid = 'control.building_membership_attempt'::regclass
                        AND ((a.attname = 'id' AND pg_get_expr(d.adbin, d.adrelid) = 'uuidv7()')
                            OR (a.attname IN ('created_at', 'updated_at') AND pg_get_expr(d.adbin, d.adrelid) = 'clock_timestamp()')))
                AND (SELECT count(*) = 7 FROM pg_constraint c
                    WHERE c.conrelid = 'control.building_membership_attempt'::regclass AND c.convalidated
                      AND pg_get_constraintdef(c.oid) IN ('PRIMARY KEY (id)', 'UNIQUE (attempt_id)',
                        'FOREIGN KEY (building_id) REFERENCES control.building(id)',
                        $$CHECK ((attempt_id <> '00000000-0000-0000-0000-000000000000'::uuid))$$,
                        $$CHECK ((actor_user_id <> '00000000-0000-0000-0000-000000000000'::uuid))$$,
                        $$CHECK ((operation = ANY (ARRAY['role'::text, 'remove'::text, 'leave'::text, 'owner_fence'::text])))$$,
                        $$CHECK ((status = ANY (ARRAY['completed'::text, 'fenced'::text])))$$))
                AND EXISTS (SELECT 1 FROM pg_trigger t
                    WHERE t.tgrelid = 'control.building_membership_attempt'::regclass
                      AND t.tgname = 'building_membership_attempt_updated_at' AND NOT t.tgisinternal
                      AND t.tgenabled IN ('O', 'A') AND t.tgtype = 19
                      AND t.tgfoid = to_regprocedure('control.set_updated_at()')
                      AND t.tgqual IS NULL AND t.tgnargs = 0 AND NOT t.tgdeferrable AND t.tgconstraint = 0)
                AND (SELECT count(*) = 2 FROM pg_index i
                    JOIN (VALUES
                        ('building_membership_attempt_building_created_idx', 'building_id'),
                        ('building_membership_attempt_actor_created_idx', 'actor_user_id')
                    ) r(name, first_col) ON i.indexrelid = to_regclass('control.' || r.name)
                    WHERE i.indrelid = 'control.building_membership_attempt'::regclass
                      AND i.indisvalid AND i.indisready AND i.indnkeyatts = 2 AND i.indpred IS NULL
                      AND pg_get_indexdef(i.indexrelid, 1, true) = r.first_col
                      AND pg_get_indexdef(i.indexrelid, 2, true) = 'created_at')
                AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.oid = 'control.building_membership_attempt'::regclass AND c.relowner = n.nspowner)
                AND NOT has_table_privilege('control_app', 'control.building_membership_attempt',
                    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                AND NOT has_any_column_privilege('control_app', 'control.building_membership_attempt', 'SELECT,INSERT,UPDATE,REFERENCES')
                AND NOT EXISTS (SELECT 1 FROM pg_class c,
                    LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                    WHERE c.oid = 'control.building_membership_attempt'::regclass AND a.grantee = 0)
                AND COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.execute_building_membership_attempt(uuid,uuid,uuid,text,uuid,text,boolean,text,text)'), 'EXECUTE'), false)
                AND NOT EXISTS (SELECT 1 FROM pg_proc p,
                    LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid = to_regprocedure('control.execute_building_membership_attempt(uuid,uuid,uuid,text,uuid,text,boolean,text,text)')
                      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
            """);

    private static bool HasInvitationAttemptConstraints(NpgsqlConnection connection, NpgsqlTransaction transaction) =>
        ScalarBool(connection, transaction, """
            SELECT
                (SELECT count(*) = 7 FROM pg_attribute a
                    JOIN (VALUES ('id', 'uuid'), ('attempt_id', 'uuid'), ('building_id', 'uuid'),
                        ('actor_user_id', 'uuid'), ('status', 'text'),
                        ('created_at', 'timestamptz'), ('updated_at', 'timestamptz')) r(col, typ)
                        ON a.attname = r.col
                    WHERE a.attrelid = 'control.building_invitation_attempt'::regclass
                        AND a.atttypid = to_regtype(r.typ) AND a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped)
                AND (SELECT count(*) = 3 FROM pg_attribute a JOIN pg_attrdef d
                    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                    WHERE a.attrelid = 'control.building_invitation_attempt'::regclass
                        AND ((a.attname = 'id' AND pg_get_expr(d.adbin, d.adrelid) = 'uuidv7()')
                            OR (a.attname IN ('created_at', 'updated_at') AND pg_get_expr(d.adbin, d.adrelid) = 'clock_timestamp()')))
                AND (SELECT count(*) = 6 FROM pg_constraint c
                    WHERE c.conrelid = 'control.building_invitation_attempt'::regclass AND c.convalidated
                      AND pg_get_constraintdef(c.oid) IN ('PRIMARY KEY (id)', 'UNIQUE (attempt_id)',
                        'FOREIGN KEY (building_id) REFERENCES control.building(id)',
                        $$CHECK ((attempt_id <> '00000000-0000-0000-0000-000000000000'::uuid))$$,
                        $$CHECK ((actor_user_id <> '00000000-0000-0000-0000-000000000000'::uuid))$$,
                        $$CHECK ((status = ANY (ARRAY['completed'::text, 'fenced'::text])))$$))
                AND EXISTS (SELECT 1 FROM pg_trigger t
                    WHERE t.tgrelid = 'control.building_invitation_attempt'::regclass
                      AND t.tgname = 'building_invitation_attempt_updated_at' AND NOT t.tgisinternal
                      AND t.tgenabled IN ('O', 'A') AND t.tgtype = 19
                      AND t.tgfoid = to_regprocedure('control.set_updated_at()')
                      AND t.tgqual IS NULL AND t.tgnargs = 0 AND NOT t.tgdeferrable AND t.tgconstraint = 0)
                AND (SELECT count(*) = 2 FROM pg_index i
                    JOIN (VALUES
                        ('building_invitation_attempt_building_created_idx', 'building_id'),
                        ('building_invitation_attempt_actor_created_idx', 'actor_user_id')
                    ) r(name, first_col) ON i.indexrelid = to_regclass('control.' || r.name)
                    WHERE i.indrelid = 'control.building_invitation_attempt'::regclass
                      AND i.indisvalid AND i.indisready AND i.indnkeyatts = 2 AND i.indpred IS NULL
                      AND pg_get_indexdef(i.indexrelid, 1, true) = r.first_col
                      AND pg_get_indexdef(i.indexrelid, 2, true) = 'created_at')
                AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.oid = 'control.building_invitation_attempt'::regclass AND c.relowner = n.nspowner)
                AND NOT has_table_privilege('control_app', 'control.building_invitation_attempt',
                    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                AND NOT has_any_column_privilege('control_app', 'control.building_invitation_attempt', 'SELECT,INSERT,UPDATE,REFERENCES')
                AND NOT EXISTS (SELECT 1 FROM pg_class c,
                    LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                    WHERE c.oid = 'control.building_invitation_attempt'::regclass AND a.grantee = 0)
                AND COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.execute_building_invitation_attempt(uuid,uuid,uuid,text,uuid,text,text,text,text)'), 'EXECUTE'), false)
                AND NOT EXISTS (SELECT 1 FROM pg_proc p,
                    LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid = to_regprocedure('control.execute_building_invitation_attempt(uuid,uuid,uuid,text,uuid,text,text,text,text)')
                      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
            """);

    private static bool HasInvitationConstraints(NpgsqlConnection connection, NpgsqlTransaction transaction) =>
        ScalarBool(connection, transaction, """
            SELECT
                (SELECT count(*) = 3 FROM pg_trigger t
                 JOIN (VALUES
                    ('control.building_invitation'::regclass, 'building_invitation_updated_at', 19, 'control.set_updated_at()'),
                    ('control.account_provisioning_request'::regclass, 'account_provisioning_request_updated_at', 19, 'control.set_updated_at()'),
                    ('control.building_invitation'::regclass, 'accepted_invitation_requires_membership', 21, 'control.check_accepted_invitation_membership()')
                 ) r(rel, name, kind, func) ON t.tgrelid = r.rel AND t.tgname = r.name
                 WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A') AND t.tgtype = r.kind
                   AND t.tgfoid = to_regprocedure(r.func) AND t.tgqual IS NULL AND t.tgnargs = 0
                   AND t.tgdeferrable = (r.name = 'accepted_invitation_requires_membership')
                   AND t.tginitdeferred = (r.name = 'accepted_invitation_requires_membership')
                   AND (r.name <> 'accepted_invitation_requires_membership'
                     OR EXISTS (SELECT 1 FROM pg_constraint c WHERE c.oid = t.tgconstraint
                        AND c.contype = 't' AND c.convalidated AND c.condeferrable AND c.condeferred)))
                AND (SELECT count(*) = 10 FROM pg_attribute a
                    JOIN (VALUES
                        ('building_invitation', 'id', 'uuid'), ('building_invitation', 'building_id', 'uuid'),
                        ('building_invitation', 'email', 'text'), ('building_invitation', 'role', 'text'),
                        ('building_invitation', 'invited_by_user_id', 'uuid'), ('building_invitation', 'status', 'text'),
                        ('building_invitation', 'expires_at', 'timestamp with time zone'),
                        ('account_provisioning_request', 'building_invitation_id', 'uuid'),
                        ('account_provisioning_request', 'status', 'text'),
                        ('account_provisioning_request', 'attempt_count', 'integer')
                    ) r(tbl, col, typ) ON a.attrelid = to_regclass('control.' || r.tbl) AND a.attname = r.col
                    WHERE a.atttypid = to_regtype(r.typ) AND a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped)
                AND (SELECT count(*) = 2 FROM pg_constraint c
                    WHERE c.conrelid IN ('control.building_invitation'::regclass, 'control.account_provisioning_request'::regclass)
                      AND c.contype = 'p' AND c.convalidated AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (id)')
                AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'control.building_invitation'::regclass
                    AND c.contype = 'f' AND c.convalidated AND c.confrelid = 'control.building'::regclass
                    AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (building_id) REFERENCES control.building(id)')
                AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'control.account_provisioning_request'::regclass
                    AND c.contype = 'f' AND c.convalidated AND c.confrelid = 'control.building_invitation'::regclass
                    AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (building_invitation_id) REFERENCES control.building_invitation(id)')
                AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'control.account_provisioning_request'::regclass
                    AND c.contype = 'u' AND c.convalidated AND pg_get_constraintdef(c.oid) = 'UNIQUE (building_invitation_id)')
                AND (SELECT count(*) = 4 FROM pg_constraint c WHERE c.conrelid = 'control.building_invitation'::regclass
                    AND c.contype = 'c' AND c.convalidated AND c.conname IN
                    ('building_invitation_email_check', 'building_invitation_role_check',
                     'building_invitation_status_check', 'building_invitation_check'))
                AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'control.building_invitation'::regclass
                    AND c.conname = 'building_invitation_role_check' AND pg_get_constraintdef(c.oid) =
                        $$CHECK ((role = ANY (ARRAY['viewer'::text, 'operator'::text, 'editor'::text, 'owner'::text])))$$)
                AND EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'control.building_invitation'::regclass
                    AND c.conname = 'building_invitation_status_check' AND pg_get_constraintdef(c.oid) =
                        $$CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'declined'::text, 'revoked'::text, 'expired'::text])))$$)
                AND (SELECT count(*) = 4 FROM pg_constraint c WHERE c.conrelid = 'control.account_provisioning_request'::regclass
                    AND c.contype = 'c' AND c.convalidated AND c.conname IN
                    ('account_provisioning_request_status_check', 'account_provisioning_request_attempt_count_check',
                     'account_provisioning_request_last_error_check', 'account_provisioning_request_check'))
                AND EXISTS (SELECT 1 FROM pg_index i
                    WHERE i.indexrelid = to_regclass('control.building_invitation_pending_email_idx')
                      AND i.indrelid = 'control.building_invitation'::regclass AND i.indisunique AND i.indisvalid
                      AND pg_get_indexdef(i.indexrelid, 1, true) = 'building_id'
                      AND pg_get_indexdef(i.indexrelid, 2, true) = 'email'
                      AND i.indnkeyatts = 2 AND pg_get_expr(i.indpred, i.indrelid) = $$(status = 'pending'::text)$$)
                AND (SELECT count(*) = 2 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.oid IN ('control.building_invitation'::regclass, 'control.account_provisioning_request'::regclass)
                      AND c.relowner = n.nspowner)
                AND NOT EXISTS (SELECT 1 FROM (VALUES ('control.building_invitation'), ('control.account_provisioning_request')) r(name)
                    WHERE has_table_privilege('control_app', r.name, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                       OR has_any_column_privilege('control_app', r.name, 'INSERT,UPDATE,REFERENCES')
                       OR NOT has_table_privilege('control_app', r.name, 'SELECT'))
                AND NOT EXISTS (SELECT 1 FROM pg_class c,
                    LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                    WHERE c.oid IN ('control.building_invitation'::regclass, 'control.account_provisioning_request'::regclass)
                      AND a.grantee = 0)
                AND NOT EXISTS (
                    SELECT 1 FROM pg_proc p, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid IN (to_regprocedure('control.create_building_invitation(uuid,uuid,text,text,text,text)'),
                        to_regprocedure('control.respond_building_invitation(uuid,uuid,text,text,text,text)'),
                        to_regprocedure('control.revoke_building_invitation(uuid,uuid,uuid,text,text)'),
                        to_regprocedure('control.expire_building_invitations(integer)'),
                        to_regprocedure('control.lock_provisioning_request()'),
                        to_regprocedure('control.finish_provisioning_request(uuid,boolean,boolean)'))
                      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
                AND (SELECT count(*) = 6 FROM pg_proc p
                    WHERE p.oid IN (to_regprocedure('control.create_building_invitation(uuid,uuid,text,text,text,text)'),
                        to_regprocedure('control.respond_building_invitation(uuid,uuid,text,text,text,text)'),
                        to_regprocedure('control.revoke_building_invitation(uuid,uuid,uuid,text,text)'),
                        to_regprocedure('control.expire_building_invitations(integer)'),
                        to_regprocedure('control.lock_provisioning_request()'),
                        to_regprocedure('control.finish_provisioning_request(uuid,boolean,boolean)'))
                      AND has_function_privilege('control_app', p.oid, 'EXECUTE'))
            """);

    private static bool HasMembershipConstraints(NpgsqlConnection connection, NpgsqlTransaction transaction) =>
        ScalarBool(connection, transaction, """
            SELECT
                (SELECT count(*) = 2 FROM pg_attribute
                 WHERE attrelid = 'control.building_member'::regclass
                   AND attname IN ('building_id', 'user_account_id') AND atttypid = 'uuid'::regtype
                   AND attnotnull AND attnum > 0 AND NOT attisdropped)
                AND EXISTS (SELECT 1 FROM pg_attribute
                    WHERE attrelid = 'control.building_member'::regclass AND attname = 'role'
                      AND atttypid = 'text'::regtype AND attnotnull AND attnum > 0 AND NOT attisdropped)
                AND EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'control.building_member'::regclass AND contype = 'p'
                      AND convalidated AND pg_get_constraintdef(oid) = 'PRIMARY KEY (id)')
                AND EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'control.building_member'::regclass AND contype = 'c'
                      AND convalidated AND pg_get_constraintdef(oid) =
                          $$CHECK ((role = ANY (ARRAY['viewer'::text, 'operator'::text, 'editor'::text, 'owner'::text])))$$)
                AND EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'control.building_member'::regclass AND contype = 'u'
                      AND convalidated AND pg_get_constraintdef(oid) = 'UNIQUE (building_id, user_account_id)')
                AND EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'control.building_member'::regclass AND contype = 'f'
                      AND confrelid = 'control.building'::regclass AND convalidated
                      AND pg_get_constraintdef(oid) = 'FOREIGN KEY (building_id) REFERENCES control.building(id)')
                AND NOT has_table_privilege('control_app', 'control.building_member',
                    'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                AND NOT has_any_column_privilege('control_app', 'control.building_member', 'INSERT,UPDATE,REFERENCES')
                AND NOT has_table_privilege('control_app', 'control.audit_event', 'UPDATE,DELETE,TRUNCATE')
                AND NOT has_any_column_privilege('control_app', 'control.audit_event', 'UPDATE')
                AND NOT has_schema_privilege('control_app', 'control', 'CREATE')
                AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.oid = 'control.building_member'::regclass AND c.relowner = n.nspowner)
                AND COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.change_building_membership(uuid,uuid,text,uuid,text,text)'), 'EXECUTE'), false)
                AND COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.bootstrap_building_membership(uuid,uuid,text,text)'), 'EXECUTE'), false)
                AND COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.leave_building_membership(uuid,uuid,boolean,text,text)'), 'EXECUTE'), false)
                AND NOT COALESCE(has_function_privilege('control_app',
                    to_regprocedure('control.apply_building_membership(uuid,uuid,text,uuid,text,text)'), 'EXECUTE'), true)
                AND (SELECT count(*) = 2 FROM pg_attribute
                     WHERE attrelid = 'control.audit_event'::regclass
                       AND attname IN ('membership_old_role', 'membership_new_role')
                       AND atttypid = 'text'::regtype AND NOT attnotnull AND attnum > 0 AND NOT attisdropped)
                AND NOT EXISTS (
                    SELECT 1 FROM pg_proc p,
                        LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid IN (
                        to_regprocedure('control.change_building_membership(uuid,uuid,text,uuid,text,text)'),
                        to_regprocedure('control.apply_building_membership(uuid,uuid,text,uuid,text,text)'),
                        to_regprocedure('control.bootstrap_building_membership(uuid,uuid,text,text)'),
                        to_regprocedure('control.leave_building_membership(uuid,uuid,boolean,text,text)'))
                      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
            """);

    private static void EnsureTableExists(
        NpgsqlConnection connection, NpgsqlTransaction transaction, string table)
    {
        using var command = Command(connection, transaction, "SELECT to_regclass(@name) IS NOT NULL");
        command.Parameters.AddWithValue("name", $"control.{table}");
        if (!(bool)command.ExecuteScalar()!)
            throw new InvalidOperationException($"The control schema is missing required table '{table}'.");
    }

    private static string ReadInitializationScript() => ReadSchemaScript(InitializationResourceName);

    private static string ReadSchemaScript(string resourceName)
    {
        using var stream = typeof(BuildingDesignStore).Assembly.GetManifestResourceStream(resourceName)
            ?? throw new InvalidOperationException($"Required database schema resource '{resourceName}' was not found.");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }

    private static Dictionary<string, string> DesignIds(BuildingDesign design)
    {
        var ids = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var floor in design.Floors)
        {
            ids.Add(floor.Id, "floor");
            ids.Add(floor.ControllerId, "controller");
            foreach (var walkway in floor.Walkways ?? []) ids.Add(walkway.Id, "walkway");
            foreach (var stair in floor.Stairs ?? []) ids.Add(stair.Id, "stair");
            foreach (var room in floor.Rooms)
            {
                ids.Add(room.Id, "room");
                ids.Add(room.Sensor.Id, "sensor");
                foreach (var door in room.Doors) ids.Add(door.Id, "door");
                foreach (var light in room.Lights) ids.Add(light.Id, "light");
            }
        }
        return ids;
    }

    private static BuildingDesignWriteResult Result(BuildingDesignStoreStatus status, BuildingDesignSnapshot snapshot) =>
        new(status, snapshot, Array.Empty<BuildingDesignValidationError>());

    private NpgsqlConnection Open()
    {
        var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        return connection;
    }

    private static NpgsqlConnection OpenMigration(string connectionString)
    {
        var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        return connection;
    }

    private static void InsertAuditEvent(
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

    private static NpgsqlCommand Command(NpgsqlConnection connection, NpgsqlTransaction transaction, string sql)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        return command;
    }

    private static long ScalarLong(NpgsqlConnection connection, NpgsqlTransaction transaction, string sql)
    {
        using var command = Command(connection, transaction, sql);
        return (long)command.ExecuteScalar()!;
    }

    private static bool ScalarBool(NpgsqlConnection connection, NpgsqlTransaction transaction, string sql)
    {
        using var command = Command(connection, transaction, sql);
        return (bool)command.ExecuteScalar()!;
    }

    private static BuildingDesignSnapshot ReadSnapshot(
        NpgsqlConnection connection, NpgsqlTransaction transaction, Guid buildingId, bool lockForUpdate = false)
    {
        if (lockForUpdate)
        {
            // Read the joined designs in a new statement snapshot after acquiring the lock.
            using var lockBuilding = Command(connection, transaction,
                "SELECT id FROM control.building WHERE id = @building FOR UPDATE");
            lockBuilding.Parameters.AddWithValue("building", buildingId);
            if (lockBuilding.ExecuteScalar() is null)
                throw new InvalidOperationException("Building design database is missing its state row.");
        }

        using var command = Command(connection, transaction, """
            SELECT saved.design::text, active.design::text, b.edit_revision
            FROM control.building b
            JOIN control.building_design saved ON saved.id = b.saved_design_id AND saved.building_id = b.id
            JOIN control.building_design active ON active.id = b.active_design_id AND active.building_id = b.id
            WHERE b.id = @building
            """);
        command.Parameters.AddWithValue("building", buildingId);
        using var reader = command.ExecuteReader();
        if (!reader.Read()) throw new InvalidOperationException("Building design database is missing its state row.");
        BuildingDesign Parse(int index) => JsonSerializer.Deserialize<BuildingDesign>(reader.GetString(index), JsonOptions)
            ?? throw new InvalidOperationException("Building design database contains an empty design.");
        return new(Parse(0), Parse(1), reader.GetInt64(2));
    }

    private static Guid ReadDefaultBuildingId(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        using var connection = new NpgsqlConnection(connectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT id FROM control.building ORDER BY created_at, id LIMIT 1";
        return command.ExecuteScalar() is Guid id
            ? id
            : throw new InvalidOperationException("The initial building does not exist.");
    }
}
