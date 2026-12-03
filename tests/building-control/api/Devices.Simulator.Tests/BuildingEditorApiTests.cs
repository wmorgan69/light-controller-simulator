using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using Devices.Security;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingEditorApiTests
{
    [Theory]
    [InlineData(false, 0)]
    [InlineData(false, 100)]
    [InlineData(true, 0)]
    [InlineData(true, 100)]
    public async Task MemberListSuppressesDataAndCountWhenOwnerChangesAfterMiddlewareLookup(bool remove, int offset)
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var actor = GetOwnerId(building);
        var remainingOwner = AddMember(building, BuildingRole.Owner);
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        var audit = new ControlAuditEvent(DateTimeOffset.UtcNow, remainingOwner, "test-subject",
            "building.member.changed", "building_member", null, "success", Guid.NewGuid().ToString("N"));
        var resolver = new OwnershipChangingAccessResolver(store, () =>
            Assert.Equal(BuildingMembershipChangeStatus.Changed, remove
                ? store.Remove(building, actor, audit)
                : store.SetExistingRole(building, actor, BuildingRole.Viewer, audit)));
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Services.AddAuthorization();
        builder.Services.AddSingleton(store);
        builder.Services.AddSingleton<IBuildingAccessResolver>(resolver);
        builder.Services.AddSingleton(new BuildingAuthorizationOptions(false, false));
        await using var app = builder.Build();
        app.UseRouting();
        app.Use(async (context, next) =>
        {
            context.User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("sub", "test-user"),
                    new Claim(PermissionAuthorization.UserAccountIdClaim, actor.ToString("D")),
                    new Claim("amr", "mfa")], "test"));
            await next(context);
        });
        app.UseAuthorization();
        app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
        app.MapBuildingMembershipEndpoints();
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        using var client = new HttpClient { BaseAddress = new Uri(address) };

        using var response = await client.GetAsync($"{BuildingPath(building, "members")}?offset={offset}&limit=1");

        Assert.Equal(BuildingRole.Owner, resolver.LookedUpRole);
        Assert.Equal(remove ? HttpStatusCode.NotFound : HttpStatusCode.Forbidden, response.StatusCode);
        Assert.False(response.Headers.Contains("X-Total-Count"));
        var body = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain(actor.ToString("D"), body);
        Assert.DoesNotContain(remainingOwner.ToString("D"), body);
    }

    [Theory]
    [InlineData("members")]
    [InlineData("invitations")]
    public async Task OwnerListsKeepArrayBodiesAndReturnExactTotalHeadersForBoundedPages(string resource)
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(building);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = BuildingPath(building, resource);
        if (resource == "members")
        {
            AddMember(building, BuildingRole.Viewer);
            AddMember(building, BuildingRole.Editor);
        }
        else
        {
            using var empty = await owner.GetAsync(path);
            Assert.Equal(HttpStatusCode.OK, empty.StatusCode);
            Assert.Equal("0", Assert.Single(empty.Headers.GetValues("X-Total-Count")));
            Assert.Empty((await empty.Content.ReadFromJsonAsync<BuildingInvitation[]>())!);
            using var emptyPastEnd = await owner.GetAsync($"{path}?offset=100&limit=2");
            Assert.Equal(HttpStatusCode.OK, emptyPastEnd.StatusCode);
            Assert.Equal("0", Assert.Single(emptyPastEnd.Headers.GetValues("X-Total-Count")));
            Assert.Empty((await emptyPastEnd.Content.ReadFromJsonAsync<BuildingInvitation[]>())!);
            foreach (var email in new[] { "first@example.test", "second@example.test", "third@example.test" })
            {
                using var created = await owner.PostAsJsonAsync(path, new { email, role = "viewer" });
                Assert.Equal(HttpStatusCode.Accepted, created.StatusCode);
            }
        }

        using var allResponse = await owner.GetAsync(path);
        Assert.Equal(HttpStatusCode.OK, allResponse.StatusCode);
        Assert.Equal("3", Assert.Single(allResponse.Headers.GetValues("X-Total-Count")));
        using var all = JsonDocument.Parse(await allResponse.Content.ReadAsStringAsync());
        Assert.Equal(JsonValueKind.Array, all.RootElement.ValueKind);
        Assert.Equal(3, all.RootElement.GetArrayLength());
        foreach (var (query, offset, length) in new[]
                 {
                     ("?offset=0&limit=2", 0, 2), ("?offset=2&limit=2", 2, 1),
                     ("?offset=3&limit=2", 3, 0), ("?offset=100&limit=2", 100, 0),
                     ("?offset=-1&limit=0", 0, 1), ("?limit=101", 0, 3)
                 })
        {
            using var response = await owner.GetAsync(path + query);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("3", Assert.Single(response.Headers.GetValues("X-Total-Count")));
            using var page = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.Equal(JsonValueKind.Array, page.RootElement.ValueKind);
            Assert.Equal(length, page.RootElement.GetArrayLength());
            for (var index = 0; index < length; index++)
                Assert.Equal(all.RootElement[offset + index].GetRawText(), page.RootElement[index].GetRawText());
        }
        using var invalid = await owner.GetAsync($"{path}?offset=invalid");
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        Assert.False(invalid.Headers.Contains("X-Total-Count"));
        if (resource == "members")
            Assert.Equal(3, (await owner.GetFromJsonAsync<BuildingMember[]>(path))!.Length);
        else
            Assert.Equal(3, (await owner.GetFromJsonAsync<BuildingInvitation[]>(path))!.Length);
    }

    [Theory]
    [InlineData("members")]
    [InlineData("invitations")]
    public async Task DeniedOwnerListsNeverExposeTotalHeaders(string resource)
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(building);
        var editorId = AddMember(building, BuildingRole.Editor);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = BuildingPath(building, resource);
        if (resource == "invitations")
        {
            using var created = await owner.PostAsJsonAsync(path,
                new { email = "pending@example.test", role = "viewer" });
            Assert.Equal(HttpStatusCode.Accepted, created.StatusCode);
        }
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: ownerId));
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        using var anonymous = new HttpClient { BaseAddress = server.Address };
        foreach (var (client, status) in new[]
                 {
                     (noMfa, HttpStatusCode.Forbidden), (editor, HttpStatusCode.Forbidden),
                     (outsider, HttpStatusCode.NotFound), (machine, HttpStatusCode.Forbidden),
                     (anonymous, HttpStatusCode.Unauthorized)
                 })
        {
            using var response = await client.GetAsync($"{path}?offset=100&limit=2");
            Assert.Equal(status, response.StatusCode);
            Assert.False(response.Headers.Contains("X-Total-Count"));
        }
        using var missing = await owner.GetAsync(BuildingPath(Guid.NewGuid(), resource));
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.False(missing.Headers.Contains("X-Total-Count"));
    }

    [Fact]
    public async Task EmptyCatalogStartsAndReturnsNoBuildings()
    {
        ControlTestDatabase.ResetEmpty();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var client = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        var buildings = await client.GetFromJsonAsync<BuildingListItem[]>("/api/buildings");
        Assert.NotNull(buildings);
        Assert.Empty(buildings);
    }

    [Fact]
    public async Task BuildingListAndAccessExposeOnlyTheCallersMembershipAndRole()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var nonMember = CreateClient(server,
            issuer.CreateToken([], userAccountId: Guid.NewGuid()));

        var authorizedBuildings = JsonNode.Parse(await owner.GetStringAsync("/api/buildings"))!.AsArray();
        var listed = Assert.Single(authorizedBuildings);
        Assert.Equal(buildingId.ToString("D"), listed!["id"]!.GetValue<string>());
        Assert.Equal("owner", listed["role"]!.GetValue<string>());
        Assert.True(listed.AsObject().ContainsKey("latitude"));
        Assert.True(listed.AsObject().ContainsKey("longitude"));
        Assert.Equal("1", listed["detailsRevision"]!.GetValue<string>());
        Assert.Equal(4, listed["floorCount"]!.GetValue<int>());

        var access = JsonNode.Parse(await owner.GetStringAsync(BuildingPath(buildingId, "access")))!;
        Assert.Equal("owner", access["role"]!.GetValue<string>());
        Assert.Empty(JsonNode.Parse(await nonMember.GetStringAsync("/api/buildings"))!.AsArray());
        using var denied = await nonMember.GetAsync(BuildingPath(buildingId, "access"));
        Assert.Equal(HttpStatusCode.NotFound, denied.StatusCode);
    }

    [Fact]
    public async Task BuildingDetailsUpdateRequiresEditorMfaAndPersistsVisibleDetailsAndAudit()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        var editorId = AddMember(buildingId, BuildingRole.Editor);
        var viewerId = AddMember(buildingId, BuildingRole.Viewer);
        var originalRevision = ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building");
        var originalDesign = ControlTestDatabase.Scalar("SELECT active_design_id FROM control.building");
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: editorId));
        using var viewer = CreateClient(server, issuer.CreateToken([], userAccountId: viewerId));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        var path = $"/api/buildings/{buildingId:D}";
        var details = new { name = "  Renamed  ", latitude = 0.0, longitude = 0.0, detailsRevision = "1" };

        Assert.Equal(HttpStatusCode.Forbidden, (await noMfa.PutAsJsonAsync(path, details)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await viewer.PutAsJsonAsync(path, details)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await outsider.PutAsJsonAsync(path, details)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.PutAsJsonAsync(path, details)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await owner.PutAsJsonAsync($"/api/buildings/{Guid.NewGuid():D}", details)).StatusCode);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);

        using var response = await editor.PutAsJsonAsync(path, details);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(new BuildingCreatedResponse(buildingId, "Renamed", 0, 0, "2"),
            await response.Content.ReadFromJsonAsync<BuildingCreatedResponse>());
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
        Assert.Equal(new BuildingCreatedResponse(buildingId, "Renamed", 0, 0, "2"),
            await owner.GetFromJsonAsync<BuildingCreatedResponse>(path));
        var list = await owner.GetFromJsonAsync<AuthorizedBuilding[]>("/api/buildings");
        Assert.Equal(new AuthorizedBuilding(buildingId, "Renamed", 0, 0, "owner", "2", 4), Assert.Single(list!));
        Assert.Equal(originalRevision, ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building"));
        Assert.Equal(originalDesign, ControlTestDatabase.Scalar("SELECT active_design_id FROM control.building"));
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            $"SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated' AND actor_user_id = '{editorId:D}' AND target_type = 'building' AND target_id = '{buildingId:D}'")!);
        Assert.Equal(HttpStatusCode.OK, (await owner.PutAsJsonAsync(path,
            new { name = "Cleared", latitude = (double?)null, longitude = (double?)null, detailsRevision = "2" })).StatusCode);
        Assert.Equal(new BuildingCreatedResponse(buildingId, "Cleared", null, null, "3"),
            await owner.GetFromJsonAsync<BuildingCreatedResponse>(path));
    }

    [Fact]
    public async Task DetailsRevisionIsRequiredValidatedAndRejectsStaleWrites()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = $"/api/buildings/{buildingId:D}";
        foreach (var revision in new string?[] { null, "", "0", "-1", "+1", " 1", "1.0", "9223372036854775808" })
        {
            using var invalid = await owner.PutAsJsonAsync(path, new { name = "Invalid", detailsRevision = revision });
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        }
        using var missing = await owner.PutAsJsonAsync(path, new { name = "Missing" });
        Assert.Equal(HttpStatusCode.BadRequest, missing.StatusCode);
        using var numeric = await owner.PutAsJsonAsync(path, new { name = "Numeric", detailsRevision = 1 });
        Assert.Equal(HttpStatusCode.BadRequest, numeric.StatusCode);
        using var success = await owner.PutAsJsonAsync(path, new { name = "Winner", detailsRevision = "1" });
        Assert.Equal(HttpStatusCode.OK, success.StatusCode);
        using var stale = await owner.PutAsJsonAsync(path, new { name = "Late", detailsRevision = "1" });
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        var problem = JsonNode.Parse(await stale.Content.ReadAsStringAsync())!;
        Assert.Equal("urn:devices:problem:building-details-conflict", problem["type"]!.GetValue<string>());
        Assert.Equal("2", (await owner.GetFromJsonAsync<BuildingCreatedResponse>(path))!.DetailsRevision);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ReconcileReturnsCurrentDetailsAndFencesOriginalPut(bool reconcileFirst)
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = $"/api/buildings/{buildingId:D}";
        var reconcilePath = $"{path}/details/reconcile";
        var original = await owner.GetFromJsonAsync<BuildingCreatedResponse>(path);
        var put = new { name = "Late", latitude = 12, longitude = 34, detailsRevision = "1" };
        if (!reconcileFirst)
            Assert.Equal(HttpStatusCode.OK, (await owner.PutAsJsonAsync(path, put)).StatusCode);
        using var response = await owner.PostAsJsonAsync(reconcilePath, new { detailsRevision = "1" });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
        var current = await response.Content.ReadFromJsonAsync<BuildingCreatedResponse>();
        Assert.Equal(reconcileFirst ? original!.Name : "Late", current!.Name);
        Assert.Equal("2", current.DetailsRevision);
        if (reconcileFirst)
            Assert.Equal(HttpStatusCode.Conflict, (await owner.PutAsJsonAsync(path, put)).StatusCode);
        using var repeated = await owner.PostAsJsonAsync(reconcilePath, new { detailsRevision = "1" });
        Assert.Equal(current, await repeated.Content.ReadFromJsonAsync<BuildingCreatedResponse>());
        Assert.Equal(current, await owner.GetFromJsonAsync<BuildingCreatedResponse>(path));
        Assert.Equal(reconcileFirst ? 1L : 0L, (long)ControlTestDatabase.Scalar(
            $"SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled' AND actor_user_id = '{ownerId:D}' AND target_type = 'building' AND target_id = '{buildingId:D}'")!);
        Assert.Equal(reconcileFirst ? 0L : 1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
    }

    [Fact]
    public async Task ReconcileRequiresEditorMfaAndValidRevision()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var editorId = AddMember(buildingId, BuildingRole.Editor);
        var viewerId = AddMember(buildingId, BuildingRole.Viewer);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: editorId));
        using var viewer = CreateClient(server, issuer.CreateToken([], userAccountId: viewerId));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        var path = $"/api/buildings/{buildingId:D}/details/reconcile";
        var request = new { detailsRevision = "1" };
        Assert.Equal(HttpStatusCode.Forbidden, (await noMfa.PostAsJsonAsync(path, request)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await viewer.PostAsJsonAsync(path, request)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await outsider.PostAsJsonAsync(path, request)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.PostAsJsonAsync(path, request)).StatusCode);
        foreach (var revision in new string?[] { null, "", "0", "-1", "+1", " 1", "1.0", "9223372036854775808" })
            Assert.Equal(HttpStatusCode.BadRequest, (await editor.PostAsJsonAsync(path, new { detailsRevision = revision })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await editor.PostAsJsonAsync(path, new { })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await editor.PostAsJsonAsync(path, new { detailsRevision = 1 })).StatusCode);
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT details_revision FROM control.building"));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled'")!);
    }

    [Fact]
    public async Task ReconcileRejectsFutureRevisionWithoutClaimingAFence()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = $"/api/buildings/{buildingId:D}";
        var before = await owner.GetFromJsonAsync<BuildingCreatedResponse>(path);
        for (var attempt = 0; attempt < 2; attempt++)
        {
            using var response = await owner.PostAsJsonAsync($"{path}/details/reconcile", new { detailsRevision = "2" });
            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            var problem = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
            Assert.Equal("urn:devices:problem:building-details-conflict", problem["type"]!.GetValue<string>());
        }
        using var put = await owner.PutAsJsonAsync(path, new { name = "Future", detailsRevision = "2" });
        Assert.Equal(HttpStatusCode.Conflict, put.StatusCode);
        Assert.Equal(before, await owner.GetFromJsonAsync<BuildingCreatedResponse>(path));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled'")!);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ReconcileRechecksMembershipUnderLock(bool removeActor)
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var editorId = AddMember(buildingId, BuildingRole.Editor);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var blocker = new Npgsql.NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        blocker.Open();
        using var transaction = blocker.BeginTransaction();
        using (var revoke = blocker.CreateCommand())
        {
            revoke.Transaction = transaction;
            revoke.CommandText = removeActor
                ? "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @actor"
                : "UPDATE control.building_member SET role = 'viewer' WHERE building_id = @building AND user_account_id = @actor";
            revoke.Parameters.AddWithValue("building", buildingId);
            revoke.Parameters.AddWithValue("actor", editorId);
            revoke.ExecuteNonQuery();
        }
        var pending = editor.PostAsJsonAsync($"/api/buildings/{buildingId:D}/details/reconcile", new { detailsRevision = "1" });
        try { await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(blocker.ProcessID); }
        finally { transaction.Commit(); }
        using var response = await pending;
        Assert.Equal(removeActor ? HttpStatusCode.NotFound : HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT details_revision FROM control.building"));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled'")!);
    }

    [Fact]
    public async Task ReconcileCommitFailureStopsHostAndDoesNotClaimSuccess()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_reconcile_commit() RETURNS trigger
            LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test commit failure'; END $$;
            CREATE CONSTRAINT TRIGGER test_reject_reconcile_commit
            AFTER INSERT ON control.audit_event DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW WHEN (NEW.action = 'building.details.reconciled')
            EXECUTE FUNCTION control.test_reject_reconcile_commit();
            """);
        try
        {
            using var response = await owner.PostAsJsonAsync(
                $"/api/buildings/{buildingId:D}/details/reconcile", new { detailsRevision = "1" });
            Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
            var problem = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
            Assert.Equal("Building details reconciliation outcome uncertain", problem["title"]!.GetValue<string>());
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            await server.WaitForExitAsync(timeout.Token);
        }
        finally
        {
            ControlTestDatabase.Execute("""
                DROP TRIGGER IF EXISTS test_reject_reconcile_commit ON control.audit_event;
                DROP FUNCTION IF EXISTS control.test_reject_reconcile_commit();
                """);
        }
        Assert.Equal(1L, ControlTestDatabase.Scalar("SELECT details_revision FROM control.building"));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event WHERE action = 'building.details.reconciled'")!);
    }

    [Fact]
    public async Task InvalidBuildingDetailsDoNotChangeDataOrAudit()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = $"/api/buildings/{buildingId:D}";
        var before = await owner.GetFromJsonAsync<BuildingCreatedResponse>(path);
        foreach (var request in new[]
        {
            new { name = "", latitude = (double?)null, longitude = (double?)null, detailsRevision = "1" },
            new { name = "Invalid\0Name", latitude = (double?)null, longitude = (double?)null, detailsRevision = "1" },
            new { name = new string('a', 201), latitude = (double?)null, longitude = (double?)null, detailsRevision = "1" },
            new { name = "Name", latitude = (double?)0, longitude = (double?)null, detailsRevision = "1" },
            new { name = "Name", latitude = (double?)90.1, longitude = (double?)0, detailsRevision = "1" },
            new { name = "Name", latitude = (double?)0, longitude = (double?)-180.1, detailsRevision = "1" }
        })
            Assert.Equal(HttpStatusCode.BadRequest, (await owner.PutAsJsonAsync(path, request)).StatusCode);
        Assert.Equal(before, await owner.GetFromJsonAsync<BuildingCreatedResponse>(path));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
        Assert.False(BuildingDetailsValidation.IsValid("Name", double.NaN, 0));
        Assert.False(BuildingDetailsValidation.IsValid("Name", 0, double.PositiveInfinity));
        Assert.True(BuildingDetailsValidation.IsValid("Name", -90, 180));
    }

    [Fact]
    public async Task DetailsCommitFailureStopsHostAndRestartRecoversPersistedState()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        var token = issuer.CreateToken([], userAccountId: ownerId);
        var path = $"/api/buildings/{buildingId:D}";
        using (var server = await StartServer(issuer))
        using (var owner = CreateClient(server, token))
        {
            using var initial = await owner.PutAsJsonAsync(path,
                new { name = "Persisted", latitude = 12.0, longitude = 34.0, detailsRevision = "1" });
            Assert.Equal(HttpStatusCode.OK, initial.StatusCode);

            ControlTestDatabase.Execute("""
                CREATE FUNCTION control.test_reject_details_commit() RETURNS trigger
                LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test commit failure'; END $$;
                CREATE CONSTRAINT TRIGGER test_reject_details_commit
                AFTER INSERT ON control.audit_event DEFERRABLE INITIALLY DEFERRED
                FOR EACH ROW WHEN (NEW.action = 'building.details.updated')
                EXECUTE FUNCTION control.test_reject_details_commit();
                """);
            try
            {
                using var response = await owner.PutAsJsonAsync(path,
                    new { name = "Rejected", latitude = 0.0, longitude = 0.0, detailsRevision = "2" });
                Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
                var problem = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
                Assert.Equal("Building details outcome uncertain", problem["title"]!.GetValue<string>());
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                await server.WaitForExitAsync(timeout.Token);
            }
            finally
            {
                ControlTestDatabase.Execute("""
                    DROP TRIGGER IF EXISTS test_reject_details_commit ON control.audit_event;
                    DROP FUNCTION IF EXISTS control.test_reject_details_commit();
                    """);
            }
        }

        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
        using var restarted = await StartServer(issuer);
        using var recoveredOwner = CreateClient(restarted, token);
        Assert.Equal(new BuildingCreatedResponse(buildingId, "Persisted", 12, 34, "2"),
            await recoveredOwner.GetFromJsonAsync<BuildingCreatedResponse>(path));
        var list = await recoveredOwner.GetFromJsonAsync<AuthorizedBuilding[]>("/api/buildings");
        Assert.Equal(new AuthorizedBuilding(buildingId, "Persisted", 12, 34, "owner", "2", 4), Assert.Single(list!));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task BuildingDetailsUpdateRechecksMembershipUnderLock(bool removeActor)
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var editorId = AddMember(buildingId, BuildingRole.Editor);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var blocker = new Npgsql.NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        blocker.Open();
        using var transaction = blocker.BeginTransaction();
        using (var revoke = blocker.CreateCommand())
        {
            revoke.Transaction = transaction;
            revoke.CommandText = removeActor
                ? "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @actor"
                : "UPDATE control.building_member SET role = 'viewer' WHERE building_id = @building AND user_account_id = @actor";
            revoke.Parameters.AddWithValue("building", buildingId);
            revoke.Parameters.AddWithValue("actor", editorId);
            revoke.ExecuteNonQuery();
        }
        var pending = editor.PutAsJsonAsync($"/api/buildings/{buildingId:D}",
            new { name = "Must not persist", latitude = 0, longitude = 0, detailsRevision = "2" });
        try { await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(blocker.ProcessID); }
        finally { transaction.Commit(); }
        using var response = await pending;
        Assert.Equal(removeActor ? HttpStatusCode.NotFound : HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'building.details.updated'")!);
        Assert.NotEqual("Must not persist", ControlTestDatabase.Scalar("SELECT name FROM control.building"));
    }

    [Fact]
    public async Task MembershipAttemptsEnforceOwnerAndSelfLeaveAuthorizationAndFenceLateRequests()
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(building);
        var otherOwner = AddMember(building, BuildingRole.Owner);
        var viewerId = AddMember(building, BuildingRole.Viewer);
        var target = AddMember(building, BuildingRole.Viewer);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var noMfa = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId, mfa: false));
        using var other = CreateClient(server, issuer.CreateToken([], userAccountId: otherOwner));
        using var viewer = CreateClient(server, issuer.CreateToken([], userAccountId: viewerId, mfa: false));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        var path = BuildingPath(building, "membership");
        var attempt = Guid.NewGuid();
        var check = $"{path}/attempts/{attempt:D}/reconcile";
        Assert.Equal(HttpStatusCode.Forbidden, (await noMfa.PostAsync(check, null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await outsider.PostAsync(check, null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.PostAsync(check, null)).StatusCode);
        using var fence = await other.PostAsync(check, null);
        Assert.Equal(HttpStatusCode.OK, fence.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await fence.Content.ReadAsStringAsync());
        Assert.True(fence.Headers.CacheControl!.NoStore);
        owner.DefaultRequestHeaders.Add("X-Membership-Attempt", attempt.ToString("D"));
        using var late = await owner.PutAsJsonAsync(BuildingPath(building, $"members/{target:D}"), new { role = "editor" });
        Assert.Equal(HttpStatusCode.Conflict, late.StatusCode);
        Assert.Equal("urn:devices:problem:membership-attempt-conflict",
            JsonNode.Parse(await late.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        Assert.Equal(BuildingRole.Viewer, new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, target));
        Assert.Equal(HttpStatusCode.Forbidden,
            (await viewer.DeleteAsync(BuildingPath(building, $"members/{target:D}"))).StatusCode);

        var fencedLeave = Guid.NewGuid();
        using var leaveFence = await viewer.PostAsync($"{path}/attempts/{fencedLeave:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, leaveFence.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await leaveFence.Content.ReadAsStringAsync());
        viewer.DefaultRequestHeaders.Add("X-Membership-Attempt", fencedLeave.ToString("D"));
        using var lateLeave = await viewer.DeleteAsync(path);
        Assert.Equal(HttpStatusCode.Conflict, lateLeave.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await lateLeave.Content.ReadAsStringAsync());
        viewer.DefaultRequestHeaders.Remove("X-Membership-Attempt");
        var leave = Guid.NewGuid();
        viewer.DefaultRequestHeaders.Add("X-Membership-Attempt", leave.ToString("D"));
        Assert.Equal(HttpStatusCode.NoContent, (await viewer.DeleteAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await viewer.PostAsync($"{path}/attempts/{leave:D}/reconcile", null)).StatusCode);
        using var recovered = await viewer.PostAsync($"/api/membership-attempts/{building:D}/{leave:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, recovered.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await recovered.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.NotFound,
            (await outsider.PostAsync($"/api/membership-attempts/{building:D}/{leave:D}/reconcile", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden,
            (await machine.PostAsync($"/api/membership-attempts/{building:D}/{leave:D}/reconcile", null)).StatusCode);
        using var ownerRecovery = await other.PostAsync($"{path}/attempts/{leave:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, ownerRecovery.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await ownerRecovery.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task MembershipAttemptCapacityAndInvalidHeadersAreExplicit()
    {
        ControlTestDatabase.Reset();
        var building = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(building);
        var member = AddMember(building, BuildingRole.Viewer);
        BuildingMembershipAttemptPostgresTests.SeedAttempts(building, Guid.NewGuid(), 9999, 48);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = BuildingPath(building, "membership");
        var existing = Guid.NewGuid();
        using var fence = await owner.PostAsync($"{path}/attempts/{existing:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, fence.StatusCode);
        var rejected = Guid.NewGuid();
        using var limited = await owner.PostAsync($"{path}/attempts/{rejected:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.Equal("urn:devices:problem:membership-attempt-limit",
            JsonNode.Parse(await limited.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        owner.DefaultRequestHeaders.Add("X-Membership-Attempt", rejected.ToString("D"));
        using var rejectedMutation = await owner.DeleteAsync(BuildingPath(building, $"members/{member:D}"));
        Assert.Equal(HttpStatusCode.TooManyRequests, rejectedMutation.StatusCode);
        Assert.Equal("urn:devices:problem:membership-attempt-limit",
            JsonNode.Parse(await rejectedMutation.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        using var again = await owner.PostAsync($"{path}/attempts/{existing:D}/reconcile", null);
        Assert.Equal("{\"status\":\"fenced\"}", await again.Content.ReadAsStringAsync());
        owner.DefaultRequestHeaders.Remove("X-Membership-Attempt");
        owner.DefaultRequestHeaders.TryAddWithoutValidation("X-Membership-Attempt", "not-a-uuid");
        Assert.Equal(HttpStatusCode.BadRequest, (await owner.DeleteAsync(path)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await owner.DeleteAsync(BuildingPath(building, $"members/{member:D}"))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await owner.PutAsJsonAsync(BuildingPath(building, $"members/{member:D}"), new { role = "editor" })).StatusCode);
        Assert.Equal(BuildingRole.Viewer, new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(building, member));
    }

    [Fact]
    public async Task MembershipManagementRequiresOwnerMfaAndPreservesTheLastOwner()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        var memberId = Guid.NewGuid();
        var store = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            store.SetRole(buildingId, memberId, BuildingRole.Viewer,
                new ControlAuditEvent(DateTimeOffset.UtcNow, ownerId, "test-subject",
                    "building.member.created", "building_member", null, "success", Guid.NewGuid().ToString("N"))));
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var ownerWithoutMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: ownerId));
        using var member = CreateClient(server, issuer.CreateToken([], userAccountId: memberId));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        var membersPath = BuildingPath(buildingId, "members");

        Assert.Equal(2, (await owner.GetFromJsonAsync<BuildingMember[]>(membersPath))!.Length);
        Assert.Equal(HttpStatusCode.Forbidden, (await ownerWithoutMfa.GetAsync(membersPath)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await member.GetAsync(membersPath)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await outsider.GetAsync(membersPath)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.GetAsync(membersPath)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await owner.PutAsJsonAsync($"{membersPath}/{Guid.NewGuid():D}", new { role = "viewer" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await owner.PutAsJsonAsync($"{membersPath}/{memberId:D}", new { role = "invalid" })).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict,
            (await owner.PutAsJsonAsync($"{membersPath}/{ownerId:D}", new { role = "viewer" })).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict,
            (await owner.DeleteAsync(BuildingPath(buildingId, "membership"))).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden,
            (await ownerWithoutMfa.DeleteAsync(BuildingPath(buildingId, "membership"))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent,
            (await owner.PutAsJsonAsync($"{membersPath}/{memberId:D}", new { role = "operator" })).StatusCode);
        Assert.Equal(BuildingRole.Operator, store.FindRole(buildingId, memberId));
        Assert.Equal(HttpStatusCode.NoContent,
            (await member.DeleteAsync(BuildingPath(buildingId, "membership"))).StatusCode);
        Assert.Null(store.FindRole(buildingId, memberId));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task MembershipMutationReturnsForbiddenWhenOwnerIsRevokedAfterAuthorization(
        bool removeActor, bool removeMember)
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var actor = GetOwnerId(buildingId);
        var remainingOwner = AddMember(buildingId, BuildingRole.Owner);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var client = CreateClient(server, issuer.CreateToken([], userAccountId: actor));
        using var blocker = new Npgsql.NpgsqlConnection(ControlTestDatabase.InitializationConnectionString);
        blocker.Open();
        using var transaction = blocker.BeginTransaction();
        using (var revoke = blocker.CreateCommand())
        {
            revoke.Transaction = transaction;
            revoke.CommandText = removeActor
                ? "DELETE FROM control.building_member WHERE building_id = @building AND user_account_id = @actor"
                : "UPDATE control.building_member SET role = 'viewer' WHERE building_id = @building AND user_account_id = @actor";
            revoke.Parameters.AddWithValue("building", buildingId);
            revoke.Parameters.AddWithValue("actor", actor);
            revoke.ExecuteNonQuery();
        }
        var pending = removeMember
            ? client.DeleteAsync(BuildingPath(buildingId, $"members/{remainingOwner:D}"))
            : client.PutAsJsonAsync(BuildingPath(buildingId, $"members/{actor:D}"), new { role = "owner" });
        try
        {
            await BuildingMembershipPostgresTests.WaitForBlockedMembershipChange(blocker.ProcessID);
        }
        finally
        {
            transaction.Commit();
        }
        using var response = await pending;
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        var memberships = new BuildingMembershipStore(ControlTestDatabase.ConnectionString);
        Assert.Equal(removeActor ? null : BuildingRole.Viewer, memberships.FindRole(buildingId, actor));
        Assert.Equal(BuildingRole.Owner, memberships.FindRole(buildingId, remainingOwner));
    }

    [Fact]
    public async Task InvitationAttemptApiRequiresOwnerMfaAndReturnsOnlyDurableTerminalStatus()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        var editorId = AddMember(buildingId, BuildingRole.Editor);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: ownerId));
        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: editorId));
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var machine = CreateClient(server, issuer.CreateToken(["accounts:invite"], machine: true));
        var path = BuildingPath(buildingId, "invitations");
        var attempt = Guid.NewGuid();
        var reconcilePath = $"{path}/attempts/{attempt:D}/reconcile";
        Assert.Equal(HttpStatusCode.Forbidden, (await noMfa.PostAsync(reconcilePath, null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await editor.PostAsync(reconcilePath, null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await outsider.PostAsync(reconcilePath, null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.PostAsync(reconcilePath, null)).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await owner.PostAsync($"{path}/attempts/{Guid.Empty:D}/reconcile", null)).StatusCode);
        using var fence = await owner.PostAsync(reconcilePath, null);
        Assert.Equal(HttpStatusCode.OK, fence.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await fence.Content.ReadAsStringAsync());
        Assert.True(fence.Headers.CacheControl!.NoStore);
        owner.DefaultRequestHeaders.Add("X-Invitation-Attempt", attempt.ToString("D"));
        using var late = await owner.PostAsJsonAsync(path, new { email = "late@example.test", role = "viewer" });
        Assert.Equal(HttpStatusCode.Conflict, late.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await late.Content.ReadAsStringAsync());
        Assert.Empty(await owner.GetFromJsonAsync<BuildingInvitation[]>(path) ?? []);

        attempt = Guid.NewGuid();
        owner.DefaultRequestHeaders.Remove("X-Invitation-Attempt");
        owner.DefaultRequestHeaders.Add("X-Invitation-Attempt", attempt.ToString("D"));
        Assert.Equal(HttpStatusCode.Accepted,
            (await owner.PostAsJsonAsync(path, new { email = "completed@example.test", role = "viewer" })).StatusCode);
        using var completed = await owner.PostAsync($"{path}/attempts/{attempt:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, completed.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await completed.Content.ReadAsStringAsync());
        using var repeated = await owner.PostAsJsonAsync(path, new { email = "changed@example.test", role = "owner" });
        Assert.Equal(HttpStatusCode.Conflict, repeated.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await repeated.Content.ReadAsStringAsync());
        var invitation = Assert.Single((await owner.GetFromJsonAsync<BuildingInvitation[]>(path))!);

        var revokeAttempt = Guid.NewGuid();
        owner.DefaultRequestHeaders.Remove("X-Invitation-Attempt");
        owner.DefaultRequestHeaders.Add("X-Invitation-Attempt", revokeAttempt.ToString("D"));
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync($"{path}/{invitation.Id:D}")).StatusCode);
        using var revoked = await owner.PostAsync($"{path}/attempts/{revokeAttempt:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, revoked.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await revoked.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.Conflict, (await owner.DeleteAsync($"{path}/{invitation.Id:D}")).StatusCode);
    }

    [Fact]
    public async Task InvitationAttemptQuotaReturnsSpecificProblemAndPreservesExistingRecovery()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        var otherOwner = AddMember(buildingId, BuildingRole.Owner);
        BuildingInvitationPostgresTests.SeedAttempts(buildingId, Guid.NewGuid(), 9998, 48);
        var store = new BuildingInvitationStore(ControlTestDatabase.ConnectionString);
        var audit = new ControlAuditEvent(DateTimeOffset.UtcNow, ownerId, "test", "test",
            "building_invitation", null, "success", Guid.NewGuid().ToString("N"));
        var completed = Guid.NewGuid();
        var fenced = Guid.NewGuid();
        Assert.Equal(BuildingInvitationCreateStatus.Created,
            store.Create(buildingId, ownerId, "quota@example.test", BuildingRole.Viewer, audit, completed));
        Assert.Equal(BuildingInvitationReconcileStatus.Fenced, store.Reconcile(buildingId, ownerId, fenced, audit));
        var invitation = Assert.Single(store.ListForOwner(buildingId, ownerId, 0, 100));
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var other = CreateClient(server, issuer.CreateToken([], userAccountId: otherOwner));
        var path = BuildingPath(buildingId, "invitations");
        var rejected = Guid.NewGuid();
        using var reconcile = await owner.PostAsync($"{path}/attempts/{rejected:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.TooManyRequests, reconcile.StatusCode);
        Assert.Equal("urn:devices:problem:invitation-attempt-limit",
            JsonNode.Parse(await reconcile.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        owner.DefaultRequestHeaders.Add("X-Invitation-Attempt", rejected.ToString("D"));
        using var create = await owner.PostAsJsonAsync(path, new { email = "blocked@example.test", role = "viewer" });
        Assert.Equal(HttpStatusCode.TooManyRequests, create.StatusCode);
        Assert.Equal("urn:devices:problem:invitation-attempt-limit",
            JsonNode.Parse(await create.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        using var revoke = await owner.DeleteAsync($"{path}/{invitation.Id:D}");
        Assert.Equal(HttpStatusCode.TooManyRequests, revoke.StatusCode);
        Assert.Equal("urn:devices:problem:invitation-attempt-limit",
            JsonNode.Parse(await revoke.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        using var observed = await other.PostAsync($"{path}/attempts/{completed:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, observed.StatusCode);
        Assert.Equal("{\"status\":\"completed\"}", await observed.Content.ReadAsStringAsync());
        using var observedFence = await other.PostAsync($"{path}/attempts/{fenced:D}/reconcile", null);
        Assert.Equal(HttpStatusCode.OK, observedFence.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await observedFence.Content.ReadAsStringAsync());
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar(
            $"SELECT count(*) FROM control.building_invitation_attempt WHERE attempt_id = '{rejected:D}'"));
        Assert.Single(store.ListForOwner(buildingId, ownerId, 0, 100));
    }

    [Fact]
    public async Task InvitationAttemptReconciliationSurfacesAuditFailureAndDoesNotCommitFence()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = $"{BuildingPath(buildingId, "invitations")}/attempts/{Guid.NewGuid():D}/reconcile";
        ControlTestDatabase.Execute("""
            CREATE FUNCTION control.test_reject_audit_event() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$;
            CREATE TRIGGER test_reject_audit BEFORE INSERT ON control.audit_event
            FOR EACH ROW EXECUTE FUNCTION control.test_reject_audit_event();
            """);
        using var failure = await owner.PostAsync(path, null);
        Assert.Equal(HttpStatusCode.InternalServerError, failure.StatusCode);
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
        ControlTestDatabase.Execute("DROP TRIGGER test_reject_audit ON control.audit_event");
        using var recovered = await owner.PostAsync(path, null);
        Assert.Equal(HttpStatusCode.OK, recovered.StatusCode);
        Assert.Equal("{\"status\":\"fenced\"}", await recovered.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task InvitationAttemptHeadersRejectInvalidEmptyAndMultipleValuesWithoutMutation()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var path = BuildingPath(buildingId, "invitations");
        foreach (var values in new[]
                 {
                     new[] { "invalid" }, new[] { "" }, new[] { Guid.Empty.ToString("D") },
                     new[] { Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D") }
                 })
        {
            owner.DefaultRequestHeaders.Remove("X-Invitation-Attempt");
            owner.DefaultRequestHeaders.TryAddWithoutValidation("X-Invitation-Attempt", values);
            Assert.Equal(HttpStatusCode.BadRequest,
                (await owner.PostAsJsonAsync(path, new { email = "invalid-attempt@example.test", role = "viewer" })).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await owner.DeleteAsync($"{path}/{Guid.NewGuid():D}")).StatusCode);
        }
        Assert.Empty((await owner.GetFromJsonAsync<BuildingInvitation[]>(path))!);
        Assert.Equal(0L, ControlTestDatabase.InitializationScalar("SELECT count(*) FROM control.building_invitation_attempt"));
    }

    [Fact]
    public async Task BuildingInvitationsRequireOwnerAndVerifiedMatchingUser()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        var inviteeId = Guid.NewGuid();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var ownerWithoutMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: ownerId));
        using var invitee = CreateClient(server, issuer.CreateToken([], userAccountId: inviteeId, email: "invitee@example.test"));
        using var unverified = CreateClient(server, issuer.CreateToken([], userAccountId: inviteeId,
            email: "invitee@example.test", emailVerified: false));
        using var other = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid(), email: "other@example.test"));
        using var machine = CreateClient(server, issuer.CreateToken(["accounts:invite"], machine: true,
            userAccountId: inviteeId, email: "invitee@example.test"));
        var path = BuildingPath(buildingId, "invitations");

        Assert.Equal(HttpStatusCode.Forbidden,
            (await ownerWithoutMfa.PostAsJsonAsync(path, new { email = "invitee@example.test", role = "viewer" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest,
            (await owner.PostAsJsonAsync(path, new { email = "invalid", role = "viewer" })).StatusCode);
        Assert.Equal(HttpStatusCode.Accepted,
            (await owner.PostAsJsonAsync(path, new { email = "invitee@example.test", role = "editor" })).StatusCode);
        Assert.Equal(HttpStatusCode.Accepted,
            (await owner.PostAsJsonAsync(path, new { email = "invitee@example.test", role = "editor" })).StatusCode);
        var invitations = await invitee.GetFromJsonAsync<BuildingInvitation[]>("/api/invitations");
        var invitation = Assert.Single(invitations!);
        Assert.Equal(buildingId, invitation.BuildingId);
        Assert.Equal(HttpStatusCode.Forbidden, (await unverified.GetAsync("/api/invitations")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await machine.GetAsync("/api/invitations")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await other.PostAsync($"/api/invitations/{invitation.Id:D}/accept", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent,
            (await invitee.PostAsync($"/api/invitations/{invitation.Id:D}/accept", null)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound,
            (await invitee.PostAsync($"/api/invitations/{invitation.Id:D}/decline", null)).StatusCode);
        Assert.Equal(BuildingRole.Editor,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).FindRole(buildingId, inviteeId));
    }

    [Fact]
    public async Task BuildingCreationRejectsNulBeforeIdentityLookupAndKeepsHostRunning()
    {
        ControlTestDatabase.Reset();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var client = CreateClient(server, issuer.CreateToken(["buildings:create"], userAccountId: Guid.NewGuid()));

        using var response = await client.PostAsJsonAsync("/api/buildings", new { name = "Invalid\0Name" });

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        using var health = await client.GetAsync("/health/live");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
    }

    [Fact]
    public async Task BuildingCreationReturnsStringRevisionMatchingListAndDetail()
    {
        ControlTestDatabase.ResetEmpty();
        var creatorId = Guid.NewGuid();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        var token = issuer.CreateToken(["buildings:create"], userAccountId: creatorId);
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        await using var accounts = builder.Build();
        accounts.MapGet("/api/accounts/me", (HttpContext context) =>
            context.Request.Headers.Authorization.ToString() == $"Bearer {token}"
                ? Results.Json(new { userId = creatorId, status = "active" })
                : Results.Unauthorized());
        await accounts.StartAsync();
        var accountsUrl = accounts.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        using var server = await StartServer(issuer, accountsUrl);
        using var client = CreateClient(server, token);

        using var response = await client.PostAsJsonAsync("/api/buildings", new { name = "Created", latitude = 12.0, longitude = 34.0 });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var created = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
        Assert.Equal("1", created["detailsRevision"]!.GetValue<string>());
        var id = created["id"]!.GetValue<string>();
        var details = JsonNode.Parse(await client.GetStringAsync($"/api/buildings/{id}"))!;
        var listed = Assert.Single(JsonNode.Parse(await client.GetStringAsync("/api/buildings"))!.AsArray())!;
        Assert.Equal(id, listed["id"]!.GetValue<string>());
        Assert.Equal(1, listed["floorCount"]!.GetValue<int>());
        Assert.Equal(created["detailsRevision"]!.GetValue<string>(), details["detailsRevision"]!.GetValue<string>());
        Assert.Equal(created["detailsRevision"]!.GetValue<string>(), listed["detailsRevision"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("{\"userId\":")]
    [InlineData("{\"userId\":\"invalid-guid\",\"status\":\"active\"}")]
    public async Task BuildingCreationRejectsMalformedAccountsIdentityResponse(string payload)
    {
        ControlTestDatabase.ResetEmpty();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        var token = issuer.CreateToken(["buildings:create"], userAccountId: Guid.NewGuid());
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        await using var accounts = builder.Build();
        accounts.MapGet("/api/accounts/me", () => Results.Text(payload, "application/json"));
        await accounts.StartAsync();
        var accountsUrl = accounts.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        using var server = await StartServer(issuer, accountsUrl);
        using var client = CreateClient(server, token);

        using var response = await client.PostAsJsonAsync("/api/buildings", new { name = "Must not be created" });
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        var problem = JsonNode.Parse(body)!;
        Assert.Equal("Account identity unavailable", problem["title"]!.GetValue<string>());
        Assert.DoesNotContain(payload, body);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.building")!);
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar("SELECT count(*) FROM control.audit_event")!);
    }

    [Fact]
    public async Task SimulatedMutationAndBuildingViewUseTheSameConnectorState()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        var ownerId = GetOwnerId(buildingId);
        using var client = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        using var anonymous = new HttpClient { BaseAddress = server.Address };
        using var unauthorized = await anonymous.GetAsync(BuildingPath(buildingId, "building-view"));
        Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
        var before = JsonNode.Parse(await client.GetStringAsync(BuildingPath(buildingId, "building-view")))!;
        var roomId = before["controllers"]![0]!["rooms"]![0]!["id"]!.GetValue<string>();
        using var response = await client.PostAsync(BuildingPath(buildingId, $"rooms/{roomId}/sensor/trigger"), null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        var returned = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
        var view = JsonNode.Parse(await client.GetStringAsync(BuildingPath(buildingId, "building-view")))!;
        var controllerId = returned["id"]!.GetValue<string>();
        var observed = view["controllers"]!.AsArray()
            .Single(controller => controller!["id"]!.GetValue<string>() == controllerId);
        Assert.True(JsonNode.DeepEquals(returned, observed));
        Assert.True(observed!["rooms"]!.AsArray()
            .Single(room => room!["id"]!.GetValue<string>() == roomId)!["presence"]!.GetValue<bool>());
        Assert.Equal(view["design"]!["revision"]!.GetValue<long>(),
            JsonNode.Parse(await machine.GetStringAsync(BuildingPath(buildingId, "controller-snapshot")))!["revision"]!.GetValue<long>());
    }

    [Fact]
    public async Task DiscoveryAndSnapshotsAreMachineOnlyAndRequireSimulatorRead()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var ownerId = GetOwnerId(buildingId);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var owner = CreateClient(server,
            issuer.CreateToken(["simulator:read"], userAccountId: ownerId));
        using var machine = CreateClient(server, issuer.CreateToken(["simulator:read"], machine: true));
        using var unauthorizedMachine = CreateClient(server, issuer.CreateToken([], machine: true));
        using var anonymous = new HttpClient { BaseAddress = server.Address };

        foreach (var path in new[] { "/api/buildings/discovery", BuildingPath(buildingId, "controller-snapshot") })
        {
            using var anonymousResponse = await anonymous.GetAsync(path);
            using var userResponse = await owner.GetAsync(path);
            using var deniedMachineResponse = await unauthorizedMachine.GetAsync(path);
            using var machineResponse = await machine.GetAsync(path);
            Assert.Equal(HttpStatusCode.Unauthorized, anonymousResponse.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, userResponse.StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, deniedMachineResponse.StatusCode);
            Assert.Equal(HttpStatusCode.OK, machineResponse.StatusCode);
        }

        using var machineAccess = await machine.GetAsync(BuildingPath(buildingId, "access"));
        using var machineView = await machine.GetAsync(BuildingPath(buildingId, "building-view"));
        Assert.Equal(HttpStatusCode.Forbidden, machineAccess.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, machineView.StatusCode);
        var discovery = JsonNode.Parse(await machine.GetStringAsync("/api/buildings/discovery"))!.AsObject();
        Assert.Single(discovery);
        Assert.Equal(buildingId.ToString("D"), Assert.Single(discovery["buildingIds"]!.AsArray())!.GetValue<string>());
    }

    [Fact]
    public async Task ActualRoutesApplyMembershipChangesAndRoleHierarchyImmediately()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var userId = AddMember(buildingId, BuildingRole.Viewer);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var user = CreateClient(server, issuer.CreateToken([], userAccountId: userId));

        using var view = await user.GetAsync(BuildingPath(buildingId, "building-view"));
        using var access = await user.GetAsync(BuildingPath(buildingId, "access"));
        using var rejectedMutation = await user.PostAsync(BuildingPath(buildingId, "scenarios/reset"), null);
        using var rejectedEditor = await user.GetAsync(BuildingPath(buildingId, "building-editor"));
        Assert.Equal(HttpStatusCode.OK, view.StatusCode);
        Assert.Equal(HttpStatusCode.OK, access.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, rejectedMutation.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, rejectedEditor.StatusCode);

        SetMemberRole(buildingId, userId, BuildingRole.Operator);
        using var mutation = await user.PostAsync(BuildingPath(buildingId, "scenarios/reset"), null);
        Assert.Equal(HttpStatusCode.OK, mutation.StatusCode);
        using var operatorEditor = await user.GetAsync(BuildingPath(buildingId, "building-editor"));
        Assert.Equal(HttpStatusCode.Forbidden, operatorEditor.StatusCode);

        SetMemberRole(buildingId, userId, BuildingRole.Editor);
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: userId));
        var editorPath = BuildingPath(buildingId, "building-editor");
        var revisionBeforeRead = ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building");
        using var readWithoutMfa = await noMfa.GetAsync(editorPath);
        Assert.Equal(HttpStatusCode.OK, readWithoutMfa.StatusCode);
        Assert.Equal(revisionBeforeRead, ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building"));
        Assert.Equal(0L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'editor.save_reconciled'")!);
        var initial = await readWithoutMfa.Content.ReadFromJsonAsync<BuildingEditorState>();
        Assert.NotNull(initial);
        using var saveWithoutMfa = await noMfa.PostAsJsonAsync(
            BuildingPath(buildingId, "building-editor/save"),
            new BuildingEditorWriteRequest(initial!.EditRevision, initial.Design));
        Assert.Equal(HttpStatusCode.Forbidden, saveWithoutMfa.StatusCode);
        Assert.Equal("urn:devices:problem:mfa-required",
            JsonNode.Parse(await saveWithoutMfa.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        Assert.Equal(revisionBeforeRead, ControlTestDatabase.Scalar("SELECT edit_revision FROM control.building"));
        using var editor = await user.GetAsync(BuildingPath(buildingId, "building-editor"));
        Assert.Equal(HttpStatusCode.OK, editor.StatusCode);

        var ownerId = GetOwnerId(buildingId);
        var audit = new ControlAuditEvent(DateTimeOffset.UtcNow, ownerId, "test-subject",
            "building.member.removed", "building_member", null, "success", Guid.NewGuid().ToString("N"));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString).Remove(buildingId, userId, audit));
        using var removedView = await user.GetAsync(BuildingPath(buildingId, "building-view"));
        using var removedAccess = await user.GetAsync(BuildingPath(buildingId, "access"));
        Assert.Equal(HttpStatusCode.NotFound, removedView.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, removedAccess.StatusCode);
    }

    [Fact]
    public async Task DefaultDesignReturnsSeedWithoutChangingSavedOrRunningState()
    {
        ControlTestDatabase.Reset();
        await using var issuer = await LocalJwtIssuer.StartAsync();
        var store = new BuildingDesignStore(ControlTestDatabase.ConnectionString);
        var ownerId = GetOwnerId(store.BuildingId);
        var initial = store.Read();
        var saved = store.Save(initial.EditRevision, initial.Saved with { Width = 25 });
        Assert.Equal(BuildingDesignStoreStatus.Success, saved.Status);
        Assert.Equal(BuildingDesignStoreStatus.Success, store.ActivateSaved(saved.Snapshot.Saved.Revision).Status);

        using var server = await StartServer(issuer);
        using var client = CreateClient(server, issuer.CreateToken([], userAccountId: ownerId));
        var beforeEditor = await client.GetStringAsync(BuildingPath(store.BuildingId, "building-editor"));
        var beforeView = await client.GetStringAsync(BuildingPath(store.BuildingId, "building-view"));
        using var response = await client.GetAsync(BuildingPath(store.BuildingId, "building-editor/default-design"));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
        var actual = JsonNode.Parse(await response.Content.ReadAsStringAsync());
        var expected = JsonSerializer.SerializeToNode(BuildingDesignSeed.Create(),
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.True(JsonNode.DeepEquals(expected, actual));
        Assert.Equal(4, actual!["floors"]!.AsArray().Count);
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(beforeEditor),
            JsonNode.Parse(await client.GetStringAsync(BuildingPath(store.BuildingId, "building-editor")))));
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(beforeView),
            JsonNode.Parse(await client.GetStringAsync(BuildingPath(store.BuildingId, "building-view")))));
        Assert.Equal(25, store.Read().Saved.Width);
        Assert.Equal(25, store.Read().Active.Width);

    }

    [Fact]
    public async Task DefaultDesignRequiresEditorPermissionButNotMfa()
    {
        ControlTestDatabase.Reset();
        var buildingId = new BuildingDesignStore(ControlTestDatabase.ConnectionString).BuildingId;
        var userId = AddMember(buildingId, BuildingRole.Viewer);
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var viewer = CreateClient(server, issuer.CreateToken([], userAccountId: userId));
        var defaultDesignPath = BuildingPath(buildingId, "building-editor/default-design");
        using var forbiddenByPermission = await viewer.GetAsync(defaultDesignPath);
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenByPermission.StatusCode);

        SetMemberRole(buildingId, userId, BuildingRole.Editor);
        using var editorWithoutMfa = CreateClient(server,
            issuer.CreateToken([], mfa: false, userAccountId: userId));
        using var allowedWithoutMfa = await editorWithoutMfa.GetAsync(defaultDesignPath);
        Assert.Equal(HttpStatusCode.OK, allowedWithoutMfa.StatusCode);

        using var editor = CreateClient(server, issuer.CreateToken([], userAccountId: userId));
        using var allowed = await editor.GetAsync(defaultDesignPath);
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
    }

    [Fact]
    public async Task ReconcileRequiresMembershipEditorRoleAndMfaAndAuditsTheFence()
    {
        ControlTestDatabase.Reset();
        var store = new BuildingDesignStore(ControlTestDatabase.ConnectionString);
        var initial = store.Read();
        var memberId = AddMember(store.BuildingId, BuildingRole.Viewer);
        var path = BuildingPath(store.BuildingId, "building-editor/reconcile");
        await using var issuer = await LocalJwtIssuer.StartAsync();
        using var server = await StartServer(issuer);
        using var anonymous = new HttpClient { BaseAddress = server.Address };
        using var outsider = CreateClient(server, issuer.CreateToken([], userAccountId: Guid.NewGuid()));
        using var member = CreateClient(server, issuer.CreateToken([], userAccountId: memberId));
        using var anonymousResponse = await anonymous.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        using var outsiderResponse = await outsider.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        using var viewerResponse = await member.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        Assert.Equal(HttpStatusCode.Unauthorized, anonymousResponse.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, outsiderResponse.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, viewerResponse.StatusCode);
        SetMemberRole(store.BuildingId, memberId, BuildingRole.Operator);
        using var operatorResponse = await member.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        Assert.Equal(HttpStatusCode.Forbidden, operatorResponse.StatusCode);
        using var machine = CreateClient(server, issuer.CreateToken(["building:edit"], machine: true));
        using var machineResponse = await machine.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        Assert.Equal(HttpStatusCode.Forbidden, machineResponse.StatusCode);
        SetMemberRole(store.BuildingId, memberId, BuildingRole.Editor);
        using var noMfa = CreateClient(server, issuer.CreateToken([], mfa: false, userAccountId: memberId));
        using var mfaResponse = await noMfa.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        Assert.Equal(HttpStatusCode.Forbidden, mfaResponse.StatusCode);
        Assert.Equal("urn:devices:problem:mfa-required",
            JsonNode.Parse(await mfaResponse.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
        Assert.Equal(initial.EditRevision, store.Read().EditRevision);
        using var future = await member.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision + 1 });
        Assert.Equal(HttpStatusCode.Conflict, future.StatusCode);
        using var response = await member.PostAsJsonAsync(path, new { expectedRevision = initial.EditRevision });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = JsonNode.Parse(await response.Content.ReadAsStringAsync())!;
        Assert.Equal(initial.EditRevision + 1, result["editRevision"]!.GetValue<long>());
        Assert.Equal(initial.Saved.Revision, result["design"]!["revision"]!.GetValue<long>());
        Assert.Equal(1L, (long)ControlTestDatabase.Scalar(
            "SELECT count(*) FROM control.audit_event WHERE action = 'editor.save_reconciled'")!);
    }

    private static HttpClient CreateClient(TestServer server, string token)
    {
        var client = new HttpClient { BaseAddress = server.Address };
        client.DefaultRequestHeaders.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        return client;
    }

    private sealed class OwnershipChangingAccessResolver(BuildingMembershipStore store, Action change)
        : IBuildingAccessResolver
    {
        public BuildingRole? LookedUpRole { get; private set; }

        public Task<BuildingRole?> GetRoleAsync(Guid buildingId, Guid userAccountId, CancellationToken cancellationToken)
        {
            LookedUpRole = store.FindRole(buildingId, userAccountId);
            change();
            return Task.FromResult(LookedUpRole);
        }
    }

    private static string BuildingPath(Guid buildingId, string path) =>
        $"/api/buildings/{buildingId:D}/{path}";

    private static Guid GetOwnerId(Guid buildingId) =>
        (Guid)ControlTestDatabase.Scalar(
            $"SELECT user_account_id FROM control.building_member WHERE building_id = '{buildingId:D}' AND role = 'owner'")!;

    private static Guid AddMember(Guid buildingId, BuildingRole role)
    {
        var ownerId = GetOwnerId(buildingId);
        var userId = Guid.NewGuid();
        var audit = new ControlAuditEvent(
            DateTimeOffset.UtcNow, ownerId, "test-subject", "building.member.created",
            "building_member", null, "success", Guid.NewGuid().ToString("N"));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString)
                .SetRole(buildingId, userId, role, audit));
        return userId;
    }

    private static void SetMemberRole(Guid buildingId, Guid userId, BuildingRole role)
    {
        var ownerId = GetOwnerId(buildingId);
        var audit = new ControlAuditEvent(
            DateTimeOffset.UtcNow, ownerId, "test-subject", "building.member.role_changed",
            "building_member", null, "success", Guid.NewGuid().ToString("N"));
        Assert.Equal(BuildingMembershipChangeStatus.Changed,
            new BuildingMembershipStore(ControlTestDatabase.ConnectionString)
                .SetRole(buildingId, userId, role, audit));
    }

    private static async Task<TestServer> StartServer(LocalJwtIssuer issuer, string? accountsUrl = null)
    {
        var start = new ProcessStartInfo("dotnet")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.ArgumentList.Add(typeof(BuildingEditorService).Assembly.Location);
        start.ArgumentList.Add("--urls");
        start.ArgumentList.Add("http://127.0.0.1:0");
        start.Environment["ASPNETCORE_ENVIRONMENT"] = "Testing";
        start.Environment["DOTNET_ENVIRONMENT"] = "Testing";
        start.Environment["Accounts__BaseUrl"] = accountsUrl ?? "http://127.0.0.1:1";
        start.Environment["ConnectionStrings__Control"] = ControlTestDatabase.ConnectionString;
        start.Environment["Security__Authority"] = issuer.Authority;
        start.Environment["Security__Audience"] = LocalJwtIssuer.Audience;
        start.Environment["Security__RequireHttpsMetadata"] = "false";
        start.Environment["Auth0__BaseUrl"] = issuer.Authority;
        start.Environment["Auth0__BuildingInvitationClientId"] = "test-invitation-client";
        start.Environment["Auth0__BuildingInvitationClientSecret"] = "test-invitation-secret";
        start.Environment["Mqtt__Host"] = "127.0.0.1";
        start.Environment["Mqtt__Port"] = "0";
        start.Environment["Logging__LogLevel__Microsoft.Hosting.Lifetime"] = "Information";
        var process = Process.Start(start)!;
        process.BeginErrorReadLine();
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            while (await process.StandardOutput.ReadLineAsync(timeout.Token) is { } line)
            {
                const string marker = "Now listening on: ";
                var index = line.IndexOf(marker, StringComparison.Ordinal);
                if (index >= 0)
                    return new TestServer(process, new Uri(line[(index + marker.Length)..]));
            }

            throw new InvalidOperationException("Simulator exited before starting.");
        }
        catch
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.Dispose();
            throw;
        }
    }

    private sealed class TestServer(Process process, Uri address) : IDisposable
    {
        public Uri Address { get; } = address;

        public Task WaitForExitAsync(CancellationToken cancellationToken) =>
            process.WaitForExitAsync(cancellationToken);

        public void Dispose()
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.WaitForExit();
            process.Dispose();
        }
    }
}
