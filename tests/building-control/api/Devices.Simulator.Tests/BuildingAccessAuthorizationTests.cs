using System.Net;
using System.Security.Claims;
using System.Text.Json;
using Devices.Security;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

public sealed class BuildingAccessAuthorizationTests
{
    private static readonly Guid BuildingId = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c516");
    private static readonly Guid UserId = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c517");

    [Fact]
    public async Task RoleHierarchySeparatesViewerAndOperatorActionsAndHidesNonMembership()
    {
        var access = new FakeBuildingAccessResolver { Role = BuildingRole.Viewer };
        await using var app = CreateApp(access);
        await app.StartAsync();
        using var viewer = CreateClient(app, userAccountId: UserId.ToString("D"));

        using var view = await viewer.GetAsync(BuildingPath("building-view"));
        using var mutation = await viewer.PostAsync(BuildingPath("scenarios/reset"), null);
        using var unclassifiedMutation = await viewer.PostAsync(BuildingPath("unclassified-change"), null);
        Assert.Equal(HttpStatusCode.OK, view.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, mutation.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, unclassifiedMutation.StatusCode);

        access.Role = BuildingRole.Operator;
        using var operatorClient = CreateClient(app, userAccountId: UserId.ToString("D"));
        using var allowedMutation = await operatorClient.PostAsync(BuildingPath("scenarios/reset"), null);
        Assert.Equal(HttpStatusCode.OK, allowedMutation.StatusCode);

        access.Role = null;
        using var nonMember = CreateClient(app, userAccountId: UserId.ToString("D"));
        using var missingBuilding = await nonMember.GetAsync(BuildingPath("building-view"));
        using var nonexistentBuilding = await nonMember.GetAsync(
            $"/api/buildings/{Guid.NewGuid():D}/building-view");
        Assert.Equal(HttpStatusCode.NotFound, missingBuilding.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, nonexistentBuilding.StatusCode);
    }

    [Fact]
    public async Task EditorReadsNeedRoleButEditorWritesNeedVerifiedMfaProof()
    {
        var access = new FakeBuildingAccessResolver { Role = BuildingRole.Operator };
        await using var app = CreateApp(access);
        await app.StartAsync();
        using var operatorClient = CreateClient(app, userAccountId: UserId.ToString("D"), mfa: true);
        using var deniedByRole = await operatorClient.GetAsync(BuildingPath("building-editor"));
        Assert.Equal(HttpStatusCode.Forbidden, deniedByRole.StatusCode);

        access.Role = BuildingRole.Editor;
        using var editorWithoutMfa = CreateClient(app, userAccountId: UserId.ToString("D"));
        using var mfaRequired = await editorWithoutMfa.GetAsync(BuildingPath("building-editor"));
        Assert.Equal(HttpStatusCode.OK, mfaRequired.StatusCode);
        using var writeMfaRequired = await editorWithoutMfa.PostAsync(BuildingPath("building-editor/save"), null);
        Assert.Equal(HttpStatusCode.Forbidden, writeMfaRequired.StatusCode);
        using var problem = JsonDocument.Parse(await writeMfaRequired.Content.ReadAsStringAsync());
        Assert.Equal("urn:devices:problem:mfa-required",
            problem.RootElement.GetProperty("type").GetString());

        using var requiredClaimOnly = CreateClient(
            app, userAccountId: UserId.ToString("D"), mfaRequiredClaim: true);
        using var stillRequiresMfa = await requiredClaimOnly.PostAsync(BuildingPath("building-editor/save"), null);
        Assert.Equal(HttpStatusCode.Forbidden, stillRequiresMfa.StatusCode);

        using var editor = CreateClient(app, userAccountId: UserId.ToString("D"), mfa: true);
        using var allowed = await editor.GetAsync(BuildingPath("building-editor"));
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
        using var allowedWrite = await editor.PostAsync(BuildingPath("building-editor/save"), null);
        Assert.Equal(HttpStatusCode.OK, allowedWrite.StatusCode);

        using var verified = CreateClient(app, userAccountId: UserId.ToString("D"));
        verified.DefaultRequestHeaders.Add("X-Test-Mfa-Authenticated", "true");
        using var allowedByProof = await verified.GetAsync(BuildingPath("building-editor"));
        Assert.Equal(HttpStatusCode.OK, allowedByProof.StatusCode);
    }

