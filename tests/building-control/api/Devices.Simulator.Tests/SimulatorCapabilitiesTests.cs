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

public sealed class SimulatorCapabilitiesTests
{
    private const string BuildingId = "0195b7d0-96d1-7b11-9d8a-7744b0d1c516";
    private static readonly Guid AccountId = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c517");

    [Fact]
    public async Task AnonymousCapabilitiesAreUnauthorizedAndLiveHealthIsExplicitlyAnonymous()
    {
        var (app, _) = CreateApp(BuildingRole.Viewer);
        await using (app)
        {
            await app.StartAsync();
            using var client = CreateClient(app);

            using var capabilities = await client.GetAsync($"/api/buildings/{BuildingId}/capabilities");
            using var health = await client.GetAsync("/health/live");

            Assert.Equal(HttpStatusCode.Unauthorized, capabilities.StatusCode);
            Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        }
    }

    [Theory]
    [InlineData(BuildingRole.Viewer, false, false, false, false, false)]
    [InlineData(BuildingRole.Operator, true, false, false, false, false)]
    [InlineData(BuildingRole.Editor, true, false, true, true, false)]
    [InlineData(BuildingRole.Editor, true, true, false, true, false)]
    [InlineData(BuildingRole.Owner, true, false, true, true, false)]
    [InlineData(BuildingRole.Owner, true, true, false, true, true)]
    public async Task CapabilitiesReflectTheLocalBuildingRole(
        BuildingRole role,
        bool expectedMutations,
        bool mfa,
        bool expectedEditorMfaRequired,
        bool expectedEditor,
        bool expectedOwner)
    {
        var (app, _) = CreateApp(role);
        await using (app)
        {
            await app.StartAsync();
            using var client = CreateClient(app, authenticated: true, mfa);

            using var response = await client.GetAsync($"/api/buildings/{BuildingId}/capabilities");
            response.EnsureSuccessStatusCode();
            Assert.True(response.Headers.CacheControl?.NoStore);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.Equal(role.ToString().ToLowerInvariant(), json.RootElement.GetProperty("role").GetString());
            Assert.Equal(expectedMutations, json.RootElement.GetProperty("mutationsAllowed").GetBoolean());
            Assert.Equal(expectedEditor, json.RootElement.GetProperty("editorAllowed").GetBoolean());
            Assert.Equal(expectedEditorMfaRequired, json.RootElement.GetProperty("editorMfaRequired").GetBoolean());
            Assert.Equal(expectedOwner, json.RootElement.GetProperty("ownerAllowed").GetBoolean());
        }
    }

    [Fact]
    public async Task EditorCapabilitySeparatesDraftAccessFromMfaRequiredForWrites()
    {
        var (app, _) = CreateApp(BuildingRole.Editor);
        await using (app)
        {
            await app.StartAsync();
            using var client = CreateClient(app, authenticated: true);

            using var response = await client.GetAsync($"/api/buildings/{BuildingId}/capabilities");
            response.EnsureSuccessStatusCode();
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.True(json.RootElement.GetProperty("editorAllowed").GetBoolean());
            Assert.True(json.RootElement.GetProperty("editorMfaRequired").GetBoolean());
        }
    }

    [Theory]
    [InlineData(BuildingRole.Editor)]
    [InlineData(BuildingRole.Owner)]
    public async Task CompletedLoginMfaProofEnablesEditingWithoutAnotherChallenge(BuildingRole role)
    {
        var (app, _) = CreateApp(role);
        await using (app)
        {
            await app.StartAsync();
            using var client = CreateClient(app, authenticated: true);
            client.DefaultRequestHeaders.Add("X-Test-Mfa-Authenticated", "true");
            using var response = await client.GetAsync($"/api/buildings/{BuildingId}/capabilities");
            response.EnsureSuccessStatusCode();
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.True(json.RootElement.GetProperty("editorAllowed").GetBoolean());
            Assert.Equal(role == BuildingRole.Owner, json.RootElement.GetProperty("ownerAllowed").GetBoolean());
        }
    }

    private static (WebApplication App, FakeAccessResolver Resolver) CreateApp(BuildingRole role)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Configuration["Security:Authority"] = "https://issuer.example/";
        builder.Configuration["Security:Audience"] = "https://devices-api.example";
        builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
        builder.Services.AddAuthentication("test")
            .AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>("test", _ => { });
        var resolver = new FakeAccessResolver(role);
        builder.Services.AddSingleton<IBuildingAccessResolver>(resolver);
        builder.Services.AddSingleton(new BuildingAuthorizationOptions(
            AllowMachineSnapshots: true, AllowMachineDiscovery: true));

        var app = builder.Build();
        app.UseRouting();
        app.UseAuthentication();
        app.UseAuthorization();
        app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
        SimulatorCapabilities.Map(app, _ => true);
        app.MapGet("/health/live", () => Results.Ok()).AllowAnonymous();
        return (app, resolver);
    }

    private static HttpClient CreateClient(WebApplication app, bool authenticated = false, bool mfa = false)
    {
        var address = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        var client = new HttpClient { BaseAddress = new Uri(address) };
        if (authenticated)
        {
            client.DefaultRequestHeaders.Add("X-Test-Authenticated", "true");
            client.DefaultRequestHeaders.Add("X-Test-User-Account-Id", AccountId.ToString("D"));
            if (mfa) client.DefaultRequestHeaders.Add("X-Test-Mfa", "true");
        }
        return client;
    }

    private sealed class FakeAccessResolver(BuildingRole role) : IBuildingAccessResolver
    {
        public Task<BuildingRole?> GetRoleAsync(
            Guid buildingId,
            Guid userAccountId,
            CancellationToken cancellationToken) => Task.FromResult<BuildingRole?>(role);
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

            var claims = new List<Claim>
            {
                new(PermissionAuthorization.UserAccountIdClaim,
                    Request.Headers["X-Test-User-Account-Id"].ToString())
            };
            if (Request.Headers["X-Test-Mfa"] == "true")
                claims.Add(new("amr", "mfa"));
            if (Request.Headers["X-Test-Mfa-Authenticated"] == "true")
                claims.Add(new(PermissionAuthorization.MfaAuthenticatedClaim, "true"));
            var identity = new ClaimsIdentity(claims, Scheme.Name);
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
        }
    }
}
