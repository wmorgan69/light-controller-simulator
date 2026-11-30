using System.Net;
using System.Security.Claims;
using Devices.Security;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

[Collection(TelemetryDatabaseCollection.Name)]
public sealed class InstrumentationApiAuthorizationTests
{
    [Fact]
    public async Task TelemetryRoutesRequireTheReadPermissionAndAcceptIt()
    {
        TelemetryTestDatabase.Reset();
        var configuration = TelemetryTestDatabase.Configuration(new Dictionary<string, string?>
        {
            ["Security:Authority"] = "https://issuer.example/",
            ["Security:Audience"] = "https://devices-api.example",
            ["Auth0:Domain"] = "issuer.example",
            ["Auth0:InstrumentationClientId"] = "instrumentation",
            ["Auth0:InstrumentationClientSecret"] = "test-secret"
        });
        var store = new TelemetryStore(configuration);
        var stores = new TelemetryStoreRegistry(TelemetryTestDatabase.BuildingId, store);
        var subscriber = new TelemetrySubscriber(
            NullLogger<TelemetrySubscriber>.Instance, configuration, stores,
            new TestInstrumentationTokenProvider());
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Testing" });
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        builder.Services.AddDevicesJwtSecurity(configuration, builder.Environment);
        builder.Services.AddAuthentication("test")
            .AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>("test", _ => { });
        builder.Services.AddSingleton<IBuildingAccessResolver>(
            new TestAccessResolver(BuildingRole.Viewer));
        builder.Services.AddSingleton(new BuildingAuthorizationOptions(
            AllowMachineSnapshots: false, AllowMachineDiscovery: false));
        builder.Services.AddSingleton(stores);
        builder.Services.AddSingleton(subscriber);
        var app = builder.Build();
        app.UseRouting();
        app.UseAuthentication();
        app.UseAuthorization();
        app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
        TelemetryApiEndpoints.Map(app);
        await app.StartAsync();
        try
        {
            var address = app.Services.GetRequiredService<Microsoft.AspNetCore.Hosting.Server.IServer>()
                .Features.Get<Microsoft.AspNetCore.Hosting.Server.Features.IServerAddressesFeature>()!
                .Addresses.Single();
            using var client = new HttpClient { BaseAddress = new Uri(address) };
            var path = $"/api/buildings/{TelemetryTestDatabase.BuildingId:D}/telemetry";
            using var anonymous = await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);

            using var missingClaim = new HttpRequestMessage(HttpMethod.Get, path);
            missingClaim.Headers.Add("X-Test-Authenticated", "true");
            using var forbidden = await client.SendAsync(missingClaim);
            Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);

            using var authorized = new HttpRequestMessage(HttpMethod.Get, path);
            authorized.Headers.Add("X-Test-Authenticated", "true");
            authorized.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var success = await client.SendAsync(authorized);
            Assert.Equal(HttpStatusCode.OK, success.StatusCode);

            using var machine = new HttpRequestMessage(HttpMethod.Get, path);
            machine.Headers.Add("X-Test-Authenticated", "true");
            machine.Headers.Add("X-Test-Machine", "true");
            machine.Headers.Add("X-Test-Permissions", "simulator:read");
            using var machineDenied = await client.SendAsync(machine);
            Assert.Equal(HttpStatusCode.Forbidden, machineDenied.StatusCode);
        }
        finally
        {
            await app.DisposeAsync();
        }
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
            var claims = Request.Headers["X-Test-Permissions"].ToString()
                .Split(',', StringSplitOptions.RemoveEmptyEntries)
                .Select(permission => new Claim("permissions", permission))
                .ToList();
            if (Request.Headers["X-Test-User-Account-Id"] is { Count: > 0 } userId)
                claims.Add(new Claim(PermissionAuthorization.UserAccountIdClaim, userId.ToString()));
            if (Request.Headers["X-Test-Machine"] == "true")
                claims.Add(new Claim("gty", "client-credentials"));
            var identity = new ClaimsIdentity(claims, Scheme.Name);
            return Task.FromResult(AuthenticateResult.Success(
                new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
        }
    }

    private sealed class TestAccessResolver(BuildingRole role) : IBuildingAccessResolver
    {
        public Task<BuildingRole?> GetRoleAsync(
            Guid buildingId,
            Guid userAccountId,
            CancellationToken cancellationToken) => Task.FromResult<BuildingRole?>(role);
    }
}
