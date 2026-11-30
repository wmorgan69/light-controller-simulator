using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Hosting;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Devices.Gateway.Persistence;

namespace Devices.Gateway.Services;

public static class OpenRedirectProtection
{
    public static bool TryGetLocalReturnUrl(string? returnUrl, out string safeReturnUrl)
    {
        safeReturnUrl = "/";
        if (string.IsNullOrWhiteSpace(returnUrl))
            return true;
        if (!returnUrl.StartsWith("/", StringComparison.Ordinal) ||
            returnUrl.StartsWith("//", StringComparison.Ordinal) ||
            returnUrl.Contains('\\') ||
            returnUrl.Any(char.IsControl) ||
            !Uri.TryCreate(new Uri("https://gateway.invalid/"), returnUrl, out var parsed) ||
            !string.Equals(parsed.Host, "gateway.invalid", StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(parsed.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            return false;
        safeReturnUrl = returnUrl;
        return true;
    }
}

public static class SignInFailureRedirect
{
    public static string Build(bool denied, string? returnUrl)
    {
        var localReturn = OpenRedirectProtection.TryGetLocalReturnUrl(returnUrl, out var safe)
            ? safe
            : "/";
        return QueryHelpers.AddQueryString(
            "/auth/sign-in-failed",
            new Dictionary<string, string?>
            {
                ["reason"] = denied ? "denied" : "unavailable",
                ["returnUrl"] = localReturn
            });
    }
}

public static class CsrfProtection
{
    public static bool HasValidHeader(IHeaderDictionary headers) =>
        headers["X-CSRF"].Count == 1 &&
        string.Equals(headers["X-CSRF"][0], "1", StringComparison.Ordinal);
}

public static class BffCookieConfiguration
{
    public static void ConfigureSessionCookie(
        CookieAuthenticationOptions options,
        bool allowHttpDevelopment)
    {
        options.Cookie.Name = allowHttpDevelopment
            ? "devices_session"
            : "__Host-devices_session";
        options.Cookie.SecurePolicy = allowHttpDevelopment
            ? CookieSecurePolicy.SameAsRequest
            : CookieSecurePolicy.Always;
        options.Cookie.HttpOnly = true;
        options.Cookie.SameSite = SameSiteMode.Lax;
        options.Cookie.Path = "/";
    }

    public static void ConfigureOpenIdConnectCookies(
        OpenIdConnectOptions options,
        bool allowHttpDevelopment)
    {
        options.ResponseMode = allowHttpDevelopment
            ? OpenIdConnectResponseMode.Query
            : OpenIdConnectResponseMode.FormPost;
        var securePolicy = allowHttpDevelopment
            ? CookieSecurePolicy.SameAsRequest
            : CookieSecurePolicy.Always;
        var sameSite = allowHttpDevelopment ? SameSiteMode.Lax : SameSiteMode.None;

        options.CorrelationCookie.SecurePolicy = securePolicy;
        options.CorrelationCookie.SameSite = sameSite;
        options.CorrelationCookie.Path = "/";
        options.NonceCookie.SecurePolicy = securePolicy;
        options.NonceCookie.SameSite = sameSite;
        options.NonceCookie.Path = "/";
    }
}

public sealed class Auth0OidcEvents(
    IHttpClientFactory clients,
    IConfiguration configuration,
    ILogger<Auth0OidcEvents> logger) : OpenIdConnectEvents
{
    private const string FailureKindItem = "devices.signin.failure.kind";
    private const string RefreshedTokensItem = "devices.signin.refreshed.tokens";

    public override Task RedirectToIdentityProvider(RedirectContext context)
    {
        context.ProtocolMessage.SetParameter(
            "audience",
            configuration["Security:Audience"]
                ?? throw new InvalidOperationException("Security:Audience must be configured."));
        return Task.CompletedTask;
    }

    public override async Task TokenValidated(TokenValidatedContext context)
    {
        var accessToken = context.TokenEndpointResponse?.AccessToken;
        if (string.IsNullOrWhiteSpace(accessToken))
        {
            context.Fail("The identity provider did not return an access token.");
            return;
        }

        try
        {
            var account = await SyncAsync(context, accessToken);
            if (account is null || !MatchesIdentity(account, context.Principal))
            {
                context.Fail("The account synchronization response was invalid.");
                return;
            }

            if (account.RefreshRequired == true)
            {
                var tokens = context.TokenEndpointResponse!;
                if (string.IsNullOrWhiteSpace(tokens.RefreshToken))
                {
                    context.Fail("Account identity repair requires a refresh token.");
                    return;
                }
                var metadata = await context.Options.ConfigurationManager!.GetConfigurationAsync(context.HttpContext.RequestAborted);
                using var response = await context.Options.Backchannel.PostAsync(metadata.TokenEndpoint,
                    new FormUrlEncodedContent(new Dictionary<string, string>
                    {
                        ["grant_type"] = "refresh_token",
                        ["client_id"] = context.Options.ClientId!,
                        ["client_secret"] = context.Options.ClientSecret!,
                        ["refresh_token"] = tokens.RefreshToken
                    }), context.HttpContext.RequestAborted);
                if (!response.IsSuccessStatusCode)
                {
                    context.Fail("Account identity repair token refresh failed.");
                    return;
                }
                var refreshed = await response.Content.ReadFromJsonAsync<SignInRefreshResponse>(
                    cancellationToken: context.HttpContext.RequestAborted);
                if (refreshed is null || string.IsNullOrWhiteSpace(refreshed.AccessToken) ||
                    string.IsNullOrWhiteSpace(refreshed.RefreshToken) || refreshed.ExpiresIn <= 0)
                {
                    context.Fail("Account identity repair token refresh returned invalid tokens.");
                    return;
                }
                var verified = await SyncAsync(context, refreshed.AccessToken);
                if (verified is null || !MatchesIdentity(verified, context.Principal) ||
                    verified.UserId != account.UserId || verified.RefreshRequired != false)
                {
                    context.Fail("The refreshed access token does not contain the correct account identity.");
                    return;
                }
                // Keep the original response intact for OIDC at_hash validation; replace saved tokens afterward.
                context.HttpContext.Items[RefreshedTokensItem] = refreshed;
                account = verified;
            }

            var identity = context.Principal?.Identity as ClaimsIdentity;
            if (identity is null)
            {
                context.Fail("The identity provider returned no authenticated identity.");
                return;
            }
            identity.AddClaim(new Claim("user_account_id", account.UserId.ToString()));
            foreach (var permission in account.Permissions!.Distinct(StringComparer.Ordinal))
                identity.AddClaim(new Claim("permissions", permission));
        }
        catch (Exception exception) when (exception is HttpRequestException or System.Text.Json.JsonException or IOException)
        {
            logger.LogWarning("Sign-in synchronization or refresh failed ({ErrorType}).", exception.GetType().Name);
            context.Fail("Account identity synchronization is unavailable.");
        }
    }

    public override Task TicketReceived(TicketReceivedContext context)
    {
        if (context.HttpContext.Items[RefreshedTokensItem] is SignInRefreshResponse refreshed)
        {
            var properties = context.Properties!;
            var tokens = properties.GetTokens().ToDictionary(token => token.Name, token => token.Value);
            tokens["access_token"] = refreshed.AccessToken!;
            tokens["refresh_token"] = refreshed.RefreshToken!;
            tokens["expires_at"] = DateTimeOffset.UtcNow.AddSeconds(refreshed.ExpiresIn)
                .ToString("o", System.Globalization.CultureInfo.InvariantCulture);
            properties.StoreTokens(tokens.Select(pair => new AuthenticationToken
            {
                Name = pair.Key,
                Value = pair.Value
            }));
        }
        return Task.CompletedTask;
    }

    private async Task<AccountSyncResponse?> SyncAsync(TokenValidatedContext context, string accessToken)
    {
        var accountsUrl = configuration["Accounts:BaseUrl"]
            ?? throw new InvalidOperationException("Accounts:BaseUrl must be configured.");
        using var request = new HttpRequestMessage(HttpMethod.Post, $"{accountsUrl.TrimEnd('/')}/api/accounts/sync");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        using var response = await clients.CreateClient(nameof(Auth0OidcEvents))
            .SendAsync(request, context.HttpContext.RequestAborted);
        if (response.StatusCode != HttpStatusCode.OK)
        {
            logger.LogWarning("Account synchronization rejected the OIDC callback with HTTP {StatusCode}.",
                (int)response.StatusCode);
            context.HttpContext.Items[FailureKindItem] =
                response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized
                    ? "denied" : "unavailable";
            return null;
        }
        return await response.Content.ReadFromJsonAsync<AccountSyncResponse>(
            cancellationToken: context.HttpContext.RequestAborted);
    }

    private static bool MatchesIdentity(AccountSyncResponse account, ClaimsPrincipal? principal) =>
        account.UserId != Guid.Empty && account.Status == "active" &&
        account.Permissions is not null && account.RefreshRequired.HasValue &&
        !string.IsNullOrWhiteSpace(account.Subject) &&
        string.Equals(account.Subject, principal?.FindFirst("sub")?.Value, StringComparison.Ordinal);

    public override Task RemoteFailure(RemoteFailureContext context)
    {
        var denied = string.Equals(
                context.HttpContext.Request.Query["error"].ToString(),
                "access_denied",
                StringComparison.Ordinal) ||
            string.Equals(
                context.HttpContext.Items[FailureKindItem]?.ToString(),
                "denied",
                StringComparison.Ordinal);
        context.Response.Redirect(SignInFailureRedirect.Build(
            denied, context.Properties?.RedirectUri));
        context.HandleResponse();
        return Task.CompletedTask;
    }

    private sealed record AccountSyncResponse(
        [property: JsonPropertyName("userId")] Guid UserId,
        [property: JsonPropertyName("status")] string Status,
        [property: JsonPropertyName("permissions")] string[]? Permissions,
        [property: JsonPropertyName("refreshRequired")] bool? RefreshRequired,
        [property: JsonPropertyName("subject")] string? Subject);

    private sealed record SignInRefreshResponse(
        [property: JsonPropertyName("access_token")] string? AccessToken,
        [property: JsonPropertyName("refresh_token")] string? RefreshToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);
}

public interface ITokenRefreshService
{
    Task<bool> RefreshIfNeededAsync(
        string sessionKey,
        AuthenticationProperties properties,
        CancellationToken cancellationToken);
}

public sealed class TokenRefreshService(
    IHttpClientFactory clients,
    IConfiguration configuration,
    IHostEnvironment environment,
    PostgresTicketStore tickets) : ITokenRefreshService
{
    public async Task<bool> RefreshIfNeededAsync(
        string sessionKey,
        AuthenticationProperties properties,
        CancellationToken cancellationToken)
    {
        return await tickets.RefreshSessionAsync(
            sessionKey,
            properties,
            RefreshStoredTicketAsync,
            cancellationToken);
    }

    private async Task<bool> RefreshStoredTicketAsync(
        AuthenticationProperties properties,
        CancellationToken cancellationToken)
    {
        var expiresAt = properties.GetTokenValue("expires_at");
        if (!DateTimeOffset.TryParse(expiresAt, out var expiry))
            return false;
        if (expiry > DateTimeOffset.UtcNow.AddMinutes(2))
            return true;

        var refreshToken = properties.GetTokenValue("refresh_token");
        if (string.IsNullOrWhiteSpace(refreshToken))
            return false;

        var domain = Required(configuration, "Auth0:Domain");
        var testBaseUri = configuration["Auth0:BaseUrl"];
        if (!string.IsNullOrWhiteSpace(testBaseUri) && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("Auth0:BaseUrl may be configured only for the test OIDC issuer.");
        var baseUri = string.IsNullOrWhiteSpace(testBaseUri)
            ? new Uri($"https://{domain}/")
            : new Uri(testBaseUri.EndsWith('/') ? testBaseUri : $"{testBaseUri}/");
        var clientId = Required(configuration, "Auth0:ClientId");
        var clientSecret = Required(configuration, "Auth0:ClientSecret");
        HttpResponseMessage response;
        try
        {
            response = await clients.CreateClient(nameof(TokenRefreshService))
                .PostAsJsonAsync(new Uri(baseUri, "oauth/token"), new
                {
                    grant_type = "refresh_token",
                    client_id = clientId,
                    client_secret = clientSecret,
                    refresh_token = refreshToken
                }, cancellationToken);
        }
        catch (HttpRequestException)
        {
            return expiry > DateTimeOffset.UtcNow;
        }

        using (response)
        {
            if (!response.IsSuccessStatusCode)
            {
                var transient = (int)response.StatusCode >= 500 ||
                    response.StatusCode == HttpStatusCode.TooManyRequests;
                return transient && expiry > DateTimeOffset.UtcNow;
            }

            var tokens = await response.Content.ReadFromJsonAsync<RefreshTokenResponse>(
                cancellationToken: cancellationToken);
            if (tokens is null || string.IsNullOrWhiteSpace(tokens.AccessToken) || tokens.ExpiresIn <= 0)
                return false;

            var updated = properties.GetTokens().ToDictionary(token => token.Name, token => token.Value);
            updated["access_token"] = tokens.AccessToken;
            updated["refresh_token"] = string.IsNullOrWhiteSpace(tokens.RefreshToken)
                ? refreshToken
                : tokens.RefreshToken;
            updated["expires_at"] = DateTimeOffset.UtcNow.AddSeconds(tokens.ExpiresIn)
                .ToString("o", System.Globalization.CultureInfo.InvariantCulture);
            properties.StoreTokens(updated.Select(pair => new AuthenticationToken
            {
                Name = pair.Key,
                Value = pair.Value
            }));
            return true;
        }
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");

    private sealed record RefreshTokenResponse(
        [property: JsonPropertyName("access_token")] string AccessToken,
        [property: JsonPropertyName("refresh_token")] string? RefreshToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);
}

public sealed class BffCookieEvents(ITokenRefreshService refresh) : CookieAuthenticationEvents
{
    public override async Task ValidatePrincipal(CookieValidatePrincipalContext context)
    {
        var sessionKey = context.Principal?.FindFirst(PostgresTicketStore.SessionKeyClaimType)?.Value;
        if (string.IsNullOrWhiteSpace(sessionKey))
        {
            context.RejectPrincipal();
            return;
        }
        if (!await refresh.RefreshIfNeededAsync(
                sessionKey, context.Properties, context.HttpContext.RequestAborted))
        {
            context.RejectPrincipal();
            return;
        }
        context.ShouldRenew = true;
    }

    public override Task RedirectToLogin(RedirectContext<CookieAuthenticationOptions> context)
    {
        if (context.Request.Path.StartsWithSegments("/api") ||
            context.Request.Path.StartsWithSegments("/auth/logout"))
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return Task.CompletedTask;
        }
        return base.RedirectToLogin(context);
    }
}

public enum SessionCheckResult
{
    Active,
    Rejected,
    Unavailable
}

public sealed class SessionStatusVerifier(
    IHttpClientFactory clients,
    IConfiguration configuration,
    IMemoryCache cache)
{
    public async Task<SessionCheckResult> CheckAsync(
        ClaimsPrincipal principal,
        string? accessToken,
        CancellationToken cancellationToken)
    {
        var userId = principal.FindFirst("user_account_id")?.Value;
        if (!Guid.TryParse(userId, out var id) || string.IsNullOrWhiteSpace(accessToken))
            return SessionCheckResult.Rejected;
        var key = $"active-account:{id:D}";
        if (cache.TryGetValue(key, out bool active))
            return active ? SessionCheckResult.Active : SessionCheckResult.Rejected;

        var accountsUrl = configuration["Accounts:BaseUrl"];
        if (string.IsNullOrWhiteSpace(accountsUrl))
            return SessionCheckResult.Unavailable;
        using var request = new HttpRequestMessage(HttpMethod.Get, $"{accountsUrl.TrimEnd('/')}/api/accounts/me");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        try
        {
            using var response = await clients.CreateClient(nameof(SessionStatusVerifier))
                .SendAsync(request, cancellationToken);
            if (response.StatusCode == HttpStatusCode.Forbidden ||
                response.StatusCode == HttpStatusCode.Unauthorized)
            {
                cache.Set(key, false, TimeSpan.FromSeconds(60));
                return SessionCheckResult.Rejected;
            }
            if (!response.IsSuccessStatusCode)
                return SessionCheckResult.Unavailable;
            var profile = await response.Content.ReadFromJsonAsync<CurrentAccountResponse>(
                cancellationToken: cancellationToken);
            if (profile is null || profile.Status != "active" || profile.UserId != id)
            {
                cache.Set(key, false, TimeSpan.FromSeconds(60));
                return SessionCheckResult.Rejected;
            }
            cache.Set(key, true, TimeSpan.FromSeconds(60));
            return SessionCheckResult.Active;
        }
        catch (HttpRequestException)
        {
            return SessionCheckResult.Unavailable;
        }
    }

    private sealed record CurrentAccountResponse(
        [property: JsonPropertyName("userId")] Guid UserId,
        [property: JsonPropertyName("status")] string Status);
}

public sealed class SessionTicketCleanupWorker(
    Devices.Gateway.Persistence.PostgresTicketStore tickets,
    ILogger<SessionTicketCleanupWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(10));
        do
        {
            try
            {
                _ = await tickets.DeleteExpiredAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                logger.LogError("Expired session cleanup failed ({ErrorType}).", exception.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
