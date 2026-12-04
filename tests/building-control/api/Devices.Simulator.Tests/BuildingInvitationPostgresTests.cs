using Devices.Security;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingInvitationPostgresTests
{
    [Fact]
    public void OwnerInvitationPagesCountOnlyPendingUnexpiredInvitationsInTheOwnedBuilding()
    {
        var (store, building, owner) = Setup();
        foreach (var email in new[] { "first", "second", "third", "revoked", "expired", "accepted", "declined" })
            Create(store, building, owner, $"{email}@example.com");
        var invitations = store.ListForOwner(building, owner, 0, 100);
        var revoked = Assert.Single(invitations, invitation => invitation.Email == "revoked@example.com");
        Assert.Equal(BuildingInvitationChangeStatus.Changed, store.Revoke(building, revoked.Id, owner, Audit(owner)));
        var expired = Assert.Single(invitations, invitation => invitation.Email == "expired@example.com");
        using (var connection = new NpgsqlConnection(ControlTestDatabase.InitializationConnectionString))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = """
                UPDATE control.building_invitation
                SET expires_at = clock_timestamp() - interval '1 day' WHERE id = @id
                """;
            command.Parameters.AddWithValue("id", expired.Id);
            command.ExecuteNonQuery();
        }
        foreach (var accept in new[] { true, false })
        {
            var email = accept ? "accepted@example.com" : "declined@example.com";
            var invitation = Assert.Single(invitations, item => item.Email == email);
            var invitee = Guid.NewGuid();
            Assert.Equal(BuildingInvitationChangeStatus.Changed,
                store.Respond(invitation.Id, invitee, email, true, accept, Audit(invitee)));
        }
        var otherOwner = Guid.NewGuid();
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other invitations", null, null, otherOwner, Audit(otherOwner)).Creation!.Building.Id;
        Create(store, otherBuilding, otherOwner, "other@example.com");

        var all = store.ListForOwner(building, owner, 0, 100);
        Assert.Equal(3, all.Count);
        Assert.All(all, invitation => Assert.Contains(invitation.Email,
            new[] { "first@example.com", "second@example.com", "third@example.com" }));
        var first = store.ListForOwnerWithTotalCount(building, owner, 0, 2);
        var last = store.ListForOwnerWithTotalCount(building, owner, 2, 2);
        Assert.Equal(3L, first.TotalCount);
        Assert.Equal(all.Take(2), first.Items);
        Assert.Equal(3L, last.TotalCount);
        Assert.Equal(all.Skip(2), last.Items);
        var pastEnd = store.ListForOwnerWithTotalCount(building, owner, 3, 2);
        Assert.Equal(3L, pastEnd.TotalCount);
        Assert.Empty(pastEnd.Items);

        foreach (var (requestedBuilding, requestedOwner) in new[]
                 { (building, otherOwner), (otherBuilding, owner), (building, Guid.NewGuid()) })
        {
            var denied = store.ListForOwnerWithTotalCount(requestedBuilding, requestedOwner, 0, 100);
            Assert.Equal(0L, denied.TotalCount);
            Assert.Empty(denied.Items);
        }
    }

    [Fact]
    public void OwnerInvitationCountPagesReturnZeroForEmptyListsAndNonOwnerMembers()
    {
        var (store, building, owner) = Setup();
        foreach (var offset in new[] { 0, 100 })
        {
            var empty = store.ListForOwnerWithTotalCount(building, owner, offset, 2);
            Assert.Equal(0L, empty.TotalCount);
            Assert.Empty(empty.Items);
        }
        Create(store, building, owner, "pending@example.com");
        var member = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString)
                .SetRole(building, member, BuildingRole.Editor, Audit(owner)));
        var denied = store.ListForOwnerWithTotalCount(building, member, 0, 100);
        Assert.Equal(0L, denied.TotalCount);
        Assert.Empty(denied.Items);
    }

    [Theory]
    [InlineData(-1, 50)]
    [InlineData(0, 0)]
    [InlineData(0, 101)]
    public void OwnerInvitationCountPagesPreserveBoundedPaginationValidation(int offset, int limit)
    {
        var store = new BuildingInvitationStore("unused");
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            store.ListForOwnerWithTotalCount(Guid.NewGuid(), Guid.NewGuid(), offset, limit));
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            store.ListForOwner(Guid.NewGuid(), Guid.NewGuid(), offset, limit));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void ReconciliationFencesLateOperationsAndNeverReplaysCompletedAttempts(bool revoke)
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "pending@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        var fenced = Guid.NewGuid();
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, fenced, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, fenced, Audit(owner)));
        if (revoke)
            Assert.Equal(BuildingInvitationChangeStatus.AttemptFenced, store.Revoke(building, invitation.Id, owner, Audit(owner), fenced));
        else
            Assert.Equal(BuildingInvitationCreateStatus.AttemptFenced, store.Create(building, owner, "late@example.com", BuildingRole.Viewer, Audit(owner), fenced));
        Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.invitation.attempt.fenced'"));

        var completed = Guid.NewGuid();
        if (revoke)
        {
            Assert.Equal(BuildingInvitationChangeStatus.Changed, store.Revoke(building, invitation.Id, owner, Audit(owner), completed));
            Assert.Equal(BuildingInvitationChangeStatus.AttemptCompleted, store.Revoke(building, invitation.Id, owner, Audit(owner), completed));
        }
        else
        {
            Assert.Equal(BuildingInvitationCreateStatus.Created, store.Create(building, owner, "created@example.com", BuildingRole.Viewer, Audit(owner), completed));
            // A changed payload must not turn a retry into a new invitation.
            Assert.Equal(BuildingInvitationCreateStatus.AttemptCompleted, store.Create(building, owner, "different@example.com", BuildingRole.Owner, Audit(owner), completed));
        }
        Assert.Equal(BuildingInvitationReconcileStatus.Completed, store.Reconcile(building, owner, completed, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed, store.Reconcile(building, owner, completed, Audit(owner)));
        Assert.Equal(revoke ? 0 : 2, store.ListForOwner(building, owner, 0, 100).Count);
    }

    [Theory]
    [InlineData(false, false, false)]
    [InlineData(false, false, true)]
    [InlineData(false, true, false)]
    [InlineData(false, true, true)]
    [InlineData(true, false, false)]
    [InlineData(true, false, true)]
    [InlineData(true, true, false)]
    [InlineData(true, true, true)]
    public async Task AttemptBarrierSerializesThroughCommitAndRollback(bool reconcileFirst, bool commitFirst, bool revoke)
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "pending@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        var attempt = Guid.NewGuid();
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = AttemptCommand(connection, transaction, building, owner, attempt,
            reconcileFirst ? "reconcile" : revoke ? "revoke" : "create", invitation.Id);
        Assert.Equal(reconcileFirst ? "fenced" : revoke ? "changed" : "created", command.ExecuteScalar());
        Task<BuildingInvitationReconcileStatus>? reconcile = null;
        Task<string>? operation = null;
        if (reconcileFirst)
            operation = Task.Run(() => revoke
                ? store.Revoke(building, invitation.Id, owner, Audit(owner), attempt).ToString()
                : store.Create(building, owner, "concurrent@example.com", BuildingRole.Viewer, Audit(owner), attempt).ToString());
        else
            reconcile = Task.Run(() => store.Reconcile(building, owner, attempt, Audit(owner)));
        var released = false;
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(connection.ProcessID);
            Assert.False(reconcileFirst ? operation!.IsCompleted : reconcile!.IsCompleted);
            if (commitFirst) transaction.Commit();
            else transaction.Rollback();
            released = true;
            if (reconcileFirst)
                Assert.Equal(commitFirst ? "AttemptFenced" : revoke ? "Changed" : "Created",
                    await operation!.WaitAsync(TimeSpan.FromSeconds(15)));
            else
                Assert.Equal(commitFirst ? BuildingInvitationReconcileStatus.Completed : BuildingInvitationReconcileStatus.Fenced,
                    await reconcile!.WaitAsync(TimeSpan.FromSeconds(15)));
        }
        finally
        {
            if (!released) transaction.Rollback();
            if (operation is not null) await operation.WaitAsync(TimeSpan.FromSeconds(15));
            if (reconcile is not null) await reconcile.WaitAsync(TimeSpan.FromSeconds(15));
        }
        var applied = reconcileFirst ? !commitFirst : commitFirst;
        Assert.Equal(applied ? BuildingInvitationReconcileStatus.Completed : BuildingInvitationReconcileStatus.Fenced,
            store.Reconcile(building, owner, attempt, Audit(owner)));
        Assert.Equal(applied ? revoke ? 0 : 2 : 1, store.ListForOwner(building, owner, 0, 100).Count);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AttemptAuthorizationIsRecheckedAfterWaitingForTheBuildingLock(bool reconcile)
    {
        var (store, building, owner) = Setup();
        var otherOwner = Guid.NewGuid();
        new BuildingMembershipStore(ControlTestDatabase.ConnectionString)
            .SetRole(building, otherOwner, BuildingRole.Owner, Audit(owner));
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT id FROM control.building WHERE id = @building FOR UPDATE";
        command.Parameters.AddWithValue("building", building);
        command.ExecuteScalar();
        var attempt = Guid.NewGuid();
        var pending = Task.Run(() => reconcile
            ? store.Reconcile(building, owner, attempt, Audit(owner)).ToString()
            : store.Create(building, owner, "unauthorized@example.com", BuildingRole.Viewer, Audit(owner), attempt).ToString());
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(connection.ProcessID);
            command.CommandText = "SELECT control.change_building_membership(@building, @owner, 'viewer', @actor, 'test', 'test')";
            command.Parameters.AddWithValue("owner", owner);
            command.Parameters.AddWithValue("actor", otherOwner);
            Assert.Equal("changed", command.ExecuteScalar());
            transaction.Commit();
            Assert.Equal("NotAuthorized", await pending.WaitAsync(TimeSpan.FromSeconds(15)));
        }
        finally
        {
            transaction.Dispose();
            await pending.WaitAsync(TimeSpan.FromSeconds(15));
        }
        Assert.Empty(store.ListForOwner(building, otherOwner, 0, 100));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Fact]
    public void AttemptsRejectCrossBuildingAndCrossOwnerMutationReuseAndUnauthorizedFences()
    {
        var (store, building, owner) = Setup();
        var otherOwner = Guid.NewGuid();
        var membership = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        membership.SetRole(building, otherOwner, BuildingRole.Owner, Audit(owner));
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        var attempt = Guid.NewGuid();
        var outsider = Guid.NewGuid();
        Assert.Equal(BuildingInvitationReconcileStatus.NotAuthorized,
            store.Reconcile(building, outsider, attempt, Audit(outsider)));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, attempt, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.AttemptConflict, store.Reconcile(otherBuilding, owner, attempt, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, otherOwner, attempt, Audit(otherOwner)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptConflict,
            store.Create(building, otherOwner, "cross-owner@example.com", BuildingRole.Viewer, Audit(otherOwner), attempt));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptConflict,
            store.Create(otherBuilding, owner, "collision@example.com", BuildingRole.Viewer, Audit(owner), attempt));
        Assert.Empty(store.ListForOwner(otherBuilding, owner, 0, 100));
        Assert.Equal(1L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void CurrentOwnerReconcilesCompletedAttemptAfterOriginalOwnerLosesAccess(bool revoke)
    {
        var (store, building, originalOwner) = Setup();
        var otherOwner = Guid.NewGuid();
        var memberships = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            memberships.SetRole(building, otherOwner, BuildingRole.Owner, Audit(originalOwner)));
        Create(store, building, originalOwner, "pending@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, originalOwner, 0, 100));
        var attempt = Guid.NewGuid();
        if (revoke)
            Assert.Equal(BuildingInvitationChangeStatus.Changed,
                store.Revoke(building, invitation.Id, originalOwner, Audit(originalOwner), attempt));
        else
            Assert.Equal(BuildingInvitationCreateStatus.Created,
                store.Create(building, originalOwner, "completed@example.com", BuildingRole.Viewer, Audit(originalOwner), attempt));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            memberships.SetRole(building, originalOwner, BuildingRole.Viewer, Audit(otherOwner)));

        Assert.Equal(BuildingInvitationReconcileStatus.NotAuthorized,
            store.Reconcile(building, originalOwner, attempt, Audit(originalOwner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed,
            store.Reconcile(building, otherOwner, attempt, Audit(otherOwner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed,
            store.Reconcile(building, otherOwner, attempt, Audit(otherOwner)));
        Assert.Equal(revoke ? 0 : 2, store.ListForOwner(building, otherOwner, 0, 100).Count);
        Assert.Equal(0L, ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.invitation.attempt.fenced'"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void DifferentOwnerFencesLateOriginalMutationWithoutReplay(bool revoke)
    {
        var (store, building, originalOwner) = Setup();
        var otherOwner = Guid.NewGuid();
        var memberships = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            memberships.SetRole(building, otherOwner, BuildingRole.Owner, Audit(originalOwner)));
        Create(store, building, originalOwner, "pending@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, originalOwner, 0, 100));
        var attempt = Guid.NewGuid();

        Assert.Equal(BuildingInvitationReconcileStatus.Fenced,
            store.Reconcile(building, otherOwner, attempt, Audit(otherOwner)));
        if (revoke)
            Assert.Equal(BuildingInvitationChangeStatus.AttemptConflict,
                store.Revoke(building, invitation.Id, originalOwner, Audit(originalOwner), attempt));
        else
            Assert.Equal(BuildingInvitationCreateStatus.AttemptConflict,
                store.Create(building, originalOwner, "late@example.com", BuildingRole.Viewer, Audit(originalOwner), attempt));
        Assert.Single(store.ListForOwner(building, otherOwner, 0, 100));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            memberships.SetRole(building, originalOwner, BuildingRole.Viewer, Audit(otherOwner)));
        Assert.Equal(BuildingInvitationReconcileStatus.NotAuthorized,
            store.Reconcile(building, originalOwner, attempt, Audit(originalOwner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced,
            store.Reconcile(building, otherOwner, attempt, Audit(otherOwner)));
        Assert.Equal(1L, ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.invitation.attempt.fenced'"));
    }

    [Fact]
    public void AttemptActorQuotaIsGlobalAndDoesNotBlockExistingAttempts()
    {
        var (store, building, owner) = Setup();
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        SeedAttempts(building, owner, 199, 0);
        var existing = Guid.NewGuid();
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, existing, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.AttemptRateLimited,
            store.Reconcile(otherBuilding, owner, Guid.NewGuid(), Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, existing, Audit(owner)));
        Assert.Equal(200L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Fact]
    public void AttemptBuildingDailyQuotaAppliesAcrossOwners()
    {
        var (store, building, owner) = Setup();
        var second = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).SetRole(building, second, BuildingRole.Owner, Audit(owner)));
        SeedAttempts(building, Guid.NewGuid(), 999, 2);
        var existing = Guid.NewGuid();
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, existing, Audit(owner)));
        Assert.Equal(BuildingInvitationReconcileStatus.AttemptRateLimited,
            store.Reconcile(building, second, Guid.NewGuid(), Audit(second)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptRateLimited,
            store.Create(building, second, "blocked@example.com", BuildingRole.Viewer, Audit(second), Guid.NewGuid()));
        Assert.Equal(BuildingInvitationChangeStatus.AttemptRateLimited,
            store.Revoke(building, Guid.NewGuid(), second, Audit(second), Guid.NewGuid()));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, second, existing, Audit(second)));
        Assert.Empty(store.ListForOwner(building, second, 0, 100));
        Assert.Equal(1000L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Fact]
    public void AttemptDurableCapacityFailsClosedButExistingAttemptsRemainAvailable()
    {
        var (store, building, owner) = Setup();
        var second = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).SetRole(building, second, BuildingRole.Owner, Audit(owner)));
        SeedAttempts(building, Guid.NewGuid(), 9998, 48);
        var completed = Guid.NewGuid();
        var fenced = Guid.NewGuid();
        Assert.Equal(BuildingInvitationCreateStatus.Created,
            store.Create(building, owner, "completed@example.com", BuildingRole.Viewer, Audit(owner), completed));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, fenced, Audit(owner)));
        var rejected = Guid.NewGuid();
        Assert.Equal(BuildingInvitationReconcileStatus.AttemptRateLimited, store.Reconcile(building, second, rejected, Audit(second)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptRateLimited,
            store.Create(building, second, "blocked@example.com", BuildingRole.Viewer, Audit(second), rejected));
        Assert.Equal(BuildingInvitationChangeStatus.AttemptRateLimited,
            store.Revoke(building, Guid.NewGuid(), second, Audit(second), rejected));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed, store.Reconcile(building, second, completed, Audit(second)));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, second, fenced, Audit(second)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptFenced,
            store.Create(building, owner, "late@example.com", BuildingRole.Viewer, Audit(owner), fenced));
        Assert.Equal(10000L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar(
            $"SELECT count(*) FROM control.building_invitation_attempt WHERE attempt_id = '{rejected:D}'"));
        Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal(BuildingInvitationCreateStatus.Created,
            store.Create(building, owner, "legacy@example.com", BuildingRole.Viewer, Audit(owner)));
    }

    [Theory]
    [InlineData("actor")]
    [InlineData("building")]
    [InlineData("capacity")]
    public async Task AttemptQuotaSerializesConcurrentRequests(string limit)
    {
        var (store, building, owner) = Setup();
        var otherOwner = Guid.NewGuid();
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).SetRole(building, otherOwner, BuildingRole.Owner, Audit(owner)));
        var otherBuilding = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        SeedAttempts(building, limit == "actor" ? owner : Guid.NewGuid(),
            limit == "actor" ? 199 : limit == "building" ? 999 : 9999,
            limit == "actor" ? 0 : limit == "building" ? 2 : 48);
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction();
        using var command = AttemptCommand(connection, transaction, building, owner, Guid.NewGuid(), "reconcile", Guid.NewGuid());
        Assert.Equal("fenced", command.ExecuteScalar());
        var competingBuilding = limit == "actor" ? otherBuilding : building;
        var competingOwner = limit == "actor" ? owner : otherOwner;
        var pending = Task.Run(() => store.Reconcile(competingBuilding, competingOwner, Guid.NewGuid(), Audit(competingOwner)));
        var released = false;
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(connection.ProcessID);
            Assert.False(pending.IsCompleted);
            transaction.Commit();
            released = true;
            Assert.Equal(BuildingInvitationReconcileStatus.AttemptRateLimited, await pending.WaitAsync(TimeSpan.FromSeconds(15)));
        }
        finally
        {
            if (!released) transaction.Rollback();
            await pending.WaitAsync(TimeSpan.FromSeconds(15));
        }
        Assert.Equal(limit == "actor" ? 200L : limit == "building" ? 1000L : 10000L,
            ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Theory]
    [InlineData(System.Data.IsolationLevel.RepeatableRead)]
    [InlineData(System.Data.IsolationLevel.Serializable)]
    public void AttemptQuotaRejectsTransactionsWithoutFreshStatementSnapshots(System.Data.IsolationLevel isolation)
    {
        var (_, building, owner) = Setup();
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var transaction = connection.BeginTransaction(isolation);
        using var command = AttemptCommand(connection, transaction, building, owner, Guid.NewGuid(), "reconcile", Guid.NewGuid());
        Assert.Equal("25001", Assert.Throws<PostgresException>(() => command.ExecuteScalar()).SqlState);
        transaction.Rollback();
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    internal static void SeedAttempts(Guid building, Guid actor, int count, int ageHours)
    {
        using var connection = new NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = """
            INSERT INTO control.building_invitation_attempt (attempt_id, building_id, actor_user_id, status, created_at)
            SELECT uuidv7(), @building, @actor, 'fenced', clock_timestamp() - make_interval(hours => @hours)
            FROM generate_series(1, @count)
            """;
        command.Parameters.AddWithValue("building", building);
        command.Parameters.AddWithValue("actor", actor);
        command.Parameters.AddWithValue("hours", ageHours);
        command.Parameters.AddWithValue("count", count);
        command.ExecuteNonQuery();
    }

    [Fact]
    public void TerminalRejectedOperationsAreCompletedWithoutReplayAndLegacySemanticsRemain()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "duplicate@example.com");
        var duplicate = Guid.NewGuid();
        Assert.Equal(BuildingInvitationCreateStatus.Duplicate,
            store.Create(building, owner, "duplicate@example.com", BuildingRole.Viewer, Audit(owner), duplicate));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed, store.Reconcile(building, owner, duplicate, Audit(owner)));
        var unavailable = Guid.NewGuid();
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Revoke(building, Guid.NewGuid(), owner, Audit(owner), unavailable));
        Assert.Equal(BuildingInvitationReconcileStatus.Completed, store.Reconcile(building, owner, unavailable, Audit(owner)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptCompleted,
            store.Create(building, owner, "not-replayed@example.com", BuildingRole.Owner, Audit(owner), unavailable));
        Assert.Equal(BuildingInvitationCreateStatus.Duplicate,
            store.Create(building, owner, "duplicate@example.com", BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable, store.Revoke(building, Guid.NewGuid(), owner, Audit(owner)));
        Assert.Single(store.ListForOwner(building, owner, 0, 100));
    }

    [Fact]
    public void UnsupportedVersionTwoPreservesBuildingAndInvitationData()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "preserved@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute("""
            DROP FUNCTION control.execute_building_invitation_attempt(uuid,uuid,uuid,text,uuid,text,text,text,text);
            DROP TABLE control.building_invitation_attempt;
            DROP FUNCTION control.execute_building_membership_attempt(uuid,uuid,uuid,text,uuid,text,boolean,text,text);
            DROP TABLE control.building_membership_attempt;
            UPDATE control.schema_version SET version = 2 WHERE singleton_key = 1;
            """);
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Equal(invitation, Assert.Single(store.ListForOwner(building, owner, 0, 100)));
        Assert.Equal(2, ControlTestDatabase.Scalar("SELECT version FROM control.schema_version"));
        Assert.Equal(building, ControlTestDatabase.Scalar("SELECT id FROM control.building"));
        Assert.False((bool)ControlTestDatabase.InitializationScalar("SELECT to_regclass('control.building_invitation_attempt') IS NOT NULL")!);
    }

    [Fact]
    public void FailedAttemptAndFenceAuditRollBackWithoutLeavingSuccessShapedResults()
    {
        var (store, building, owner) = Setup();
        var attempt = Guid.NewGuid();
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_audit_event() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$;
            CREATE TRIGGER test_reject_audit BEFORE INSERT ON control.audit_event
            FOR EACH ROW EXECUTE FUNCTION control.test_reject_audit_event();
            """);
        Assert.Throws<PostgresException>(() => store.Create(building, owner, "failed@example.com", BuildingRole.Viewer, Audit(owner), attempt));
        Assert.Throws<PostgresException>(() => store.Reconcile(building, owner, attempt, Audit(owner)));
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
        Assert.Empty(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute("DROP TRIGGER test_reject_audit ON control.audit_event");
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(building, owner, attempt, Audit(owner)));
        Assert.Equal(BuildingInvitationCreateStatus.AttemptFenced,
            store.Create(building, owner, "late@example.com", BuildingRole.Viewer, Audit(owner), attempt));
    }

    [Fact]
    public void AttemptSchemaHasPersistentTimestampsAndCannotBeMutatedByApplicationRoles()
    {
        var (store, building, owner) = Setup();
        store.Reconcile(building, owner, Guid.NewGuid(), Audit(owner));
        Assert.Equal(1L, ControlTestDatabase.InitializationScalar("""
            SELECT count(*) FROM control.building_invitation_attempt
            WHERE created_at IS NOT NULL AND updated_at IS NOT NULL AND uuid_extract_version(id) = 7
            """));
        ControlTestDatabase.Execute("""
            ALTER TABLE control.building_invitation_attempt DISABLE TRIGGER building_invitation_attempt_updated_at;
            UPDATE control.building_invitation_attempt SET updated_at = '2000-01-01 00:00:00+00';
            ALTER TABLE control.building_invitation_attempt ENABLE TRIGGER building_invitation_attempt_updated_at;
            UPDATE control.building_invitation_attempt SET status = status;
            """);
        Assert.Equal(1L, ControlTestDatabase.InitializationScalar("""
            SELECT count(*) FROM control.building_invitation_attempt WHERE updated_at > '2000-01-01 00:00:00+00'
            """));
        using var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM control.building_invitation_attempt";
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, Assert.Throws<PostgresException>(() => command.ExecuteNonQuery()).SqlState);
        command.CommandText = "UPDATE control.building_invitation_attempt SET status = 'completed'";
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, Assert.Throws<PostgresException>(() => command.ExecuteNonQuery()).SqlState);
        Assert.Throws<ArgumentException>(() => store.Reconcile(building, owner, Guid.Empty, Audit(owner)));
    }

    [Theory]
    [InlineData("DROP TABLE control.building_invitation_attempt")]
    [InlineData("ALTER TABLE control.building_invitation_attempt DISABLE TRIGGER building_invitation_attempt_updated_at")]
    [InlineData("ALTER TABLE control.building_invitation_attempt DROP CONSTRAINT building_invitation_attempt_attempt_id_key")]
    [InlineData("DROP INDEX control.building_invitation_attempt_building_created_idx")]
    [InlineData("DROP INDEX control.building_invitation_attempt_actor_created_idx")]
    [InlineData("GRANT UPDATE (status) ON control.building_invitation_attempt TO control_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.execute_building_invitation_attempt(uuid,uuid,uuid,text,uuid,text,text,text,text) TO PUBLIC")]
    public void StartupRejectsUnsafeAttemptSchemaWithoutChangingData(string change)
    {
        Setup();
        ControlTestDatabase.Execute(change);
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT count(*) FROM control.building"));
    }

    private static NpgsqlCommand AttemptCommand(NpgsqlConnection connection, NpgsqlTransaction transaction,
        Guid building, Guid owner, Guid attempt, string operation, Guid invitation)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = """
            SELECT control.execute_building_invitation_attempt(
                @building, @owner, @attempt, @operation, @invitation, 'concurrent@example.com', 'viewer', 'test', 'test')
            """;
        command.Parameters.AddWithValue("building", building);
        command.Parameters.AddWithValue("owner", owner);
        command.Parameters.AddWithValue("attempt", attempt);
        command.Parameters.AddWithValue("operation", operation);
        command.Parameters.AddWithValue("invitation", invitation);
        return command;
    }

    [Fact]
    public void InviteResponseUsesVerifiedEmailAndCreatesMembershipAtomically()
    {
        var (store, building, owner) = Setup();
        var invitee = Guid.NewGuid();
        Assert.Equal(BuildingInvitationCreateStatus.NotAuthorized,
            store.Create(building, invitee, "invitee@example.com", BuildingRole.Editor, Audit(invitee)));
        Assert.Equal(BuildingInvitationCreateStatus.Created,
            store.Create(building, owner, " Invitee@Example.com ", BuildingRole.Editor, Audit(owner)));
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal("invitee@example.com", invitation.Email);
        Assert.Empty(store.ListForInvitee(invitation.Email, false, 0, 100));
        Assert.Single(store.ListForInvitee("INVITEE@example.com", true, 0, 100));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Respond(invitation.Id, invitee, invitation.Email, false, true, Audit(invitee)));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Respond(invitation.Id, invitee, "other@example.com", true, true, Audit(invitee)));
        Assert.Equal(BuildingInvitationChangeStatus.Changed,
            store.Respond(invitation.Id, invitee, invitation.Email, true, true, Audit(invitee)));
        Assert.Equal(BuildingRole.Editor,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, invitee));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Respond(invitation.Id, invitee, invitation.Email, true, true, Audit(invitee)));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.member.created'")!);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.invitation.accepted'")!);
    }

    [Fact]
    public void DeclineRevokeExpiryAndExistingMembershipPreserveRoles()
    {
        var (store, building, owner) = Setup();
        var invitee = Guid.NewGuid();
        var membership = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        membership.SetRole(building, invitee, BuildingRole.Viewer, Audit(owner));
        Create(store, building, owner, "a@example.com", BuildingRole.Owner);
        var first = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal(BuildingInvitationChangeStatus.Changed,
            store.Respond(first.Id, invitee, first.Email, true, true, Audit(invitee)));
        Assert.Equal(BuildingRole.Viewer, membership.FindRole(building, invitee));
        Create(store, building, owner, "b@example.com");
        var second = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        var decliningUser = Guid.NewGuid();
        Assert.Equal(BuildingInvitationChangeStatus.Changed,
            store.Respond(second.Id, decliningUser, second.Email, true, false, Audit(decliningUser)));
        Assert.Null(membership.FindRole(building, decliningUser));
    }

    [Fact]
    public void RevocationAndExpiryPreventAcceptance()
    {
        var (store, building, owner) = Setup();
        var user = Guid.NewGuid();
        Create(store, building, owner, "a@example.com");
        var revoked = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal(BuildingInvitationChangeStatus.NotAuthorized,
            store.Revoke(building, revoked.Id, user, Audit(user)));
        Assert.Equal(BuildingInvitationChangeStatus.Changed,
            store.Revoke(building, revoked.Id, owner, Audit(owner)));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Respond(revoked.Id, user, revoked.Email, true, true, Audit(user)));
        Create(store, building, owner, "b@example.com");
        var expired = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute($"UPDATE control.building_invitation SET expires_at = clock_timestamp() - interval '1 second' WHERE id = '{expired.Id}'");
        Assert.Empty(store.ListForInvitee(expired.Email, true, 0, 100));
        Assert.Equal(BuildingInvitationChangeStatus.Unavailable,
            store.Respond(expired.Id, user, expired.Email, true, true, Audit(user)));
        Assert.Equal(1, store.Expire(1));
        Assert.Equal(0, store.Expire(1));
        Assert.Null(new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, user));
    }

    [Fact]
    public void CreationEnforcesPendingAndDailyLimits()
    {
        var (store, building, owner) = Setup();
        for (var i = 0; i < 20; i++)
            Create(store, building, owner, $"user{i}@example.com");
        Assert.Equal(BuildingInvitationCreateStatus.Duplicate,
            store.Create(building, owner, "USER0@example.com", BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(BuildingInvitationCreateStatus.RateLimited,
            store.Create(building, owner, "extra@example.com", BuildingRole.Viewer, Audit(owner)));
        for (var round = 0; round < 2; round++)
        {
            foreach (var invitation in store.ListForOwner(building, owner, 0, 100))
                Assert.Equal(BuildingInvitationChangeStatus.Changed, store.Revoke(building, invitation.Id, owner, Audit(owner)));
            var count = round == 0 ? 20 : 10;
            for (var i = 0; i < count; i++)
                Create(store, building, owner, $"round{round}-{i}@example.com");
        }
        Assert.Equal(BuildingInvitationCreateStatus.RateLimited,
            store.Create(building, owner, "daily@example.com", BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(50L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.account_provisioning_request")!);
    }

    [Fact]
    public async Task OutboxRetriesAndSkipsRevokedOrExpiredInvitations()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "a@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Equal(ProvisioningAttemptStatus.Failed,
            await store.ProcessNextAsync((_, _) => Task.FromResult(false), CancellationToken.None));
        Assert.Equal(1, (int)ControlTestDatabase.Scalar("SELECT attempt_count FROM control.account_provisioning_request")!);
        ControlTestDatabase.Execute("UPDATE control.account_provisioning_request SET next_attempt_at = clock_timestamp() - interval '1 second'");
        Assert.Equal(ProvisioningAttemptStatus.Completed,
            await store.ProcessNextAsync((email, _) => Task.FromResult(email == "a@example.com"), CancellationToken.None));
        Create(store, building, owner, "b@example.com");
        var revoke = Assert.Single(store.ListForOwner(building, owner, 0, 100), i => i.Id != invitation.Id);
        store.Revoke(building, revoke.Id, owner, Audit(owner));
        Assert.Equal(ProvisioningAttemptStatus.Skipped,
            await store.ProcessNextAsync((_, _) => throw new InvalidOperationException("Must not call provider"), CancellationToken.None));
        Assert.Equal(ProvisioningAttemptStatus.None,
            await store.ProcessNextAsync((_, _) => Task.FromResult(true), CancellationToken.None));
    }

    [Fact]
    public async Task WorkerExpiresInvitationsAndLimitsEachPass()
    {
        var (store, building, owner) = Setup();
        for (var index = 0; index < 20; index++)
            Create(store, building, owner, $"worker{index}@example.com");
        var invitations = store.ListForOwner(building, owner, 0, 100);
        Assert.Equal(BuildingInvitationChangeStatus.Changed,
            store.Revoke(building, invitations[0].Id, owner, Audit(owner)));
        Create(store, building, owner, "extra@example.com");
        var expired = invitations[1];
        ControlTestDatabase.Execute($"UPDATE control.building_invitation SET expires_at = clock_timestamp() - interval '1 second' WHERE id = '{expired.Id}'");
        var client = new TestInvitationClient();
        var worker = new BuildingInvitationWorker(store, client, NullLogger<BuildingInvitationWorker>.Instance);

        await worker.RunPassAsync(CancellationToken.None);

        Assert.Equal("expired", ControlTestDatabase.Scalar(
            $"SELECT status FROM control.building_invitation WHERE id = '{expired.Id}'"));
        Assert.Equal(20L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.account_provisioning_request WHERE status = 'completed'")!);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.account_provisioning_request WHERE status = 'pending'")!);
        Assert.DoesNotContain(expired.Email, client.Emails);
        await worker.RunPassAsync(CancellationToken.None);
        Assert.Equal(19, client.Emails.Count);
        Assert.Equal(21L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.account_provisioning_request WHERE status = 'completed'")!);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WorkerSchedulesRetryOnProviderFailureOrTimeout(bool timeout)
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "worker-failure@example.com");
        var client = new TestInvitationClient
        {
            Error = timeout ? new TaskCanceledException() : new HttpRequestException("sensitive provider details")
        };
        var worker = new BuildingInvitationWorker(store, client, NullLogger<BuildingInvitationWorker>.Instance);

        await worker.RunPassAsync(CancellationToken.None);

        Assert.Equal(1, (int)ControlTestDatabase.Scalar("SELECT attempt_count FROM control.account_provisioning_request")!);
        Assert.Equal("provisioning_failed", ControlTestDatabase.Scalar("SELECT last_error FROM control.account_provisioning_request"));
        Assert.Equal("pending", ControlTestDatabase.Scalar("SELECT status FROM control.account_provisioning_request"));
    }

    [Fact]
    public async Task ConcurrentAcceptanceAndRevocationHaveOneWinner()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "race@example.com", BuildingRole.Owner);
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        var user = Guid.NewGuid();
        using var start = new ManualResetEventSlim();
        var acceptance = Task.Run(() =>
        {
            start.Wait();
            return store.Respond(invitation.Id, user, invitation.Email, true, true, Audit(user));
        });
        var revocation = Task.Run(() =>
        {
            start.Wait();
            return store.Revoke(building, invitation.Id, owner, Audit(owner));
        });
        start.Set();
        var outcomes = await Task.WhenAll(acceptance, revocation);
        Assert.Single(outcomes, outcome => outcome == BuildingInvitationChangeStatus.Changed);
        Assert.Single(outcomes, outcome => outcome == BuildingInvitationChangeStatus.Unavailable);
        Assert.Equal(outcomes[0] == BuildingInvitationChangeStatus.Changed ? BuildingRole.Owner : null,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, user));
    }

    [Fact]
    public async Task FailedProvisioningStopsAtTheRetryLimit()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "failure@example.com");
        ControlTestDatabase.Execute("UPDATE control.account_provisioning_request SET attempt_count = 9");
        Assert.Equal(ProvisioningAttemptStatus.Failed,
            await store.ProcessNextAsync((_, _) => Task.FromResult(false), CancellationToken.None));
        Assert.Equal(10, (int)ControlTestDatabase.Scalar("SELECT attempt_count FROM control.account_provisioning_request")!);
        Assert.Equal("retry_limit_reached", ControlTestDatabase.Scalar("SELECT last_error FROM control.account_provisioning_request"));
        Assert.Equal(ProvisioningAttemptStatus.None,
            await store.ProcessNextAsync((_, _) => Task.FromResult(true), CancellationToken.None));
    }

    [Fact]
    public async Task UnexpectedProvisioningFailureIsSurfacedWithoutSensitiveDetails()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "failure@example.com");
        var error = await Assert.ThrowsAsync<BuildingInvitationProvisioningException>(() =>
            store.ProcessNextAsync((_, _) => throw new InvalidOperationException("sensitive provider detail"), CancellationToken.None));
        Assert.DoesNotContain("sensitive provider detail", error.ToString());
        Assert.Null(error.InnerException);
        Assert.Equal(1, (int)ControlTestDatabase.Scalar("SELECT attempt_count FROM control.account_provisioning_request")!);
        Assert.Equal("provisioning_failed", ControlTestDatabase.Scalar("SELECT last_error FROM control.account_provisioning_request"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExhaustedRequestIsCompletedWhenInvitationBecomesUnavailable(bool revoke)
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "exhausted@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute("""
            UPDATE control.account_provisioning_request
            SET attempt_count = 10, last_error = 'retry_limit_reached',
                next_attempt_at = clock_timestamp() + interval '1 day'
            """);
        if (revoke)
            Assert.Equal(BuildingInvitationChangeStatus.Changed, store.Revoke(building, invitation.Id, owner, Audit(owner)));
        else
            ControlTestDatabase.Execute("UPDATE control.building_invitation SET expires_at = clock_timestamp() - interval '1 second'");
        Assert.Equal(ProvisioningAttemptStatus.Skipped,
            await store.ProcessNextAsync((_, _) => throw new InvalidOperationException("Must not call provider"), CancellationToken.None));
        Assert.Equal("completed", ControlTestDatabase.Scalar("SELECT status FROM control.account_provisioning_request"));
        Assert.Equal(10, (int)ControlTestDatabase.Scalar("SELECT attempt_count FROM control.account_provisioning_request")!);
        Assert.Equal(DBNull.Value, ControlTestDatabase.Scalar("SELECT last_error FROM control.account_provisioning_request"));
    }

    [Fact]
    public void InvitationAndOutboxRefreshUpdateTimestamps()
    {
        var (store, building, owner) = Setup();
        Create(store, building, owner, "time@example.com");
        ControlTestDatabase.Execute("""
            ALTER TABLE control.building_invitation DISABLE TRIGGER building_invitation_updated_at;
            ALTER TABLE control.account_provisioning_request DISABLE TRIGGER account_provisioning_request_updated_at;
            """);
        try
        {
            ControlTestDatabase.Execute("""
                UPDATE control.building_invitation SET updated_at = '2000-01-01 00:00:00+00';
                UPDATE control.account_provisioning_request SET updated_at = '2000-01-01 00:00:00+00';
                """);
        }
        finally
        {
            ControlTestDatabase.Execute("""
                ALTER TABLE control.building_invitation ENABLE TRIGGER building_invitation_updated_at;
                ALTER TABLE control.account_provisioning_request ENABLE TRIGGER account_provisioning_request_updated_at;
                """);
        }
        ControlTestDatabase.Execute("UPDATE control.account_provisioning_request SET attempt_count = attempt_count + 1");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        store.Revoke(building, invitation.Id, owner, Audit(owner));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.building_invitation WHERE updated_at > '2000-01-01 00:00:00+00'")!);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.account_provisioning_request WHERE updated_at > '2000-01-01 00:00:00+00'")!);
    }

    [Fact]
    public void AuditFailureRollsBackInvitationAndAcceptance()
    {
        var (store, building, owner) = Setup();
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_audit_event() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$;
            CREATE TRIGGER test_reject_audit BEFORE INSERT ON control.audit_event
            FOR EACH ROW EXECUTE FUNCTION control.test_reject_audit_event();
            """);
        Assert.Throws<PostgresException>(() => Create(store, building, owner, "a@example.com"));
        Assert.Empty(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute("DROP TRIGGER test_reject_audit ON control.audit_event");
        Create(store, building, owner, "a@example.com");
        var invitation = Assert.Single(store.ListForOwner(building, owner, 0, 100));
        ControlTestDatabase.Execute("""
            CREATE OR REPLACE FUNCTION control.test_reject_audit_event() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN
                IF NEW.action = 'building.member.created' THEN RAISE EXCEPTION 'test audit failure'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER test_reject_audit BEFORE INSERT ON control.audit_event
            FOR EACH ROW EXECUTE FUNCTION control.test_reject_audit_event();
            """);
        var user = Guid.NewGuid();
        Assert.Throws<PostgresException>(() => store.Respond(invitation.Id, user, invitation.Email, true, true, Audit(user)));
        Assert.Single(store.ListForOwner(building, owner, 0, 100));
        Assert.Null(new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, user));
    }

    [Theory]
    [InlineData("DROP TABLE control.account_provisioning_request")]
    [InlineData("DROP INDEX control.building_invitation_pending_email_idx")]
    [InlineData("ALTER TABLE control.building_invitation DISABLE TRIGGER accepted_invitation_requires_membership")]
    [InlineData("GRANT UPDATE (status) ON control.building_invitation TO control_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.respond_building_invitation(uuid,uuid,text,text,text,text) TO PUBLIC")]
    public void StartupRejectsIncompatibleInvitationSchemaWithoutReset(string change)
    {
        Setup();
        ControlTestDatabase.Execute(change);
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Throws<InvalidOperationException>(() => BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
    }

    private static (BuildingInvitationStore Store, Guid Building, Guid Owner) Setup()
    {
        ControlTestDatabase.ResetEmpty();
        var owner = Guid.NewGuid();
        var building = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Invitation test", null, null, owner, Audit(owner)).Creation!.Building.Id;
        ControlTestDatabase.Execute("DELETE FROM control.audit_event");
        return (new BuildingInvitationStore(ControlTestDatabase.ConnectionString), building, owner);
    }

    private static void Create(BuildingInvitationStore store, Guid building, Guid owner, string email, BuildingRole role = BuildingRole.Viewer) =>
        Assert.Equal(BuildingInvitationCreateStatus.Created, store.Create(building, owner, email, role, Audit(owner)));

    private static ControlAuditEvent Audit(Guid user) =>
        new(DateTimeOffset.UtcNow, user, "test-subject", "test", "building", null, "success", Guid.NewGuid().ToString("N"));

    private sealed class TestInvitationClient : IAccountInvitationClient
    {
        public List<string> Emails { get; } = [];
        public Exception? Error { get; init; }

        public Task ProvisionAsync(string email, CancellationToken cancellationToken)
        {
            Emails.Add(email);
            return Error is null ? Task.CompletedTask : Task.FromException(Error);
        }
    }
}
