using Devices.Security;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingInvitationPostgresTests
{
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