    [Theory]
    [InlineData("false")]
    [InlineData("TRUE")]
    [InlineData("")]
    [InlineData("true|true")]
    public async Task InvalidVerifiedMfaProofDoesNotGrantEditorAccess(string value)
    {
        await using var app = CreateApp(new FakeBuildingAccessResolver { Role = BuildingRole.Editor });
        await app.StartAsync();
        using var client = CreateClient(app, userAccountId: UserId.ToString("D"));
        client.DefaultRequestHeaders.Add("X-Test-Mfa-Authenticated", value);
        using var response = await client.PostAsync(BuildingPath("building-editor/save"), null);
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task UnclassifiedEndpointsDenyEvenOwnersAndOwnerRoutesRequireMfa()
    {
        var access = new FakeBuildingAccessResolver { Role = BuildingRole.Owner };
        await using var app = CreateApp(access);
        await app.StartAsync();
        using var owner = CreateClient(app, userAccountId: UserId.ToString("D"), mfa: true);
        using var get = await owner.GetAsync(BuildingPath("unclassified-read"));
        using var post = await owner.PostAsync(BuildingPath("unclassified-change"), null);
        using var anonymousEndpoint = await owner.GetAsync(BuildingPath("unclassified-anonymous"));
        using var malformedBuilding = await owner.GetAsync("/api/buildings/not-a-guid/unclassified-id");
        using var wrongMethod = await owner.DeleteAsync(BuildingPath("building-view"));
        Assert.Contains(wrongMethod.StatusCode, new[] { HttpStatusCode.MethodNotAllowed, HttpStatusCode.Forbidden });
        Assert.Equal(HttpStatusCode.Forbidden, get.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, post.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, anonymousEndpoint.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, malformedBuilding.StatusCode);

        using var withoutMfa = CreateClient(app, userAccountId: UserId.ToString("D"));
        using var denied = await withoutMfa.GetAsync(BuildingPath("membership"));
        using var allowed = await owner.GetAsync(BuildingPath("membership"));
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        Assert.Equal(HttpStatusCode.OK, allowed.StatusCode);
        access.Role = BuildingRole.Editor;
        using var editorDenied = await owner.GetAsync(BuildingPath("membership"));
        Assert.Equal(HttpStatusCode.Forbidden, editorDenied.StatusCode);
    }

    [Theory]
    [InlineData(false, null)]
    [InlineData(true, "not-a-guid")]
    [InlineData(true, "{0195b7d0-96d1-7b11-9d8a-7744b0d1c517}")]
    [InlineData(true, "")]
    [InlineData(true, "00000000-0000-0000-0000-000000000000")]
    [InlineData(true, "0195b7d0-96d1-7b11-9d8a-7744b0d1c517|0195b7d0-96d1-7b11-9d8a-7744b0d1c517")]
    public async Task UserScopedRoutesRejectAbsentOrInvalidTrustedAccountClaims(
        bool authenticated,
        string? userAccountId)
    {
        await using var app = CreateApp(new FakeBuildingAccessResolver { Role = BuildingRole.Owner });
        await app.StartAsync();
        using var client = CreateClient(app, authenticated, userAccountId);

        using var response = await client.GetAsync(BuildingPath("building-view"));
        Assert.Equal(authenticated ? HttpStatusCode.Forbidden : HttpStatusCode.Unauthorized,
            response.StatusCode);
    }

    [Fact]
    public async Task MachineTokensOnlyReachDiscoveryAndControllerSnapshot()
    {
        await using var app = CreateApp(new FakeBuildingAccessResolver { Role = BuildingRole.Owner });
        await app.StartAsync();
        using var machine = CreateClient(app, machine: true, permissions: "simulator:read");

        using var discovery = await machine.GetAsync("/api/buildings/discovery");
        using var snapshot = await machine.GetAsync(BuildingPath("controller-snapshot"));
        using var userRead = await machine.GetAsync(BuildingPath("building-view"));
        using var userList = await machine.GetAsync("/api/buildings");
        Assert.Equal(HttpStatusCode.OK, discovery.StatusCode);
        Assert.Equal(HttpStatusCode.OK, snapshot.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, userRead.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, userList.StatusCode);

        using var machineWithoutPermission = CreateClient(app, machine: true);
        using var deniedSnapshot = await machineWithoutPermission.GetAsync(BuildingPath("controller-snapshot"));
        using var deniedDiscovery = await machineWithoutPermission.GetAsync("/api/buildings/discovery");
        Assert.Equal(HttpStatusCode.Forbidden, deniedSnapshot.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, deniedDiscovery.StatusCode);

        using var owner = CreateClient(app, userAccountId: UserId.ToString("D"),
            permissions: "simulator:read", mfa: true);
        using var userSnapshot = await owner.GetAsync(BuildingPath("controller-snapshot"));
        using var userDiscovery = await owner.GetAsync("/api/buildings/discovery");
        Assert.Equal(HttpStatusCode.Forbidden, userSnapshot.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, userDiscovery.StatusCode);
    }

    [Fact]
    public async Task IdentityClaimCannotTurnMachineTokenIntoAUser()
    {
        await using var app = CreateApp(new FakeBuildingAccessResolver { Role = BuildingRole.Owner });
        await app.StartAsync();
        using var machine = CreateClient(app, machine: true, userAccountId: UserId.ToString("D"),
            permissions: "simulator:read");

        using var response = await machine.GetAsync(BuildingPath("building-view"));

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task UnnamespacedAccountIdClaimIsNotTrusted()
    {
        await using var app = CreateApp(new FakeBuildingAccessResolver { Role = BuildingRole.Owner });
        await app.StartAsync();
        using var client = CreateClient(app, authenticated: false);
        client.DefaultRequestHeaders.Add("X-Test-Authenticated", "true");
        client.DefaultRequestHeaders.Add("X-Test-Unnamespaced-User-Account-Id", UserId.ToString("D"));

        using var response = await client.GetAsync(BuildingPath("building-view"));

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public void ClientCredentialSubjectIsClassifiedAsMachineEvenWithoutGrantTypeClaim()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "instrumentation@clients")], "test"));

        Assert.True(PermissionAuthorization.IsMachineToken(principal));
        Assert.False(PermissionAuthorization.TryGetUserAccountId(principal, out _));
    }

    [Fact]
    public async Task FailedRoleLookupReturnsUnavailableRatherThanAllowingTheRequest()
    {
        var access = new FakeBuildingAccessResolver { Failure = new HttpRequestException("offline") };
        await using var app = CreateApp(access);
        await app.StartAsync();
        using var client = CreateClient(app, userAccountId: UserId.ToString("D"));

        using var response = await client.GetAsync(BuildingPath("building-view"));

        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
    }

    private static string BuildingPath(string suffix) =>
        $"/api/buildings/{BuildingId:D}/{suffix}";

    private static WebApplication CreateApp(FakeBuildingAccessResolver access)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            EnvironmentName = "Testing"
        });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Configuration["Security:Authority"] = "https://issuer.example/";
        builder.Configuration["Security:Audience"] = "https://devices-api.example";
        builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
        builder.Services.AddAuthentication("test")
            .AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>("test", _ => { });
        builder.Services.AddSingleton<IBuildingAccessResolver>(access);
        builder.Services.AddSingleton(new BuildingAuthorizationOptions(
            AllowMachineSnapshots: true, AllowMachineDiscovery: true));

        var app = builder.Build();
        app.UseRouting();
        app.UseAuthentication();
        app.UseAuthorization();
        app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
        app.MapGet("/api/buildings/discovery", (HttpContext context) =>
                PermissionAuthorization.IsMachineToken(context.User) &&
                PermissionAuthorization.HasPermission(context.User, "simulator:read")
                    ? Results.Ok()
                    : Results.Forbid())
            .RequireAuthorization();
        app.MapGet("/api/buildings/{buildingId:guid}/controller-snapshot", () => Results.Ok())
            .RequireAuthorization(policy => policy.RequireAssertion(context =>
                PermissionAuthorization.IsMachineToken(context.User) &&
                PermissionAuthorization.HasPermission(context.User, "simulator:read")));
        app.MapGet("/api/buildings/{buildingId:guid}/building-view", () => Results.Ok())
            .RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/access", (HttpContext context) =>
            Results.Ok(BuildingAuthorizationContext.GetRole(context))).RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/building-editor", () => Results.Ok())
            .RequireBuildingAccess(BuildingRole.Editor, allowEditorReadWithoutMfa: true);
        app.MapPost("/api/buildings/{buildingId:guid}/building-editor/save", () => Results.Ok())
            .RequireBuildingAccess(BuildingRole.Editor);
        app.MapPost("/api/buildings/{buildingId:guid}/scenarios/reset", () => Results.Ok())
            .RequireBuildingAccess(BuildingRole.Operator);
        app.MapGet("/api/buildings/{buildingId:guid}/membership", () => Results.Ok())
            .RequireBuildingAccess(BuildingRole.Owner);
        app.MapGet("/api/buildings/{buildingId:guid}/unclassified-read", () => Results.Ok())
            .RequireAuthorization();
        app.MapGet("/api/buildings/{buildingId:guid}/unclassified-anonymous", () => Results.Ok())
            .AllowAnonymous();
        app.MapGet("/api/buildings/{buildingId}/unclassified-id", () => Results.Ok())
            .AllowAnonymous();
        app.MapPost("/api/buildings/{buildingId:guid}/unclassified-change", () => Results.Ok())
            .RequireAuthorization();
        app.MapGet("/api/buildings", () => Results.Ok()).RequireAuthorization();
        return app;
    }

    private static HttpClient CreateClient(
        WebApplication app,
        bool authenticated = true,
        string? userAccountId = null,
        bool machine = false,
        bool mfa = false,
        bool mfaRequiredClaim = false,
        string? permissions = null)
    {
        var address = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        var client = new HttpClient { BaseAddress = new Uri(address) };
        if (!authenticated) return client;
        client.DefaultRequestHeaders.Add("X-Test-Authenticated", "true");
        if (userAccountId is not null)
            client.DefaultRequestHeaders.Add("X-Test-User-Account-Id", userAccountId);
        if (machine) client.DefaultRequestHeaders.Add("X-Test-Machine", "true");
        if (mfa) client.DefaultRequestHeaders.Add("X-Test-Mfa", "true");
        if (mfaRequiredClaim) client.DefaultRequestHeaders.Add("X-Test-Mfa-Required", "true");
        if (permissions is not null)
            client.DefaultRequestHeaders.Add("X-Test-Permissions", permissions);
        return client;
    }

    private sealed class FakeBuildingAccessResolver : IBuildingAccessResolver
    {
        public BuildingRole? Role { get; set; }
        public Exception? Failure { get; set; }

        public Task<BuildingRole?> GetRoleAsync(
            Guid buildingId,
            Guid userAccountId,
            CancellationToken cancellationToken) =>
            Failure is null
                ? Task.FromResult(Role)
                : Task.FromException<BuildingRole?>(Failure);
    }

    private sealed class TestAuthenticationHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger,
        System.Text.Encodings.Web.UrlEncoder encoder) :
        AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            if (Request.Headers["X-Test-Authenticated"] != "true")
                return Task.FromResult(AuthenticateResult.NoResult());

            var claims = new List<Claim>();
            foreach (var id in Request.Headers["X-Test-User-Account-Id"]
                         .ToString().Split('|', StringSplitOptions.RemoveEmptyEntries))
                claims.Add(new(PermissionAuthorization.UserAccountIdClaim, id));
            if (Request.Headers["X-Test-Machine"] == "true")
                claims.Add(new("gty", "client-credentials"));
            if (Request.Headers["X-Test-Unnamespaced-User-Account-Id"] is { Count: > 0 } unnamespaced)
                claims.Add(new("user_account_id", unnamespaced.ToString()));
            if (Request.Headers["X-Test-Mfa"] == "true")
                claims.Add(new("amr", "mfa"));
            if (Request.Headers["X-Test-Mfa-Required"] == "true")
                claims.Add(new(PermissionAuthorization.MfaRequiredClaim, "true"));
            if (Request.Headers.ContainsKey("X-Test-Mfa-Authenticated"))
                foreach (var proof in Request.Headers["X-Test-Mfa-Authenticated"].ToString().Split('|'))
                    claims.Add(new(PermissionAuthorization.MfaAuthenticatedClaim, proof));
            foreach (var permission in Request.Headers["X-Test-Permissions"]
                         .ToString().Split(',', StringSplitOptions.RemoveEmptyEntries))
                claims.Add(new(PermissionAuthorization.PermissionClaim, permission));

            var identity = new ClaimsIdentity(claims, Scheme.Name);
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
        }
    }
}
