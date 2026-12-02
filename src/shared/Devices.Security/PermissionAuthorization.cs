using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.IdentityModel.Tokens;
using System.Security.Claims;

namespace Devices.Security;

public static class PermissionAuthorization
{
    public const string PermissionClaim = "permissions";
    public const string MfaRequiredClaim = "https://devices.example/mfa_required";
    public const string MfaAuthenticatedClaim = "https://devices.example/mfa_authenticated";
    public const string UserAccountIdClaim = "https://devices.example/user_account_id";

    public static bool HasPermission(ClaimsPrincipal principal, string permission) =>
        principal.FindAll(PermissionClaim).Any(claim =>
            string.Equals(claim.Value, permission, StringComparison.Ordinal));

    public static bool HasMfaAuthentication(ClaimsPrincipal principal) =>
        HasVerifiedMfaAuthentication(principal) ||
        principal.FindAll(MfaRequiredClaim).Any(claim =>
            string.Equals(claim.Value, "true", StringComparison.OrdinalIgnoreCase));

    public static bool HasMfaAuthenticationMethod(ClaimsPrincipal principal) =>
        principal.FindAll("amr").Any(claim =>
            string.Equals(claim.Value, "mfa", StringComparison.Ordinal));

    public static bool HasVerifiedMfaAuthentication(ClaimsPrincipal principal)
    {
        if (HasMfaAuthenticationMethod(principal)) return true;
        var claims = principal.FindAll(MfaAuthenticatedClaim).ToArray();
        return claims.Length == 1 && string.Equals(claims[0].Value, "true", StringComparison.Ordinal);
    }

    public static bool HasAuthorizedPermission(ClaimsPrincipal principal, string permission) =>
        HasPermission(principal, permission) &&
        (permission is not ("accounts:admin" or "building:edit") || HasMfaAuthentication(principal));

    public static bool IsMachineToken(ClaimsPrincipal principal) =>
        principal.FindAll("gty").Any(claim =>
            string.Equals(claim.Value, "client-credentials", StringComparison.Ordinal)) ||
        principal.FindFirst("sub")?.Value.EndsWith("@clients", StringComparison.Ordinal) == true;

    public static bool TryGetUserAccountId(ClaimsPrincipal principal, out Guid userAccountId)
    {
        userAccountId = default;
        if (IsMachineToken(principal)) return false;
        var claims = principal.FindAll(UserAccountIdClaim).ToArray();
        return claims.Length == 1 &&
            Guid.TryParseExact(claims[0].Value, "D", out userAccountId) &&
            userAccountId != Guid.Empty;
    }
}

public static class SecurityServiceCollectionExtensions
{
    public static IServiceCollection AddDevicesJwtSecurity(
        this IServiceCollection services,
        IConfiguration configuration,
        IHostEnvironment environment)
    {
        var authority = Required(configuration, "Security:Authority");
        var audience = Required(configuration, "Security:Audience");
        var requireHttpsMetadata = configuration.GetValue("Security:RequireHttpsMetadata", true);
        if (!requireHttpsMetadata && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("HTTPS metadata may be disabled only for the test OIDC issuer.");

        services
            .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
            .AddJwtBearer(options =>
            {
                options.Authority = authority;
                options.Audience = audience;
                options.MapInboundClaims = false;
                options.RequireHttpsMetadata = requireHttpsMetadata;
                options.TokenValidationParameters = new TokenValidationParameters
                {
                    ValidateIssuer = true,
                    ValidIssuer = authority,
                    ValidateAudience = true,
                    ValidAudience = audience,
                    ValidateLifetime = true,
                    RequireExpirationTime = true,
                    RequireSignedTokens = true,
                    NameClaimType = "name"
                };
            });

        services.AddAuthorization(options =>
        {
            options.FallbackPolicy = new AuthorizationPolicyBuilder()
                .RequireAuthenticatedUser()
                .Build();

            foreach (var permission in new[]
                     {
                         "telemetry:read",
                         "simulator:read",
                         "simulator:mutate",
                         "building:edit",
                         "accounts:admin",
                         "sessions:revoke",
                         "buildings:create",
                         "accounts:invite"
                     })
            {
                options.AddPolicy(permission, policy =>
                    policy.RequireAssertion(context =>
                        PermissionAuthorization.HasAuthorizedPermission(context.User, permission)));
            }
        });

        return services;
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");
}
