using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using Devices.Security;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.IdentityModel.Tokens;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

public sealed class LocalJwtIssuer : IAsyncDisposable
{
    private readonly RSA signingKey;
    private readonly string keyId;
    private readonly WebApplication app;

    public string Authority { get; }
    public const string Audience = "https://devices-api.test";

    public static async Task<LocalJwtIssuer> StartAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        var app = builder.Build();
        var signingKey = RSA.Create(2048);
        var keyId = Guid.NewGuid().ToString("N");
        var authority = "";
        var parameters = signingKey.ExportParameters(false);
        app.MapGet("/.well-known/openid-configuration", () => Results.Json(new
        {
            issuer = authority,
            jwks_uri = new Uri(new Uri(authority), "jwks").ToString()
        }));
        app.MapGet("/jwks", () => Results.Json(new
        {
            keys = new[]
            {
                new
                {
                    kty = "RSA",
                    use = "sig",
                    alg = "RS256",
                    kid = keyId,
                    n = Base64UrlEncoder.Encode(parameters.Modulus!),
                    e = Base64UrlEncoder.Encode(parameters.Exponent!)
                }
            }
        }));
        await app.StartAsync();
        authority = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single().TrimEnd('/') + "/";
        return new LocalJwtIssuer(app, signingKey, keyId, authority);
    }

    private LocalJwtIssuer(WebApplication app, RSA signingKey, string keyId, string authority)
    {
        this.app = app;
        this.signingKey = signingKey;
        this.keyId = keyId;
        Authority = authority;
    }

    public string CreateToken(
        IEnumerable<string> permissions,
        bool mfa = true,
        Guid? userAccountId = null,
        bool machine = false,
        string? email = null,
        bool emailVerified = true)
    {
        var claims = permissions.Select(permission => new Claim("permissions", permission)).ToList();
        claims.Add(new Claim(JwtRegisteredClaimNames.Sub,
            machine ? "instrumentation@clients" : "auth0|phase3-test-user"));
        if (machine) claims.Add(new Claim("gty", "client-credentials"));
        if (userAccountId is { } accountId)
            claims.Add(new Claim(PermissionAuthorization.UserAccountIdClaim, accountId.ToString("D")));
        if (email is not null)
        {
            claims.Add(new Claim("https://devices.example/email", email));
            claims.Add(new Claim("https://devices.example/email_verified", emailVerified ? "true" : "false"));
        }
        if (mfa) claims.Add(new Claim("amr", "mfa"));
        var credentials = new SigningCredentials(
            new RsaSecurityKey(signingKey) { KeyId = keyId },
            SecurityAlgorithms.RsaSha256);
        var token = new JwtSecurityToken(Authority, Audience, claims,
            expires: DateTime.UtcNow.AddMinutes(5), signingCredentials: credentials);
        return new JwtSecurityTokenHandler().WriteToken(token);
    }

    public async ValueTask DisposeAsync()
    {
        await app.DisposeAsync();
        signingKey.Dispose();
    }
}
