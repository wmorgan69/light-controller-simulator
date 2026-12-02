using Devices.Security;
using Npgsql;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingMembershipAttemptPostgresTests
{
    [Theory]
    [InlineData("role", false, false)]
    [InlineData("role", false, true)]
    [InlineData("role", true, false)]
    [InlineData("role", true, true)]
    [InlineData("remove", false, false)]
    [InlineData("remove", false, true)]
    [InlineData("remove", true, false)]
    [InlineData("remove", true, true)]
    [InlineData("leave", false, false)]
    [InlineData("leave", false, true)]
    [InlineData("leave", true, false)]
    [InlineData("leave", true, true)]
    public async Task AttemptBarrierSerializesMutationAndFenceThroughCommitOrRollback(
        string operation, bool reconcileFirst, bool commitFirst)
    {
        var (store, building, owner, otherOwner, member) = Setup();
        var attempt = Guid.NewGuid();
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = AttemptCommand(connection, transaction, building, reconcileFirst ? otherOwner : owner,
            attempt, reconcileFirst ? "reconcile_owner" : operation, member);
        Assert.Equal(reconcileFirst ? "fenced" : "changed", command.ExecuteScalar());
        Task<BuildingMembershipChangeStatus>? mutation = null;
        Task<BuildingMembershipReconcileStatus>? reconciliation = null;
        if (reconcileFirst)
            mutation = Task.Run(() => Mutate(store, building, owner, member, attempt, operation));
        else
            reconciliation = Task.Run(() => store.ReconcileAttempt(building, attempt, true, true, Audit(otherOwner)));
        var released = false;
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(connection.ProcessID);
            Assert.False(reconcileFirst ? mutation!.IsCompleted : reconciliation!.IsCompleted);
            if (commitFirst) transaction.Commit();
            else transaction.Rollback();
            released = true;
            if (reconcileFirst)
                Assert.Equal(commitFirst ? BuildingMembershipChangeStatus.AttemptConflict : BuildingMembershipChangeStatus.Changed,
                    await mutation!.WaitAsync(TimeSpan.FromSeconds(15)));
            else
                Assert.Equal(commitFirst ? BuildingMembershipReconcileStatus.Completed : BuildingMembershipReconcileStatus.Fenced,
                    await reconciliation!.WaitAsync(TimeSpan.FromSeconds(15)));
        }
        finally
        {
            if (!released) transaction.Rollback();
            if (mutation is not null) await mutation.WaitAsync(TimeSpan.FromSeconds(15));
            if (reconciliation is not null) await reconciliation.WaitAsync(TimeSpan.FromSeconds(15));
        }
        var applied = reconcileFirst ? !commitFirst : commitFirst;
        Assert.Equal(applied ? BuildingMembershipReconcileStatus.Completed : BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, attempt, true, true, Audit(otherOwner)));
        Assert.Equal(operation == "leave" && applied ? null : BuildingRole.Owner, store.FindRole(building, owner));
        Assert.Equal(operation == "role" && applied ? BuildingRole.Editor : operation == "remove" && applied ? null : BuildingRole.Viewer,
            store.FindRole(building, member));
    }

    [Fact]
    public void AuditFailureRollsBackBothMutationAndFence()
    {
        var (store, building, owner, _, member) = Setup();
        var attempt = Guid.NewGuid();
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_audit_event() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$;
            CREATE TRIGGER test_reject_audit BEFORE INSERT ON control.audit_event
            FOR EACH ROW EXECUTE FUNCTION control.test_reject_audit_event();
            """);
        Assert.Throws<PostgresException>(() =>
            store.SetExistingRole(building, member, BuildingRole.Editor, Audit(owner), attempt));
        Assert.Throws<PostgresException>(() =>
            store.ReconcileAttempt(building, attempt, true, true, Audit(owner)));
        Assert.Equal(BuildingRole.Viewer, store.FindRole(building, member));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_membership_attempt"));
        ControlTestDatabase.Execute("DROP TRIGGER test_reject_audit ON control.audit_event");
        Assert.Equal(BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, attempt, true, true, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.AttemptConflict,
            store.SetExistingRole(building, member, BuildingRole.Editor, Audit(owner), attempt));
        Assert.Equal(BuildingRole.Viewer, store.FindRole(building, member));
    }

    [Theory]
    [InlineData(System.Data.IsolationLevel.RepeatableRead)]
    [InlineData(System.Data.IsolationLevel.Serializable)]
    public void AttemptQuotasRequireFreshStatementSnapshots(System.Data.IsolationLevel isolation)
    {
        var (_, building, owner, _, member) = Setup();
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction(isolation);
        using var command = AttemptCommand(connection, transaction, building, owner, Guid.NewGuid(), "reconcile_owner", member);
        Assert.Equal("25001", Assert.Throws<PostgresException>(() => command.ExecuteScalar()).SqlState);
        transaction.Rollback();
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_membership_attempt"));
    }

    [Fact]
    public void AttemptsUsePersistentTimestampsAndCannotBeChangedByApplicationRole()
    {
        var (store, building, owner, _, _) = Setup();
        Assert.Equal(BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, Guid.NewGuid(), true, true, Audit(owner)));
        Assert.Equal(1L, ControlTestDatabase.InitializationScalar("""
            SELECT count(*) FROM control.building_membership_attempt
            WHERE created_at IS NOT NULL AND updated_at IS NOT NULL AND uuid_extract_version(id) = 7
            """));
        ControlTestDatabase.Execute("""
            ALTER TABLE control.building_membership_attempt DISABLE TRIGGER building_membership_attempt_updated_at;
            UPDATE control.building_membership_attempt SET updated_at = '2000-01-01 00:00:00+00';
            ALTER TABLE control.building_membership_attempt ENABLE TRIGGER building_membership_attempt_updated_at;
            UPDATE control.building_membership_attempt SET status = status;
            """);
        Assert.Equal(1L, ControlTestDatabase.InitializationScalar("""
            SELECT count(*) FROM control.building_membership_attempt WHERE updated_at > '2000-01-01 00:00:00+00'
            """));
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM control.building_membership_attempt";
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, Assert.Throws<PostgresException>(() => command.ExecuteNonQuery()).SqlState);
        command.CommandText = "UPDATE control.building_membership_attempt SET status = 'completed'";
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, Assert.Throws<PostgresException>(() => command.ExecuteNonQuery()).SqlState);
    }

    [Fact]
    public void FormerViewerCanRecoverOwnCompletedLeaveButCannotAccessOtherAttempts()
    {
        var (store, building, owner, _, member) = Setup();
        var leave = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Leave(building, false, Audit(member), leave));
        Assert.Null(store.FindRole(building, member));
        Assert.Equal(BuildingMembershipReconcileStatus.Completed,
            store.ReconcileAttempt(building, leave, false, false, Audit(member)));
        Assert.Equal(BuildingMembershipReconcileStatus.NotAuthorized,
            store.ReconcileAttempt(building, Guid.NewGuid(), false, false, Audit(member)));
        var ownerAttempt = Guid.NewGuid();
        Assert.Equal(BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, ownerAttempt, true, true, Audit(owner)));
        Assert.Equal(BuildingMembershipReconcileStatus.NotAuthorized,
            store.ReconcileAttempt(building, ownerAttempt, false, false, Audit(member)));
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized,
            store.Remove(building, owner, Audit(member), Guid.NewGuid(), true));
    }

    [Fact]
    public void ViewerCanFenceOwnLateLeaveWithoutObtainingOwnerPowers()
    {
        var (store, building, owner, _, member) = Setup();
        var attempt = Guid.NewGuid();
        Assert.Equal(BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, attempt, false, false, Audit(member)));
        Assert.Equal(BuildingMembershipChangeStatus.AttemptFenced,
            store.Leave(building, false, Audit(member), attempt));
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized,
            store.SetExistingRole(building, owner, BuildingRole.Viewer, Audit(member), Guid.NewGuid(), false));
        Assert.Equal(BuildingRole.Owner, store.FindRole(building, owner));
        Assert.Equal(BuildingRole.Viewer, store.FindRole(building, member));
    }

    [Fact]
    public void SelfLeavePreservesOwnerMfaAndLastOwnerAndAllowsCrossOwnerRecovery()
    {
        var (store, building, owner, otherOwner, _) = Setup();
        var attempt = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.MfaRequired, store.Leave(building, false, Audit(owner), attempt));
        Assert.Equal(BuildingMembershipReconcileStatus.MfaRequired,
            store.ReconcileAttempt(building, attempt, false, false, Audit(owner)));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_membership_attempt"));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Leave(building, true, Audit(owner), attempt));
        Assert.Equal(BuildingMembershipReconcileStatus.MfaRequired,
            store.ReconcileAttempt(building, attempt, false, false, Audit(owner)));
        Assert.Equal(BuildingMembershipReconcileStatus.Completed,
            store.ReconcileAttempt(building, attempt, false, true, Audit(owner)));
        Assert.Equal(BuildingMembershipReconcileStatus.Completed,
            store.ReconcileAttempt(building, attempt, true, true, Audit(otherOwner)));
        var lastOwner = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.LastOwner, store.Leave(building, true, Audit(otherOwner), lastOwner));
        Assert.Equal(BuildingMembershipReconcileStatus.Completed,
            store.ReconcileAttempt(building, lastOwner, true, true, Audit(otherOwner)));
    }

    [Fact]
    public void AttemptsRemainBuildingBoundAndCurrentOwnerCanRecoverAfterRoleLoss()
    {
        var (store, building, owner, otherOwner, member) = Setup();
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        var attempt = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetExistingRole(building, member, BuildingRole.Editor, Audit(owner), attempt));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetExistingRole(building, owner, BuildingRole.Viewer, Audit(otherOwner)));
        Assert.Equal(BuildingMembershipReconcileStatus.NotAuthorized,
            store.ReconcileAttempt(building, attempt, true, true, Audit(owner)));
        Assert.Equal(BuildingMembershipReconcileStatus.Completed,
            store.ReconcileAttempt(building, attempt, true, true, Audit(otherOwner)));
        Assert.Equal(BuildingMembershipReconcileStatus.AttemptConflict,
            store.ReconcileAttempt(otherBuilding, attempt, true, true, Audit(owner)));
        Assert.Equal(BuildingMembershipReconcileStatus.AttemptConflict,
            store.ReconcileAttempt(building, attempt, false, false, Audit(member)));
    }

    [Theory]
    [InlineData("actor")]
    [InlineData("building")]
    [InlineData("capacity")]
    public async Task NewAttemptQuotasSerializeAndExistingRecoveryRemainsAvailable(string limit)
    {
        var (store, building, owner, otherOwner, member) = Setup();
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        SeedAttempts(building, limit == "actor" ? owner : Guid.NewGuid(),
            limit == "actor" ? 199 : limit == "building" ? 999 : 9999,
            limit == "actor" ? 0 : limit == "building" ? 2 : 48);
        var attempt = Guid.NewGuid();
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = AttemptCommand(connection, transaction, building, owner, attempt, "reconcile_owner", member);
        Assert.Equal("fenced", command.ExecuteScalar());
        var competingBuilding = limit == "actor" ? otherBuilding : building;
        var competingOwner = limit == "actor" ? owner : otherOwner;
        var pending = Task.Run(() => store.ReconcileAttempt(competingBuilding, Guid.NewGuid(), true, true, Audit(competingOwner)));
        var released = false;
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(connection.ProcessID);
            transaction.Commit();
            released = true;
            Assert.Equal(BuildingMembershipReconcileStatus.AttemptRateLimited, await pending.WaitAsync(TimeSpan.FromSeconds(15)));
        }
        finally
        {
            if (!released) transaction.Rollback();
            await pending.WaitAsync(TimeSpan.FromSeconds(15));
        }
        Assert.Equal(BuildingMembershipReconcileStatus.Fenced,
            store.ReconcileAttempt(building, attempt, true, true, Audit(otherOwner)));
        if (limit != "actor")
        {
            Assert.Equal(BuildingMembershipChangeStatus.AttemptRateLimited,
                store.SetExistingRole(building, member, BuildingRole.Editor, Audit(otherOwner), Guid.NewGuid()));
            Assert.Equal(BuildingMembershipChangeStatus.AttemptRateLimited,
                store.Remove(building, member, Audit(otherOwner), Guid.NewGuid()));
            Assert.Equal(BuildingMembershipChangeStatus.AttemptRateLimited,
                store.Leave(building, true, Audit(otherOwner), Guid.NewGuid()));
        }
        Assert.Equal(BuildingRole.Viewer, store.FindRole(building, member));
    }

    [Theory]
    [InlineData("DROP TABLE control.building_membership_attempt")]
    [InlineData("ALTER TABLE control.building_membership_attempt DISABLE TRIGGER building_membership_attempt_updated_at")]
    [InlineData("DROP INDEX control.building_membership_attempt_actor_created_idx")]
    [InlineData("DROP INDEX control.building_membership_attempt_building_created_idx")]
    [InlineData("GRANT UPDATE (status) ON control.building_membership_attempt TO control_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.execute_building_membership_attempt(uuid,uuid,uuid,text,uuid,text,boolean,text,text) TO PUBLIC")]
    public void StartupRejectsUnsafeAttemptSchema(string sql)
    {
        Setup();
        ControlTestDatabase.Execute(sql);
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
    }

    private static (BuildingMembershipStore Store, Guid Building, Guid Owner, Guid OtherOwner, Guid Member) Setup()
    {
        ControlTestDatabase.Reset();
        var building = (Guid)ControlTestDatabase.Scalar("SELECT id FROM control.building")!;
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var otherOwner = Guid.NewGuid();
        var member = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, otherOwner, BuildingRole.Owner, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, member, BuildingRole.Viewer, Audit(owner)));
        return (store, building, owner, otherOwner, member);
    }

    private static BuildingMembershipChangeStatus Mutate(BuildingMembershipStore store, Guid building, Guid actor,
        Guid member, Guid attempt, string operation) => operation switch
        {
            "role" => store.SetExistingRole(building, member, BuildingRole.Editor, Audit(actor), attempt),
            "remove" => store.Remove(building, member, Audit(actor), attempt),
            "leave" => store.Leave(building, true, Audit(actor), attempt),
            _ => throw new ArgumentOutOfRangeException(nameof(operation))
        };

    private static NpgsqlCommand AttemptCommand(NpgsqlConnection connection, NpgsqlTransaction transaction,
        Guid building, Guid actor, Guid attempt, string operation, Guid member)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            SELECT control.execute_building_membership_attempt(
                @building, @actor, @attempt, @operation, @member, 'editor', true, 'test', 'test')
            """;
        command.Parameters.AddWithValue("building", building);
        command.Parameters.AddWithValue("actor", actor);
        command.Parameters.AddWithValue("attempt", attempt);
        command.Parameters.AddWithValue("operation", operation);
        command.Parameters.AddWithValue("member", member);
        return command;
    }

    internal static void SeedAttempts(Guid building, Guid actor, int count, int ageHours)
    {
        using var connection = new NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            INSERT INTO control.building_membership_attempt
                (attempt_id, building_id, actor_user_id, operation, requires_mfa, status, created_at)
            SELECT uuidv7(), @building, @actor, 'leave', false, 'fenced', clock_timestamp() - make_interval(hours => @hours)
            FROM generate_series(1, @count)
            """;
        command.Parameters.AddWithValue("building", building);
        command.Parameters.AddWithValue("actor", actor);
        command.Parameters.AddWithValue("hours", ageHours);
        command.Parameters.AddWithValue("count", count);
        command.ExecuteNonQuery();
    }

    private static ControlAuditEvent Audit(Guid actor) =>
        new(DateTimeOffset.UtcNow, actor, "test", "test", "building_member", null, "success", Guid.NewGuid().ToString("N"));
}
