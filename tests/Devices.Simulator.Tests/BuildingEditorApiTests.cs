using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using Devices.Security;

[Collection(ControlDatabaseCollection.Name)]
public sealed class BuildingEditorApiTests
{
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

        var access = JsonNode.Parse(await owner.GetStringAsync(BuildingPath(buildingId, "access")))!;
        Assert.Equal("owner", access["role"]!.GetValue<string>());
        Assert.Empty(JsonNode.Parse(await nonMember.GetStringAsync("/api/buildings"))!.AsArray());
        using var denied = await nonMember.GetAsync(BuildingPath(buildingId, "access"));
        Assert.Equal(HttpStatusCode.NotFound, denied.StatusCode);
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
        using var mfaRequired = await noMfa.GetAsync(BuildingPath(buildingId, "building-editor"));
        Assert.Equal(HttpStatusCode.Forbidden, mfaRequired.StatusCode);
        Assert.Equal("urn:devices:problem:mfa-required",
            JsonNode.Parse(await mfaRequired.Content.ReadAsStringAsync())!["type"]!.GetValue<string>());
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
    public async Task DefaultDesignRequiresEditorPermissionAndMfa()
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
        using var forbiddenByMfa = await editorWithoutMfa.GetAsync(defaultDesignPath);
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenByMfa.StatusCode);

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

    private static async Task<TestServer> StartServer(LocalJwtIssuer issuer)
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
        start.Environment["Accounts__BaseUrl"] = "http://127.0.0.1:1";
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

        public void Dispose()
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            process.WaitForExit();
            process.Dispose();
        }
    }
}
