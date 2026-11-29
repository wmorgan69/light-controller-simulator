using System.Security.Claims;
using Devices.Security;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;

public sealed class AuthorizationPolicyTests
{
    [Fact]
    public async Task FallbackRequiresAuthenticationAndEveryDeclaredPermissionIsExact()
    {
        var configuration = new ConfigurationManager
        {
            ["Security:Authority"] = "https://issuer.example/",
            ["Security:Audience"] = "https://devices-api.example"
        };
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddDevicesJwtSecurity(configuration, new TestEnvironment());
        await using var provider = services.BuildServiceProvider();
        var authorizer = provider.GetRequiredService<IAuthorizationService>();
        var fallback = provider.GetRequiredService<IOptions<AuthorizationOptions>>().Value.FallbackPolicy!;

        var anonymous = new ClaimsPrincipal(new ClaimsIdentity());
        Assert.False((await authorizer.AuthorizeAsync(anonymous, null, fallback)).Succeeded);

        var authenticated = new ClaimsPrincipal(new ClaimsIdentity(
            [
                new Claim("sub", "user"),
                new Claim("permissions", "accounts:administrator"),
                new Claim("amr", "mfa")
            ],
            "test"));
        Assert.True((await authorizer.AuthorizeAsync(authenticated, null, fallback)).Succeeded);
        Assert.False((await authorizer.AuthorizeAsync(authenticated, null, "accounts:admin")).Succeeded);
        var administratorWithoutMfa = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("permissions", "accounts:admin")], "test"));
        Assert.False((await authorizer.AuthorizeAsync(
            administratorWithoutMfa, null, "accounts:admin")).Succeeded);
        var administratorWithProviderMfaClaim = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("permissions", "accounts:admin"),
             new Claim(PermissionAuthorization.MfaRequiredClaim, "true")], "test"));
        Assert.True((await authorizer.AuthorizeAsync(
            administratorWithProviderMfaClaim, null, "accounts:admin")).Succeeded);
        var providerMfaWithoutAdministratorPermission = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(PermissionAuthorization.MfaRequiredClaim, "true")], "test"));
        Assert.False((await authorizer.AuthorizeAsync(
            providerMfaWithoutAdministratorPermission, null, "accounts:admin")).Succeeded);

        var permissions = new[]
        {
            "telemetry:read", "simulator:read", "simulator:mutate", "building:edit",
            "accounts:admin", "sessions:revoke", "buildings:create", "accounts:invite"
        };
        foreach (var permission in permissions)
        {
            var claims = new List<Claim> { new("permissions", permission) };
            if (permission is "accounts:admin" or "building:edit")
                claims.Add(new Claim("amr", "mfa"));
            var principal = new ClaimsPrincipal(new ClaimsIdentity(claims, "test"));
            Assert.True((await authorizer.AuthorizeAsync(principal, null, permission)).Succeeded);
        }
    }

    [Fact]
    public void MissingAuthorityOrAudienceFailsClosedAtRegistration()
    {
        var services = new ServiceCollection();
        Assert.Throws<InvalidOperationException>(() =>
            services.AddDevicesJwtSecurity(new ConfigurationManager(), new TestEnvironment()));
    }

    private sealed class TestEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = Environments.Production;
        public string ApplicationName { get; set; } = "Devices.Security.Tests";
        public string ContentRootPath { get; set; } = Environment.CurrentDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
