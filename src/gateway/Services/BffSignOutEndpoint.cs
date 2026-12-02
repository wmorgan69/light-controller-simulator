using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

namespace Devices.Gateway.Services;

public sealed class BffSignOutEndpoint
{
    public static async Task<IResult> HandleAsync(
        HttpContext context,
        string? returnUrl,
        OpenIdConnectOptions options,
        ILogger<BffSignOutEndpoint> logger)
    {
        if (!OpenRedirectProtection.TryGetLocalReturnUrl(returnUrl, out var safeReturnUrl))
            return Results.BadRequest();

        var authentication = await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        var sessionId = authentication.Principal?.FindFirst("sid")?.Value;
        var clearCookie = true;
        if (authentication.Principal is { } principal &&
            BrowserSignIn.ReadBrowser(context) is { } browser &&
            context.RequestServices.GetService<IBrowserSignInStore>() is { } store)
            clearCookie = await store.LogoutAsync(browser, principal, context.RequestAborted);
        var existingCookies = context.Response.Headers.SetCookie.ToArray();
        await context.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        // Suppress queued renewal, but don't let a delayed old-family logout erase a newer cookie.
        if (!clearCookie)
            context.Response.Headers.SetCookie = existingCookies;

        var manager = options.ConfigurationManager;
        if (manager is null)
            return ProviderUnavailable();

        OpenIdConnectConfiguration metadata;
        try
        {
            metadata = await manager.GetConfigurationAsync(context.RequestAborted);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            logger.LogWarning("OIDC logout metadata is unavailable ({ErrorType}).",
                exception.GetType().Name);
            return ProviderUnavailable();
        }

        if (string.IsNullOrWhiteSpace(metadata.EndSessionEndpoint))
            return ProviderUnavailable();
        if (string.IsNullOrWhiteSpace(options.ClientId) || string.IsNullOrWhiteSpace(sessionId))
            return ProviderUnavailable();

        var callback = $"{context.Request.Scheme}://{context.Request.Host}/auth/signed-out";
        var logoutUrl = BuildLogoutUrl(
            metadata.EndSessionEndpoint,
            options.ClientId,
            sessionId,
            callback,
            safeReturnUrl);
        return Results.Ok(new { logoutUrl });
    }

    public static string BuildLogoutUrl(
        string endSessionEndpoint,
        string clientId,
        string sessionId,
        string postLogoutRedirectUri,
        string state)
    {
        var parameters = new Dictionary<string, string?>
        {
            ["client_id"] = clientId,
            ["logout_hint"] = sessionId,
            ["post_logout_redirect_uri"] = postLogoutRedirectUri,
            ["state"] = state
        };
        return QueryHelpers.AddQueryString(endSessionEndpoint, parameters);
    }

    private static IResult ProviderUnavailable() =>
        Results.Problem(
            statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Local sign-out completed; provider sign-out is unavailable",
            detail: "Sign out of your identity provider separately if needed.");
}
