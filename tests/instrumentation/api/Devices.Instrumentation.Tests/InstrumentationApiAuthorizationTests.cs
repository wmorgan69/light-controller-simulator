using System.Net;
using System.Security.Claims;
using Devices.Contracts;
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
        var stores = new TelemetryStoreRegistry(configuration, NullLoggerFactory.Instance);
        var buildingStore = stores.GetOrCreate(TelemetryTestDatabase.BuildingId);
        var nonmemberBuildingId = Guid.NewGuid();
        _ = stores.GetOrCreate(nonmemberBuildingId);
        var oversizedControllerId = new string('c', 300);
        stores.RecordTraffic(TelemetryTestDatabase.BuildingId,
            "mqtt", oversizedControllerId, "telemetry.received", "received");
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
            new TestAccessResolver(TelemetryTestDatabase.BuildingId, BuildingRole.Viewer));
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

            var statusPath = $"/api/buildings/{TelemetryTestDatabase.BuildingId:D}/status";
            using var initialStatusRequest = new HttpRequestMessage(HttpMethod.Get, statusPath);
            initialStatusRequest.Headers.Add("X-Test-Authenticated", "true");
            initialStatusRequest.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var initialStatusResponse = await client.SendAsync(initialStatusRequest);
            Assert.Equal(HttpStatusCode.OK, initialStatusResponse.StatusCode);
            using (var initialStatusJson = System.Text.Json.JsonDocument.Parse(
                       await initialStatusResponse.Content.ReadAsStringAsync()))
                Assert.False(initialStatusJson.RootElement.GetProperty("buildingSnapshotAvailable").GetBoolean());

            Assert.True(buildingStore.ApplySnapshot(new BuildingControllerSnapshot(0, [])));
            using var currentStatusRequest = new HttpRequestMessage(HttpMethod.Get, statusPath);
            currentStatusRequest.Headers.Add("X-Test-Authenticated", "true");
            currentStatusRequest.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var currentStatusResponse = await client.SendAsync(currentStatusRequest);
            Assert.Equal(HttpStatusCode.OK, currentStatusResponse.StatusCode);
            using (var currentStatusJson = System.Text.Json.JsonDocument.Parse(
                       await currentStatusResponse.Content.ReadAsStringAsync()))
                Assert.True(currentStatusJson.RootElement.GetProperty("buildingSnapshotAvailable").GetBoolean());

            using var traffic = new HttpRequestMessage(HttpMethod.Get,
                $"/api/buildings/{TelemetryTestDatabase.BuildingId:D}/traffic");
            traffic.Headers.Add("X-Test-Authenticated", "true");
            traffic.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var trafficSuccess = await client.SendAsync(traffic);
            Assert.Equal(HttpStatusCode.OK, trafficSuccess.StatusCode);
            using var trafficJson = System.Text.Json.JsonDocument.Parse(
                await trafficSuccess.Content.ReadAsStringAsync());
            Assert.Equal(System.Text.Json.JsonValueKind.Object, trafficJson.RootElement.ValueKind);
            Assert.Equal(3, trafficJson.RootElement.EnumerateObject().Count());
            var observedAt = trafficJson.RootElement.GetProperty("observedAt").GetDateTimeOffset();
            var coverageStart = trafficJson.RootElement.GetProperty("coverageStart").GetDateTimeOffset();
            Assert.Equal(TimeSpan.Zero, observedAt.Offset);
            Assert.Equal(TimeSpan.Zero, coverageStart.Offset);
            Assert.True(observedAt >= coverageStart);
            var trafficRecord = Assert.Single(
                trafficJson.RootElement.GetProperty("records").EnumerateArray().ToArray());
            Assert.Equal("mqtt", trafficRecord.GetProperty("source").GetString());
            var loggedControllerId = trafficRecord.GetProperty("controllerId").GetString()!;
            Assert.Equal(256, loggedControllerId.Length);
            Assert.EndsWith("...", loggedControllerId, StringComparison.Ordinal);
            Assert.DoesNotContain(oversizedControllerId, loggedControllerId, StringComparison.Ordinal);
            Assert.Equal("telemetry.received", trafficRecord.GetProperty("activity").GetString());
            Assert.Equal("received", trafficRecord.GetProperty("outcome").GetString());
            Assert.Equal(7, trafficRecord.EnumerateObject().Count());
            Assert.Equal(System.Text.Json.JsonValueKind.Null,
                trafficRecord.GetProperty("responseTimeMs").ValueKind);
            Assert.NotEqual(System.Text.Json.JsonValueKind.Null,
                trafficRecord.GetProperty("timestamp").ValueKind);
            var recordTimestamp = trafficRecord.GetProperty("timestamp").GetDateTimeOffset();
            Assert.Equal(TimeSpan.Zero, recordTimestamp.Offset);
            Assert.True(observedAt >= recordTimestamp);
            Assert.False(string.IsNullOrWhiteSpace(trafficRecord.GetProperty("id").GetString()));

            using var unknownBuildingTraffic = new HttpRequestMessage(HttpMethod.Get,
                $"/api/buildings/{Guid.NewGuid():D}/traffic");
            unknownBuildingTraffic.Headers.Add("X-Test-Authenticated", "true");
            unknownBuildingTraffic.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var unknownBuildingResponse = await client.SendAsync(unknownBuildingTraffic);
            Assert.Equal(HttpStatusCode.NotFound, unknownBuildingResponse.StatusCode);

            Assert.True(stores.TryGet(nonmemberBuildingId, out _));
            using var registeredNonmemberTraffic = new HttpRequestMessage(HttpMethod.Get,
                $"/api/buildings/{nonmemberBuildingId:D}/traffic");
            registeredNonmemberTraffic.Headers.Add("X-Test-Authenticated", "true");
            registeredNonmemberTraffic.Headers.Add("X-Test-User-Account-Id", Guid.NewGuid().ToString("D"));
            using var registeredNonmemberResponse = await client.SendAsync(registeredNonmemberTraffic);
            Assert.Equal(HttpStatusCode.NotFound, registeredNonmemberResponse.StatusCode);

            using var machine = new HttpRequestMessage(HttpMethod.Get, path);
            machine.Headers.Add("X-Test-Authenticated", "true");
            machine.Headers.Add("X-Test-Machine", "true");
            machine.Headers.Add("X-Test-Permissions", "simulator:read");
            using var machineDenied = await client.SendAsync(machine);
            Assert.Equal(HttpStatusCode.Forbidden, machineDenied.StatusCode);
            using var machineTraffic = new HttpRequestMessage(HttpMethod.Get,
                $"/api/buildings/{TelemetryTestDatabase.BuildingId:D}/traffic");
            machineTraffic.Headers.Add("X-Test-Authenticated", "true");
            machineTraffic.Headers.Add("X-Test-Machine", "true");
            machineTraffic.Headers.Add("X-Test-Permissions", "simulator:read");
            using var machineTrafficDenied = await client.SendAsync(machineTraffic);
            Assert.Equal(HttpStatusCode.Forbidden, machineTrafficDenied.StatusCode);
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

    private sealed class TestAccessResolver(Guid accessibleBuildingId, BuildingRole role) : IBuildingAccessResolver
    {
        public Task<BuildingRole?> GetRoleAsync(
            Guid buildingId,
            Guid userAccountId,
            CancellationToken cancellationToken) =>
            Task.FromResult<BuildingRole?>(buildingId == accessibleBuildingId ? role : null);
    }
}
