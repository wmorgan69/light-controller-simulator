using System.Security.Cryptography;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.WebUtilities;

namespace Devices.Gateway.Services;

public sealed record HostedMfaPopupRequest(string RequestId);
public sealed record HostedMfaPopupResponse(string AuthorizationUrl);
public sealed record HostedMfaPopupStatus(string Status);

public static class HostedMfaPopup
{
    public const string RequestItem = "devices.mfa.popup.request";
    public const string OriginItem = "devices.mfa.popup.origin";
    public const string MfaAcr = "http://schemas.openid.net/pape/policies/2007/06/multi-factor";

    public static void Map(WebApplication app)
    {
        app.MapPost("/auth/mfa/popup", BeginAsync)
            .RequireAuthorization()
            .RequireRateLimiting(BrowserFlowAdmission.Policy)
            .WithName("BeginHostedMfaPopup")
            .WithSummary("Start hosted verification for the current browser account.")
            .Produces<HostedMfaPopupResponse>()
            .Produces(StatusCodes.Status400BadRequest)
            .Produces(StatusCodes.Status401Unauthorized)
            .Produces(StatusCodes.Status403Forbidden)
            .Produces(StatusCodes.Status409Conflict)
            .Produces(StatusCodes.Status429TooManyRequests);
        app.MapPost("/auth/mfa/popup/status", PollAsync).RequireAuthorization()
            .WithName("PollHostedMfaPopup")
            .WithSummary("Consume hosted verification for the unchanged requesting browser session.");
    }

    public static async Task<IResult> BeginAsync(HttpContext context, HostedMfaPopupRequest request)
    {
        context.Response.Headers.CacheControl = "no-store";
        if (context.User.Identity?.IsAuthenticated != true)
            return Results.Unauthorized();
        if (!CsrfProtection.HasValidHeader(context.Request.Headers))
            return Results.StatusCode(StatusCodes.Status403Forbidden);
        if (context.Request.Headers[SpaSessionBinding.HeaderName].Count != 1)
            return Results.BadRequest();
        var bindingError = SpaSessionBinding.ValidateProtectedRequest(context);
        if (bindingError is not null)
            return bindingError;
        if (!IsRequestId(request.RequestId))
            return Results.BadRequest();
        BrowserSignIn.EnsureBrowser(context);

        var properties = new AuthenticationProperties { RedirectUri = "/" };
        properties.Items[RequestItem] = request.RequestId;
        properties.Items[OriginItem] = $"{context.Request.Scheme}://{context.Request.Host}";
        properties.Parameters["acr_values"] = MfaAcr;
        await context.ChallengeAsync(OpenIdConnectDefaults.AuthenticationScheme, properties);
        if (context.Response.StatusCode == StatusCodes.Status429TooManyRequests)
            return Results.StatusCode(StatusCodes.Status429TooManyRequests);
        var authorizationUrl = context.Response.Headers.Location.ToString();
        if (!Uri.TryCreate(authorizationUrl, UriKind.Absolute, out _))
            throw new InvalidOperationException("The identity provider did not supply an authorization URL.");
        context.Response.Headers.Remove("Location");
        context.Response.StatusCode = StatusCodes.Status200OK;
        return Results.Ok(new HostedMfaPopupResponse(authorizationUrl));
    }

    public static async Task<IResult> PollAsync(HttpContext context, HostedMfaPopupRequest request)
    {
        context.Response.Headers.CacheControl = "no-store";
        if (context.User.Identity?.IsAuthenticated != true) return Results.Unauthorized();
        if (!CsrfProtection.HasValidHeader(context.Request.Headers))
            return Results.StatusCode(StatusCodes.Status403Forbidden);
        if (context.Request.Headers[SpaSessionBinding.HeaderName].Count != 1 || !IsRequestId(request.RequestId))
            return Results.BadRequest();
        var bindingError = SpaSessionBinding.ValidateProtectedRequest(context);
        if (bindingError is not null) return bindingError;
        if (BrowserSignIn.ReadBrowser(context) is not { } browser)
            return Results.Conflict();
        var store = context.RequestServices.GetRequiredService<IBrowserSignInStore>();
        var generation = await store.FindGenerationAsync(browser, request.RequestId, context.User, context.RequestAborted);
        if (generation is null) return Results.Ok(new HostedMfaPopupStatus("failed"));
        var replacement = await store.ConsumeAsync(browser, generation, request.RequestId, context.User,
            context.RequestAborted);
        if (replacement is null) return Results.Ok(new HostedMfaPopupStatus("pending"));
        await BrowserSignIn.IssueAsync(context, replacement);
        return Results.Ok(new HostedMfaPopupStatus("completed"));
    }

    public static bool IsRequestId(string? value) =>
        value is { Length: 43 } && value.All(character =>
            char.IsAsciiLetterOrDigit(character) || character is '-' or '_') &&
        WebEncoders.Base64UrlEncode(WebEncoders.Base64UrlDecode(value)) == value;

    public static bool IsPopup(AuthenticationProperties? properties) =>
        properties?.Items.TryGetValue(RequestItem, out var requestId) == true && IsRequestId(requestId) &&
        properties.Items.TryGetValue(OriginItem, out var origin) &&
        Uri.TryCreate(origin, UriKind.Absolute, out var parsed) &&
        parsed.Scheme is "http" or "https" && parsed.GetLeftPart(UriPartial.Authority) == origin;

    public static async Task CompleteAsync(HttpContext context, AuthenticationProperties properties, bool completed)
    {
        if (!IsPopup(properties))
            throw new InvalidOperationException("The protected popup state is invalid.");
        var nonce = Convert.ToBase64String(RandomNumberGenerator.GetBytes(24));
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "no-referrer";
        context.Response.Headers["X-Content-Type-Options"] = "nosniff";
        context.Response.Headers.ContentSecurityPolicy =
            $"default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
        context.Response.ContentType = "text/html; charset=utf-8";
        await context.Response.WriteAsync($$"""
            <!doctype html>
            <html lang="en"><head><meta charset="utf-8"><title>Verification finished</title></head>
            <body><p>Verification {{(completed ? "finished" : "could not be completed")}}. You may close this window.</p>
            <script nonce="{{nonce}}">
            window.close();
            </script></body></html>
            """, context.RequestAborted);
    }
}
