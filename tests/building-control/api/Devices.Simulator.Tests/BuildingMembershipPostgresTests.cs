using System.Data;
using System.Text.Json;
using Devices.Security;
using Microsoft.Extensions.Configuration;
using Npgsql;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingMembershipPostgresTests
{
    [Fact]
    public void OwnerMemberPagesRecheckRoleAndSuppressDataAndTotalsAfterOwnershipLoss()
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var owner = (Guid)ControlTestDatabase.Scalar(
            $"SELECT user_account_id FROM control.building_member WHERE building_id = '{building}' AND role = 'owner'")!;
        var otherOwner = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, otherOwner, BuildingRole.Owner, Audit(owner)));
        var allowed = store.ListMembersForOwnerWithTotalCount(building, owner, 0, 1);
        Assert.Equal(BuildingRole.Owner, allowed.Role);
        Assert.Equal(2L, allowed.TotalCount);
        Assert.Single(allowed.Items);
        var pastEnd = store.ListMembersForOwnerWithTotalCount(building, owner, 100, 1);
        Assert.Equal(BuildingRole.Owner, pastEnd.Role);
        Assert.Equal(2L, pastEnd.TotalCount);
        Assert.Empty(pastEnd.Items);

        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetExistingRole(building, owner, BuildingRole.Viewer, Audit(otherOwner)));
        foreach (var offset in new[] { 0, 100 })
        {
            var denied = store.ListMembersForOwnerWithTotalCount(building, owner, offset, 1);
            Assert.Equal(BuildingRole.Viewer, denied.Role);
            Assert.Null(denied.TotalCount);
            Assert.Empty(denied.Items);
        }
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Remove(building, owner, Audit(otherOwner)));
        var removed = store.ListMembersForOwnerWithTotalCount(building, owner, 0, 1);
        Assert.Null(removed.Role);
        Assert.Null(removed.TotalCount);
        Assert.Empty(removed.Items);
        var missing = store.ListMembersForOwnerWithTotalCount(Guid.NewGuid(), otherOwner, 100, 1);
        Assert.Null(missing.Role);
        Assert.Null(missing.TotalCount);
        Assert.Empty(missing.Items);
    }

    [Fact]
    public void MemberPagesReturnExactBuildingTotalIncludingEmptyAndPastEndPages()
    {
        ControlTestDatabase.ResetEmpty();
        var owner = Guid.NewGuid();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var building = catalog.Create("Members", null, null, owner, Audit(owner)).Creation!.Building.Id;
        var otherBuilding = catalog.Create("Other", null, null, owner, Audit(owner)).Creation!.Building.Id;
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, Guid.NewGuid(), BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, Guid.NewGuid(), BuildingRole.Editor, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(otherBuilding, Guid.NewGuid(), BuildingRole.Operator, Audit(owner)));

        var all = store.ListMembers(building, 0, 100);
        Assert.Equal(3, all.Count);
        var first = store.ListMembersWithTotalCount(building, 0, 2);
        var last = store.ListMembersWithTotalCount(building, 2, 2);
        Assert.Equal(3L, first.TotalCount);
        Assert.Equal(all.Take(2), first.Items);
        Assert.Equal(3L, last.TotalCount);
        Assert.Equal(all.Skip(2), last.Items);
        var pastEnd = store.ListMembersWithTotalCount(building, 3, 2);
        Assert.Equal(3L, pastEnd.TotalCount);
        Assert.Empty(pastEnd.Items);
        var empty = store.ListMembersWithTotalCount(Guid.NewGuid(), 100, 2);
        Assert.Equal(0L, empty.TotalCount);
        Assert.Empty(empty.Items);
    }

    [Theory]
    [InlineData(-1, 50)]
    [InlineData(0, 0)]
    [InlineData(0, 101)]
    public void MemberCountPagesPreserveBoundedPaginationValidation(int offset, int limit)
    {
        var store = new BuildingMembershipStore("unused");
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            store.ListMembersWithTotalCount(Guid.NewGuid(), offset, limit));
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            store.ListMembers(Guid.NewGuid(), offset, limit));
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            store.ListMembersForOwnerWithTotalCount(Guid.NewGuid(), Guid.NewGuid(), offset, limit));
    }

    [Fact]
    public void EmptyInitializationAndFirstCreationAreAtomic()
    {
        ControlTestDatabase.ResetEmpty();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString
        }).Build();
        Assert.Empty(new BuildingRuntimeRegistry(configuration, catalog).All);
        var creator = Guid.NewGuid();
        var result = catalog.Create("First building", null, null, creator, Audit(creator));
        var id = result.Creation!.Building.Id;
        Assert.Equal(BuildingRole.Owner, new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(id, creator));
        Assert.Equal(2L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
        BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString);
        Assert.Single(catalog.ReadAll());
    }

    [Fact]
    public void CreatedBuildingsHaveIndependentBlankSavedAndActiveDesigns()
    {
        ControlTestDatabase.ResetEmpty();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var creator = Guid.NewGuid();
        var first = catalog.Create("First", null, null, creator, Audit(creator)).Creation!.Building;
        var firstBefore = new BuildingDesignStore(ControlTestDatabase.ConnectionString, first.Id).Read();
        var second = catalog.Create("Second", null, null, creator, Audit(creator)).Creation!.Building;
        var firstSnapshot = new BuildingDesignStore(ControlTestDatabase.ConnectionString, first.Id).Read();
        var secondSnapshot = new BuildingDesignStore(ControlTestDatabase.ConnectionString, second.Id).Read();

        foreach (var snapshot in new[] { firstSnapshot, secondSnapshot })
        {
            Assert.Equal(1, snapshot.EditRevision);
            Assert.Equal(1, snapshot.Saved.Revision);
            Assert.Equal(1, snapshot.Active.Revision);
            Assert.Equal(20m, snapshot.Saved.Width);
            Assert.Equal(20m, snapshot.Saved.Depth);
            var floor = Assert.Single(snapshot.Saved.Floors);
            Assert.Equal(1, floor.Number);
            Assert.StartsWith("floor-", floor.Id);
            Assert.StartsWith("controller-", floor.ControllerId);
            Assert.Equal(0m, floor.ControllerX);
            Assert.Equal(0m, floor.ControllerZ);
            Assert.Empty(floor.Rooms);
            Assert.Empty(floor.Walkways!);
            Assert.Empty(floor.Stairs!);
            Assert.Empty(BuildingDesignValidator.ValidateForSave(snapshot.Saved));
            Assert.Equal(JsonSerializer.Serialize(snapshot.Saved), JsonSerializer.Serialize(snapshot.Active));
        }

        Assert.Equal(JsonSerializer.Serialize(firstBefore.Saved), JsonSerializer.Serialize(firstSnapshot.Saved));
        Assert.NotEqual(firstSnapshot.Saved.Floors[0].Id, secondSnapshot.Saved.Floors[0].Id);
        Assert.NotEqual(firstSnapshot.Saved.Floors[0].ControllerId, secondSnapshot.Saved.Floors[0].ControllerId);
        Assert.Equal(BuildingRole.Owner, new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(first.Id, creator));
        Assert.Equal(1, Assert.Single(new BuildingMembershipStore(ControlTestDatabase.ConnectionString).ListForUser(creator),
            building => building.Id == first.Id).FloorCount);

        ControlTestDatabase.SeedTemplate(first.Id);
        var existing = new BuildingDesignStore(ControlTestDatabase.ConnectionString, first.Id).Read();
        catalog.Create("Third", null, null, creator, Audit(creator));
        var afterCreation = new BuildingDesignStore(ControlTestDatabase.ConnectionString, first.Id).Read();
        Assert.Equal(JsonSerializer.Serialize(existing.Saved), JsonSerializer.Serialize(afterCreation.Saved));
        Assert.Equal(JsonSerializer.Serialize(existing.Active), JsonSerializer.Serialize(afterCreation.Active));
    }

    [Fact]
    public void ListForUserReturnsOnlyMembershipsWithRoleAndBuildingDetails()
    {
        ControlTestDatabase.ResetEmpty();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var firstUser = Guid.NewGuid();
        var secondUser = Guid.NewGuid();
        var first = catalog.Create("Alpha", 12.5, -23.25, firstUser, Audit(firstUser)).Creation!.Building;
        var second = catalog.Create("Beta", null, null, secondUser, Audit(secondUser)).Creation!.Building;
        var memberships = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            memberships.SetRole(second.Id, firstUser, BuildingRole.Viewer, Audit(secondUser)));

        var visible = memberships.ListForUser(firstUser);
        Assert.Equal(2, visible.Count);
        Assert.Equal(new AuthorizedBuilding(first.Id, "Alpha", 12.5, -23.25, "owner", "1", 1), visible[0]);
        Assert.Equal(new AuthorizedBuilding(second.Id, "Beta", null, null, "viewer", "1", 1), visible[1]);
        Assert.Equal(new AuthorizedBuilding(second.Id, "Beta", null, null, "owner", "1", 1),
            Assert.Single(memberships.ListForUser(secondUser)));
        Assert.Empty(memberships.ListForUser(Guid.NewGuid()));
    }

    [Fact]
    public void ListForUserReportsActiveFloorsRatherThanUnactivatedSavedDesign()
    {
        ControlTestDatabase.ResetEmpty();
        var owner = Guid.NewGuid();
        var building = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Floor count", 51.8139, -8.3986, owner, Audit(owner)).Creation!.Building;
        var store = new BuildingDesignStore(ControlTestDatabase.ConnectionString, building.Id);
        var initial = store.Read();
        var template = BuildingDesignSeed.Create();
        var saved = store.Save(initial.EditRevision,
            template with { Floors = template.Floors.Take(3).ToArray() });
        Assert.Equal(BuildingDesignStoreStatus.Success, saved.Status);
        var memberships = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(1, Assert.Single(memberships.ListForUser(owner)).FloorCount);

        Assert.Equal(BuildingDesignStoreStatus.Success, store.ActivateSaved(saved.Snapshot.Saved.Revision).Status);
        Assert.Equal(3, Assert.Single(memberships.ListForUser(owner)).FloorCount);
        Assert.Empty(memberships.ListForUser(Guid.NewGuid()));
    }

    [Fact]
    public void DetailsUpdateRollsBackWhenAuditInsertFails()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(catalog.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar(
            "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var invalidAudit = Audit(owner) with { ActorSubject = "" };
        var auditCount = ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event");

        Assert.Throws<PostgresException>(() =>
            catalog.UpdateDetails(before.Id, owner, "Uncommitted", 0, 0, before.DetailsRevision, invalidAudit));

        Assert.Equal(before, Assert.Single(catalog.ReadAll()));
        Assert.Equal(auditCount, ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event"));
    }

    [Fact]
    public async Task ConcurrentDetailsUpdatesKeepRuntimeAndDatabaseInSync()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString
        }).Build();
        var runtime = Assert.Single(new BuildingRuntimeRegistry(configuration, catalog).All);
        var owner = (Guid)ControlTestDatabase.Scalar(
            "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<BuildingDetailsUpdateResult> Update(string name) => Task.Run(async () =>
        {
            await start.Task;
            return runtime.UpdateDetails(catalog, owner, name, 0, 0, 1, Audit(owner));
        });
        var first = Update("First");
        var second = Update("Second");
        start.SetResult();
        var results = await Task.WhenAll(first, second);
        Assert.Single(results, result => result.Status == BuildingDetailsUpdateStatus.Updated);
        Assert.Single(results, result => result.Status == BuildingDetailsUpdateStatus.Conflict);
        Assert.Equal(Assert.Single(catalog.ReadAll()), runtime.Catalog);
        Assert.Equal(2, runtime.Catalog.DetailsRevision);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.created'")!);
    }

    [Fact]
    public async Task ConcurrentCatalogWritersAreFencedByDatabaseLock()
    {
        ControlTestDatabase.Reset();
        var firstStore = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var secondStore = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(firstStore.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<BuildingDetailsUpdateResult> Update(BuildingCatalogStore store, string name) => Task.Run(async () =>
        {
            await start.Task;
            return store.UpdateDetails(before.Id, owner, name, null, null, before.DetailsRevision,
                Audit(owner) with { Action = "building.details.updated" });
        });
        var first = Update(firstStore, "First");
        var second = Update(secondStore, "Second");
        start.SetResult();
        var results = await Task.WhenAll(first, second);
        var winner = Assert.Single(results, result => result.Status == BuildingDetailsUpdateStatus.Updated);
        Assert.Single(results, result => result.Status == BuildingDetailsUpdateStatus.Conflict);
        Assert.Equal(winner.Building, Assert.Single(firstStore.ReadAll()));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void DetailsFenceRejectsEitherLateWrite(bool correctionFirst)
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(catalog.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var designs = new BuildingDesignStore(ControlTestDatabase.ConnectionString, before.Id);
        var initialDesign = designs.Read();
        Assert.Equal(BuildingDesignStoreStatus.Success,
            designs.Save(initialDesign.EditRevision, initialDesign.Saved with { Width = 25 }).Status);
        Assert.Equal(before.DetailsRevision, Assert.Single(catalog.ReadAll()).DetailsRevision);
        var designRevision = ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building");
        var first = correctionFirst ? "Correction" : "Original";
        var late = correctionFirst ? "Original" : "Correction";
        var audit = Audit(owner) with { Action = "building.details.updated" };
        var winner = catalog.UpdateDetails(before.Id, owner, first, 0, 0, before.DetailsRevision, audit);
        var loser = catalog.UpdateDetails(before.Id, owner, late, 0, 0, before.DetailsRevision, audit);
        Assert.Equal(BuildingDetailsUpdateStatus.Updated, winner.Status);
        Assert.Equal(before.DetailsRevision + 1, winner.Building!.DetailsRevision);
        Assert.Equal(BuildingDetailsUpdateStatus.Conflict, loser.Status);
        Assert.Equal(first, Assert.Single(catalog.ReadAll()).Name);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
        Assert.Equal(designRevision, ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ReconcileFencesLatePutOrReturnsItsCommittedDetails(bool reconcileFirst)
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(catalog.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var updateAudit = Audit(owner) with { Action = "building.details.updated" };
        var reconcileAudit = Audit(owner) with { Action = "building.details.reconciled" };
        var designRevision = ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building");
        BuildingDetailsUpdateResult put;
        BuildingDetailsUpdateResult reconcile;
        if (reconcileFirst)
        {
            reconcile = catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision, reconcileAudit);
            put = catalog.UpdateDetails(before.Id, owner, "Late", 12, 34, before.DetailsRevision, updateAudit);
        }
        else
        {
            put = catalog.UpdateDetails(before.Id, owner, "Late", 12, 34, before.DetailsRevision, updateAudit);
            reconcile = catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision, reconcileAudit);
        }
        Assert.Equal(BuildingDetailsUpdateStatus.Updated, reconcile.Status);
        Assert.Equal(reconcileFirst ? BuildingDetailsUpdateStatus.Conflict : BuildingDetailsUpdateStatus.Updated, put.Status);
        Assert.Equal(reconcileFirst ? before.Name : "Late", reconcile.Building!.Name);
        Assert.Equal(before.DetailsRevision + 1, reconcile.Building.DetailsRevision);
        Assert.Equal(reconcile.Building, Assert.Single(catalog.ReadAll()));
        var repeat = catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision, reconcileAudit);
        Assert.Equal(reconcile.Building, repeat.Building);
        Assert.Equal(reconcileFirst ? 1L : 0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled'")!);
        Assert.Equal(reconcileFirst ? 0L : 1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
        Assert.Equal(designRevision, ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building"));
    }

    [Fact]
    public void ReconcileRollsBackFenceWhenAuditFails()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(catalog.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        Assert.Throws<PostgresException>(() => catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision,
            Audit(owner) with { ActorSubject = "" }));
        Assert.Equal(before, Assert.Single(catalog.ReadAll()));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public void ReconcileRejectsFutureRevisionWithoutChangingStateOrAuditing()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var before = Assert.Single(catalog.ReadAll());
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var audit = Audit(owner) with { Action = "building.details.reconciled" };
        Assert.Equal(BuildingDetailsUpdateStatus.Conflict,
            catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision + 1, audit).Status);
        Assert.Equal(BuildingDetailsUpdateStatus.Conflict,
            catalog.ReconcileDetails(before.Id, owner, before.DetailsRevision + 1, audit).Status);
        Assert.Equal(BuildingDetailsUpdateStatus.Conflict,
            catalog.UpdateDetails(before.Id, owner, "Future", null, null, before.DetailsRevision + 1, audit).Status);
        Assert.Equal(before, Assert.Single(catalog.ReadAll()));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public void ReconcileRefreshesRuntimeForChangedAndUnchangedRevision()
    {
        ControlTestDatabase.Reset();
        var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ConnectionStrings:Control"] = ControlTestDatabase.ConnectionString
        }).Build();
        var runtime = Assert.Single(new BuildingRuntimeRegistry(configuration, catalog).All);
        var before = runtime.Catalog;
        var owner = (Guid)ControlTestDatabase.Scalar("SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var external = catalog.UpdateDetails(before.Id, owner, "External", 12, 34, before.DetailsRevision, Audit(owner));
        Assert.Equal(BuildingDetailsUpdateStatus.Updated, external.Status);
        var observed = runtime.ReconcileDetails(catalog, owner, before.DetailsRevision, Audit(owner));
        Assert.Equal(external.Building, observed.Building);
        Assert.Equal(observed.Building, runtime.Catalog);
        var fenced = runtime.ReconcileDetails(catalog, owner, observed.Building!.DetailsRevision, Audit(owner));
        Assert.Equal(observed.Building.DetailsRevision + 1, fenced.Building!.DetailsRevision);
        Assert.Equal(fenced.Building, runtime.Catalog);
        Assert.Equal(fenced.Building, Assert.Single(catalog.ReadAll()));
    }

    [Fact]
    public void MissingMembershipSchemaFailsWithoutChangingOldData()
    {
        ControlTestDatabase.Reset();
        var id = (Guid)ControlTestDatabase.Scalar("SELECT id FROM control.building LIMIT 1")!;
        ControlTestDatabase.Execute("DROP TABLE control.building_member CASCADE");
        Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Equal(id, ControlTestDatabase.Scalar("SELECT id FROM control.building LIMIT 1"));
    }

    [Fact]
    public void StartupRejectsDisabledOwnerBackstop()
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("ALTER TABLE control.building_member DISABLE TRIGGER building_member_requires_owner");
        var error = Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Contains("owner constraints", error.Message);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
    }

    [Theory]
    [InlineData("""
        DROP TRIGGER building_member_requires_owner ON control.building_member;
        CREATE CONSTRAINT TRIGGER building_member_requires_owner AFTER INSERT OR UPDATE ON control.building_member
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION control.check_building_owner()
        """)]
    [InlineData("""
        DROP TRIGGER building_member_requires_owner ON control.building_member;
        CREATE CONSTRAINT TRIGGER building_member_requires_owner AFTER INSERT OR UPDATE OR DELETE ON control.building_member
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION control.lock_membership_buildings()
        """)]
    [InlineData("""
        DROP TRIGGER building_member_lock ON control.building_member;
        CREATE TRIGGER building_member_lock BEFORE UPDATE OR DELETE ON control.building_member
        FOR EACH ROW EXECUTE FUNCTION control.lock_membership_buildings()
        """)]
    [InlineData("""
        DROP TRIGGER building_requires_owner ON control.building;
        CREATE CONSTRAINT TRIGGER building_requires_owner AFTER UPDATE ON control.building
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION control.check_building_owner()
        """)]
    [InlineData("""
        CREATE OR REPLACE FUNCTION control.check_building_owner() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
        """)]
    [InlineData("ALTER FUNCTION control.check_building_owner() SET search_path = public, pg_catalog")]
    [InlineData("ALTER FUNCTION control.change_building_membership(uuid, uuid, text, uuid, text, text) STRICT")]
    [InlineData("ALTER FUNCTION control.change_building_membership(uuid, uuid, text, uuid, text, text) IMMUTABLE")]
    [InlineData("""
        ALTER TABLE control.building_member DROP CONSTRAINT building_member_role_check;
        ALTER TABLE control.building_member ADD CONSTRAINT building_member_role_check CHECK (length(role) > 0)
        """)]
    [InlineData("ALTER TABLE control.building_member DROP CONSTRAINT building_member_building_id_user_account_id_key")]
    [InlineData("ALTER TABLE control.building_member DROP CONSTRAINT building_member_building_id_fkey")]
    [InlineData("GRANT UPDATE ON control.building_member TO control_app")]
    [InlineData("GRANT UPDATE (role) ON control.building_member TO control_app")]
    [InlineData("GRANT INSERT (role) ON control.building_member TO control_app")]
    [InlineData("GRANT REFERENCES (role) ON control.building_member TO control_app")]
    [InlineData("GRANT UPDATE (role) ON control.building_member TO PUBLIC")]
    [InlineData("GRANT TRUNCATE ON control.building_member TO control_app")]
    [InlineData("GRANT DELETE ON control.audit_event TO control_app")]
    [InlineData("GRANT UPDATE (actor_user_id) ON control.audit_event TO control_app")]
    [InlineData("GRANT UPDATE (membership_new_role) ON control.audit_event TO control_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.change_building_membership(uuid, uuid, text, uuid, text, text) TO PUBLIC")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.apply_building_membership(uuid, uuid, text, uuid, text, text) TO control_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.apply_building_membership(uuid, uuid, text, uuid, text, text) TO PUBLIC")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.bootstrap_building_membership(uuid, uuid, text, text) TO PUBLIC")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.leave_building_membership(uuid, uuid, boolean, text, text) TO PUBLIC")]
    [InlineData("ALTER FUNCTION control.apply_building_membership(uuid, uuid, text, uuid, text, text) IMMUTABLE")]
    public void StartupRejectsIncompatibleMembershipSecurityObjects(string change)
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute(change);
        Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.ValidateDatabase(ControlTestDatabase.ConnectionString));
        Assert.Throws<InvalidOperationException>(() =>
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
    }

    [Theory]
    [InlineData("GRANT UPDATE (role) ON control.building_member TO telemetry_app")]
    [InlineData("GRANT INSERT (role) ON control.building_member TO telemetry_app")]
    [InlineData("GRANT REFERENCES (role) ON control.building_member TO telemetry_app")]
    [InlineData("GRANT UPDATE (actor_subject) ON control.audit_event TO telemetry_app")]
    [InlineData("GRANT EXECUTE ON FUNCTION control.apply_building_membership(uuid, uuid, text, uuid, text, text) TO telemetry_app")]
    public void StartupRejectsColumnPrivilegesOnActualRuntimeRole(string grant)
    {
        ControlTestDatabase.Reset();
        ControlTestDatabase.Execute("""
            GRANT USAGE ON SCHEMA control TO telemetry_app;
            GRANT SELECT ON ALL TABLES IN SCHEMA control TO telemetry_app;
            """);
        try
        {
            ControlTestDatabase.Execute(grant);
            BuildingDesignStore.InitializeDatabase(ControlTestDatabase.InitializationConnectionString);
            var error = Assert.Throws<InvalidOperationException>(() =>
                BuildingDesignStore.ValidateDatabase(SimulatorTelemetryTestDatabase.ConnectionString));
            Assert.Contains("unsafe membership or audit privileges", error.Message);
        }
        finally
        {
            ControlTestDatabase.Execute("REVOKE USAGE ON SCHEMA control FROM telemetry_app");
        }
    }

    [Fact]
    public void ConstraintsAndTimestampsEnforceMembershipRules()
    {
        ControlTestDatabase.Reset();
        using var connection = OpenMigration();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var user = Guid.NewGuid();
        using (var insert = Command(connection, """
            INSERT INTO control.building_member (building_id, user_account_id, role)
            VALUES (@building, @user, 'viewer') RETURNING id
            """, building, user))
        {
            var id = (Guid)insert.ExecuteScalar()!;
            Assert.Equal(7, id.ToString("N")[12] - '0');
        }
        Assert.Equal(PostgresErrorCodes.UniqueViolation, Assert.Throws<PostgresException>(() =>
            Command(connection, """
                INSERT INTO control.building_member (building_id, user_account_id, role)
                VALUES (@building, @user, 'editor')
                """, building, user).ExecuteNonQuery()).SqlState);
        Assert.Equal(PostgresErrorCodes.CheckViolation, Assert.Throws<PostgresException>(() =>
            Command(connection, """
                INSERT INTO control.building_member (building_id, user_account_id, role)
                VALUES (@building, @user, 'invalid')
                """, building, Guid.NewGuid()).ExecuteNonQuery()).SqlState);
        ControlTestDatabase.Execute("ALTER TABLE control.building_member DISABLE TRIGGER building_member_updated_at");
        try
        {
            ControlTestDatabase.Execute("""
                UPDATE control.building_member SET updated_at = '2000-01-01'
                WHERE role = 'viewer'
                """);
        }
        finally
        {
            ControlTestDatabase.Execute("ALTER TABLE control.building_member ENABLE TRIGGER building_member_updated_at");
        }
        using var update = Command(connection, """
            UPDATE control.building_member SET role = 'operator'
            WHERE building_id = @building AND user_account_id = @user
            RETURNING created_at IS NOT NULL AND updated_at > '2000-01-01'::timestamptz
            """, building, user);
        Assert.True((bool)update.ExecuteScalar()!);
    }

    [Fact]
    public void DeferredDatabaseBackstopRejectsOwnerlessBuildingsAndMembershipChanges()
    {
        ControlTestDatabase.Reset();
        using var connection = OpenMigration();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        using (var transaction = connection.BeginTransaction())
        {
            using var delete = connection.CreateCommand();
            delete.Transaction = transaction;
            delete.CommandText = "DELETE FROM control.building_member WHERE building_id = @building";
            delete.Parameters.AddWithValue("building", building);
            delete.ExecuteNonQuery();
            Assert.Equal(PostgresErrorCodes.CheckViolation,
                Assert.Throws<PostgresException>(() => transaction.Commit()).SqlState);
        }
        using (var transaction = connection.BeginTransaction())
        {
            var id = Guid.NewGuid();
            var design = Guid.NewGuid();
            using var insert = connection.CreateCommand();
            insert.Transaction = transaction;
            insert.CommandText = """
                INSERT INTO control.building (id, name, saved_design_id, active_design_id, edit_revision)
                VALUES (@id, 'ownerless', @design, @design, 1);
                INSERT INTO control.building_design (id, building_id, design, revision)
                VALUES (@design, @id, '{}'::jsonb, 1);
                """;
            insert.Parameters.AddWithValue("id", id);
            insert.Parameters.AddWithValue("design", design);
            insert.ExecuteNonQuery();
            Assert.Equal(PostgresErrorCodes.CheckViolation,
                Assert.Throws<PostgresException>(() => transaction.Commit()).SqlState);
        }
        Assert.Equal(1L, (long)Scalar(connection, "SELECT count(*) FROM control.building")!);
        Assert.Equal(1L, (long)Scalar(connection, "SELECT count(*) FROM control.building_member WHERE role = 'owner'")!);
    }

    [Fact]
    public void FailedMembershipAuditRollsBackCreation()
    {
        ControlTestDatabase.ResetEmpty();
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_membership_audit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.action = 'building.member.created' THEN RAISE EXCEPTION 'test rejection'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER reject_membership_audit BEFORE INSERT ON control.audit_event
                FOR EACH ROW EXECUTE FUNCTION control.test_reject_membership_audit();
            """);
        try
        {
            var user = Guid.NewGuid();
            var catalog = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3);
            Assert.Throws<PostgresException>(() => catalog.Create("Failed", null, null, user, Audit(user)));
            Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
            Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building_design")!);
            Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building_member")!);
            Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
        }
        finally
        {
            ControlTestDatabase.Execute("""
                DROP TRIGGER reject_membership_audit ON control.audit_event;
                DROP FUNCTION control.test_reject_membership_audit();
                """);
        }
    }

    [Theory]
    [InlineData("create")]
    [InlineData("promote")]
    [InlineData("demote")]
    [InlineData("remove")]
    public void AuditFailureRollsBackMembershipChanges(string operation)
    {
        ControlTestDatabase.Reset();
        using var connection = Open();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var owner = (Guid)Scalar(connection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var user = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        if (operation != "create")
            Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, user,
                operation == "demote" ? BuildingRole.Editor : BuildingRole.Viewer, Audit(owner)));
        var auditCount = (long)Scalar(connection, "SELECT count(*) FROM control.audit_event")!;

        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_membership_audit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF NEW.target_type = 'building_member' THEN RAISE EXCEPTION 'test rejection'; END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER reject_membership_audit BEFORE INSERT ON control.audit_event
                FOR EACH ROW EXECUTE FUNCTION control.test_reject_membership_audit()
            """);
        try
        {
            Assert.Throws<PostgresException>(() =>
            {
                if (operation == "remove") store.Remove(building, user, Audit(owner));
                else store.SetRole(building, user,
                    operation == "demote" ? BuildingRole.Viewer : BuildingRole.Editor, Audit(owner));
            });
            Assert.Equal(operation == "create" ? (BuildingRole?)null :
                operation == "demote" ? BuildingRole.Editor : BuildingRole.Viewer, store.FindRole(building, user));
            Assert.Equal(auditCount, (long)Scalar(connection, "SELECT count(*) FROM control.audit_event")!);
        }
        finally
        {
            ControlTestDatabase.Execute("""
                DROP TRIGGER reject_membership_audit ON control.audit_event;
                DROP FUNCTION control.test_reject_membership_audit();
                """);
        }
    }

    [Fact]
    public void RuntimeRoleCannotBypassMembershipAudit()
    {
        ControlTestDatabase.Reset();
        using var connection = Open();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var owner = (Guid)Scalar(connection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        Assert.False((bool)Scalar(connection,
            "SELECT has_table_privilege(current_user, 'control.building_member', 'INSERT,UPDATE,DELETE')")!);
        using var directInsert = Command(connection, """
            INSERT INTO control.building_member (building_id, user_account_id, role)
            VALUES (@building, @user, 'viewer')
            """, building, Guid.NewGuid());
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege,
            Assert.Throws<PostgresException>(() => directInsert.ExecuteNonQuery()).SqlState);
        using var directFunction = Command(connection, """
            SELECT control.apply_building_membership(@building, @user, 'owner', @user, 'test', 'test')
            """, building, Guid.NewGuid());
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege,
            Assert.Throws<PostgresException>(() => directFunction.ExecuteScalar()).SqlState);
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(PostgresErrorCodes.InvalidParameterValue, Assert.Throws<PostgresException>(() =>
            store.SetRole(building, Guid.NewGuid(), BuildingRole.Viewer, Audit(owner) with { ActorUserId = null })).SqlState);
        Assert.Equal(0L, (long)Scalar(connection, "SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public void RoleChangesAndRemovalEnforceLastOwnerAndAuditChanges()
    {
        ControlTestDatabase.Reset();
        using var connection = Open();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var owner = (Guid)Scalar(connection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var user = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.LastOwner, store.SetRole(building, owner, BuildingRole.Editor, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.LastOwner, store.Remove(building, owner, Audit(owner)));
        foreach (var role in new[] { BuildingRole.Viewer, BuildingRole.Operator, BuildingRole.Editor, BuildingRole.Owner })
        {
            Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, user, role, Audit(owner)));
            Assert.Equal(role, store.FindRole(building, user));
        }
        Assert.Equal(BuildingMembershipChangeStatus.Unchanged, store.SetRole(building, user, BuildingRole.Owner, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, user, BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, user, BuildingRole.Owner, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Remove(building, owner, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized, store.Remove(building, owner, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.MemberNotFound, store.Remove(building, owner, Audit(user)));
        Assert.Equal(BuildingMembershipChangeStatus.BuildingNotFound, store.Remove(Guid.NewGuid(), owner, Audit(owner)));
        Assert.Equal(7L, (long)Scalar(connection, "SELECT count(*) FROM control.audit_event")!);
        using var audit = Command(connection, """
            SELECT count(*) FROM control.audit_event
            WHERE action = 'building.member.role_changed'
              AND target_id = 'buildings/' || @building::text || '/members/' || @user::text
              AND actor_user_id = @actor AND actor_subject = 'test-subject'
              AND ((membership_old_role = 'editor' AND membership_new_role = 'owner')
                OR (membership_old_role = 'owner' AND membership_new_role = 'viewer'))
            """, building, user);
        audit.Parameters.AddWithValue("actor", owner);
        Assert.Equal(2L, (long)audit.ExecuteScalar()!);
    }

    [Theory]
    [InlineData(false, "promote")]
    [InlineData(true, "promote")]
    [InlineData(false, "remove")]
    [InlineData(true, "remove")]
    [InlineData(false, "create")]
    [InlineData(true, "create")]
    public async Task RevokedOwnerCannotMutateMembershipAfterWaitingForBuildingLock(bool removeActor, string operation)
    {
        ControlTestDatabase.Reset();
        using var blocker = OpenMigration();
        var building = (Guid)Scalar(blocker, "SELECT id FROM control.building LIMIT 1")!;
        var actor = (Guid)Scalar(blocker, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var remainingOwner = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, remainingOwner, BuildingRole.Owner, Audit(actor)));
        Assert.Equal(BuildingRole.Owner, store.FindRole(building, actor));
        var auditCount = (long)Scalar(blocker, "SELECT count(*) FROM control.audit_event")!;
        using var transaction = blocker.BeginTransaction();
        using (var revoke = Command(blocker, removeActor
            ? "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @user"
            : "UPDATE control.building_member SET role = 'viewer' WHERE building_id = @building AND user_account_id = @user",
            building, actor))
            revoke.ExecuteNonQuery();
        var newMember = Guid.NewGuid();
        var pending = Task.Run(() => operation switch
        {
            "promote" => store.SetRole(building, actor, BuildingRole.Owner, Audit(actor)),
            "remove" => store.Remove(building, remainingOwner, Audit(actor)),
            _ => store.SetRole(building, newMember, BuildingRole.Owner, Audit(actor))
        });
        try
        {
            await WaitForBlockedMembershipChange(blocker.ProcessID);
        }
        finally
        {
            transaction.Commit();
        }
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized, await pending);
        Assert.Equal(removeActor ? null : BuildingRole.Viewer, store.FindRole(building, actor));
        Assert.Equal(BuildingRole.Owner, store.FindRole(building, remainingOwner));
        Assert.Null(store.FindRole(building, newMember));
        Assert.Equal(auditCount, (long)Scalar(blocker, "SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public void SeparateSelfLeaveChecksCurrentRoleMfaAndCannotBypassLastOwner()
    {
        ControlTestDatabase.Reset();
        using var connection = Open();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var owner = (Guid)Scalar(connection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var member = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, member, BuildingRole.Viewer, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized, store.Remove(building, owner, Audit(member)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Leave(building, false, Audit(member)));
        Assert.Equal(BuildingMembershipChangeStatus.NotAuthorized, store.Leave(building, false, Audit(member)));
        Assert.Equal(BuildingMembershipChangeStatus.MfaRequired, store.Leave(building, false, Audit(owner)));
        Assert.Equal(BuildingMembershipChangeStatus.LastOwner, store.Leave(building, true, Audit(owner)));
        Assert.Equal(BuildingRole.Owner, store.FindRole(building, owner));
    }

    [Fact]
    public void CreatorBootstrapCannotRestoreAFormerOwnersMembership()
    {
        ControlTestDatabase.ResetEmpty();
        var creator = Guid.NewGuid();
        var building = new BuildingCatalogStore(ControlTestDatabase.ConnectionString, 3)
            .Create("Bootstrap", null, null, creator, Audit(creator)).Creation!.Building.Id;
        var otherOwner = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(building, otherOwner, BuildingRole.Owner, Audit(creator)));
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.Leave(building, true, Audit(creator)));
        using var connection = Open();
        using var command = Command(connection, """
            SELECT control.bootstrap_building_membership(@building, @user, 'test', 'test')
            """, building, creator);
        Assert.Equal("not_authorized", command.ExecuteScalar());
        Assert.Null(store.FindRole(building, creator));
        Assert.Equal(BuildingRole.Owner, store.FindRole(building, otherOwner));
    }

    internal static async Task WaitForBlockedMembershipChange(int blockerPid)
    {
        using var connection = OpenMigration();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using var command = connection.CreateCommand();
        // pg_stat_activity wait details are redacted for other roles; lock ownership is visible.
        command.CommandText = """
            SELECT EXISTS (
                SELECT 1 FROM pg_locks
                WHERE NOT granted AND @blocker = ANY(pg_blocking_pids(pid)))
            """;
        command.Parameters.AddWithValue("blocker", blockerPid);
        while (!(bool)(await command.ExecuteScalarAsync(timeout.Token))!)
            await Task.Yield();
    }

    [Fact]
    public async Task ConcurrentOwnerRemovalLeavesAnOwnerAndAuditsOnlyTheSuccessfulChange()
    {
        ControlTestDatabase.Reset();
        using var connection = Open();
        var building = (Guid)Scalar(connection, "SELECT id FROM control.building LIMIT 1")!;
        var first = (Guid)Scalar(connection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var second = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, second, BuildingRole.Owner, Audit(first)));
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<BuildingMembershipChangeStatus> Remove(Guid user) => Task.Run(async () =>
        {
            await gate.Task;
            return store.Remove(building, user, Audit(user));
        });
        var a = Remove(first);
        var b = Remove(second);
        gate.SetResult();
        var results = await Task.WhenAll(a, b);
        Assert.Single(results, result => result == BuildingMembershipChangeStatus.Changed);
        Assert.Single(results, result => result == BuildingMembershipChangeStatus.LastOwner);
        Assert.Equal(1L, (long)Scalar(connection, "SELECT count(*) FROM control.building_member WHERE role = 'owner'")!);
        Assert.Equal(1L, (long)Scalar(connection,
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.member.removed'")!);
    }

    [Fact]
    public void SnapshotIsolationCannotRemoveTwoOwnersUsingDirectSql()
    {
        ControlTestDatabase.Reset();
        using var firstConnection = OpenMigration();
        using var secondConnection = OpenMigration();
        var building = (Guid)Scalar(firstConnection, "SELECT id FROM control.building LIMIT 1")!;
        var first = (Guid)Scalar(firstConnection, "SELECT user_account_id FROM control.building_member WHERE role = 'owner'")!;
        var second = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed, store.SetRole(building, second, BuildingRole.Owner, Audit(first)));

        using var firstTransaction = firstConnection.BeginTransaction(IsolationLevel.RepeatableRead);
        using var secondTransaction = secondConnection.BeginTransaction(IsolationLevel.RepeatableRead);
        _ = Scalar(secondConnection, "SELECT count(*) FROM control.building_member");
        using (var delete = Command(firstConnection,
            "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @user", building, first))
            delete.ExecuteNonQuery();
        firstTransaction.Commit();
        using var concurrentDelete = Command(secondConnection,
            "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @user", building, second);
        Assert.Equal(PostgresErrorCodes.SerializationFailure,
            Assert.Throws<PostgresException>(() => concurrentDelete.ExecuteNonQuery()).SqlState);
        secondTransaction.Rollback();
    }

    private static ControlAuditEvent Audit(Guid user) =>
        new(DateTimeOffset.UtcNow, user, "test-subject", "building.created", "building", null, "success", Guid.NewGuid().ToString("N"));

    private static NpgsqlConnection Open()
    {
        var connection = new NpgsqlConnection(ControlTestDatabase.ConnectionString);
        connection.Open();
        return connection;
    }

    private static NpgsqlConnection OpenMigration()
    {
        var connection = new NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        connection.Open();
        return connection;
    }

    private static object? Scalar(NpgsqlConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private static NpgsqlCommand Command(NpgsqlConnection connection, string sql, Guid building, Guid user)
    {
        var command = connection.CreateCommand();
        command.CommandText = sql;
        command.Parameters.AddWithValue("building", building);
        command.Parameters.AddWithValue("user", user);
        return command;
    }
}
