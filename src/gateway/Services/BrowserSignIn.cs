using System.Security.Claims;
using System.Security.Cryptography;
using Devices.Gateway.Persistence;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Logging;
using System.Text.Encodings.Web;

namespace Devices.Gateway.Services;

public interface IBrowserSignInStore
{
    Task BeginAsync(string browser, string generation, AuthenticationTicket request, CancellationToken cancellationToken);
    Task<bool> StageAsync(string browser, string generation, AuthenticationTicket ticket, CancellationToken cancellationToken);
    Task<AuthenticationTicket?> ConsumeAsync(string browser, string generation, string? requestId,
        ClaimsPrincipal current, CancellationToken cancellationToken);
    Task<string?> FindGenerationAsync(string browser, string requestId, ClaimsPrincipal current, CancellationToken cancellationToken);
    Task FailAsync(string browser, string generation, CancellationToken cancellationToken);
    Task<bool> IsCurrentAsync(string browser, string key, CancellationToken cancellationToken);
    Task RevokeFailedRefreshAsync(string browser, string key, Guid family, CancellationToken cancellationToken);
    Task<bool> LogoutAsync(string browser, ClaimsPrincipal current, CancellationToken cancellationToken);
}

public sealed class BrowserFlowCapacityException : Exception;

public static class BrowserSignIn
{
    public const string PopupItem = "devices.signin.popup";
    public const string BrowserItem = "devices.signin.browser";
    public const string GenerationItem = "devices.signin.generation";
    public const string PersistedKeyItem = "devices.signin.persisted";
    public const string RecoverySessionItem = "devices.signin.recovery";
    public const string FamilyClaimType = "devices_gateway_session_family";

    public static string NewId() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    public static bool TryMarkPopup(AuthenticationProperties properties, string? value)
    {
        if (value is null) return true;
        if (value != "1") return false;
        properties.Items[PopupItem] = "1";
        return true;
    }

    public static IResult GetSessionStatus(HttpContext context)
    {
        context.Response.Headers.CacheControl = "no-store";
        return Results.Ok(new { authenticated = context.User.Identity?.IsAuthenticated == true });
    }

    public static string? ReadBrowser(HttpContext context)
    {
        var value = context.Request.Cookies[CookieName(context)];
        return HostedMfaPopup.IsRequestId(value) ? value : null;
    }

    public static string EnsureBrowser(HttpContext context)
    {
        if (ReadBrowser(context) is { } existing) return existing;
        var browser = NewId();
        context.Response.Cookies.Append(CookieName(context), browser, new CookieOptions
        {
            HttpOnly = true,
            Secure = !AllowHttp(context),
            SameSite = SameSiteMode.Lax,
            Path = "/",
            MaxAge = TimeSpan.FromDays(30),
            IsEssential = true
        });
        context.Items[BrowserItem] = browser;
        return browser;
    }

    private static bool AllowHttp(HttpContext context) =>
        context.RequestServices?.GetService<IOptionsMonitor<CookieAuthenticationOptions>>()?
            .Get(CookieAuthenticationDefaults.AuthenticationScheme).Cookie.SecurePolicy == CookieSecurePolicy.SameAsRequest;

    private static string CookieName(HttpContext context) =>
        AllowHttp(context) ? "devices_flow" : "__Host-devices_flow";

    public static async Task IssueAsync(HttpContext context, AuthenticationTicket ticket)
    {
        // A request's existing handler caches its predecessor key even after SignOutAsync.
        // A fresh write-only handler stores the already committed key, never renews that cached key.
        // Sign-out also suppresses the original handler's queued sliding renewal on response start.
        var currentKey = context.User.FindFirst(PostgresTicketStore.SessionKeyClaimType)?.Value;
        var replacementKey = ticket.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)?.Value;
        if (currentKey != replacementKey)
            await context.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        var services = context.RequestServices;
        var original = services.GetRequiredService<IOptionsMonitor<CookieAuthenticationOptions>>()
            .Get(CookieAuthenticationDefaults.AuthenticationScheme);
        var options = new CookieAuthenticationOptions
        {
            Cookie = original.Cookie,
            CookieManager = new IssuanceCookieManager(original.CookieManager),
            TicketDataFormat = original.TicketDataFormat,
            SessionStore = original.SessionStore,
            TimeProvider = original.TimeProvider,
            ExpireTimeSpan = original.ExpireTimeSpan,
            SlidingExpiration = false
        };
        var handler = new CookieAuthenticationHandler(new IssuanceOptions(options),
            services.GetRequiredService<ILoggerFactory>(), UrlEncoder.Default);
        var scheme = await services.GetRequiredService<IAuthenticationSchemeProvider>()
            .GetSchemeAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        await handler.InitializeAsync(scheme!, context);
        await handler.SignInAsync(ticket.Principal, ticket.Properties);
    }

    private sealed class IssuanceOptions(CookieAuthenticationOptions options) : IOptionsMonitor<CookieAuthenticationOptions>
    {
        public CookieAuthenticationOptions CurrentValue => options;
        public CookieAuthenticationOptions Get(string? name) => options;
        public IDisposable? OnChange(Action<CookieAuthenticationOptions, string?> listener) => null;
    }

    private sealed class IssuanceCookieManager(ICookieManager inner) : ICookieManager
    {
        public string? GetRequestCookie(HttpContext context, string key) => null;
        public void AppendResponseCookie(HttpContext context, string key, string? value, CookieOptions options) =>
            inner.AppendResponseCookie(context, key, value, options);
        public void DeleteCookie(HttpContext context, string key, CookieOptions options) =>
            inner.DeleteCookie(context, key, options);
    }

    public static async Task<IResult> CompleteAsync(HttpContext context, string? flow)
    {
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        if (!HostedMfaPopup.IsRequestId(flow) || ReadBrowser(context) is not { } browser)
            return Results.Redirect(SignInFailureRedirect.Build(false, "/"));
        var ticket = await context.RequestServices.GetRequiredService<IBrowserSignInStore>().ConsumeAsync(
            browser, flow!, null, context.User, context.RequestAborted);
        if (ticket is null)
            return Results.Redirect(SignInFailureRedirect.Build(false, "/"));
        var popup = ticket.Properties.Items.Remove(PopupItem, out var popupValue);
        if (popup && popupValue != "1")
            return Results.Redirect(SignInFailureRedirect.Build(false, "/"));
        await IssueAsync(context, ticket);
        if (popup) return PopupCompleted(context);
        return Results.Redirect(OpenRedirectProtection.TryGetLocalReturnUrl(ticket.Properties.RedirectUri, out var safe)
            ? safe : "/");
    }

    private static IResult PopupCompleted(HttpContext context)
    {
        var nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(24));
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        context.Response.Headers["X-Content-Type-Options"] = "nosniff";
        context.Response.Headers.ContentSecurityPolicy =
            $"default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
        var html = $$"""
            <!doctype html>
            <html lang="en">
            <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Sign-in complete</title></head>
            <body>
            <main><h1>Sign-in complete</h1>
            <p role="status">You are signed in. This window should close automatically.</p>
            <button type="button" id="close-window">Close this window</button></main>
            <script nonce="{{nonce}}">
            document.getElementById('close-window').addEventListener('click', () => window.close());
            window.close();
            </script>
            </body></html>
            """;
        return Results.Content(html, "text/html; charset=utf-8");
    }
}
