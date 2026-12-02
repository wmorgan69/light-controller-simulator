using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;

namespace Devices.Gateway.Services;

public static class SpaSessionBinding
{
    public const string ClaimType = "spa_expected_session";
    public const string HeaderName = "X-Expected-Session";

    private const int BindingLength = 32;

    public static bool IsLogoutPath(PathString path) =>
        string.Equals(
            path.Value?.TrimEnd('/'),
            "/auth/logout",
            StringComparison.OrdinalIgnoreCase);

    public static bool IsProtectedRequestPath(PathString path) =>
        path.StartsWithSegments("/api") || IsLogoutPath(path);

    public static bool EnsureExpectedSession(ClaimsPrincipal? principal)
    {
        if (principal?.Identity?.IsAuthenticated != true)
            return false;

        var claims = principal?.FindAll(ClaimType).ToArray() ?? [];
        if (claims.Length > 1)
            return false;
        if (claims.Length == 1)
            return TryDecode(claims[0].Value, out _);

        var identity = principal?.Identity as ClaimsIdentity;
        if (identity is null)
            return false;

        identity.AddClaim(new Claim(ClaimType, WebEncoders.Base64UrlEncode(
            RandomNumberGenerator.GetBytes(BindingLength))));
        return true;
    }

    public static bool TryGetExpectedSession(ClaimsPrincipal? principal, out string expectedSession)
    {
        expectedSession = string.Empty;
        var claims = principal?.FindAll(ClaimType).ToArray() ?? [];
        if (claims.Length != 1 || !TryDecode(claims[0].Value, out _))
            return false;

        expectedSession = claims[0].Value;
        return true;
    }

    public static IResult? ValidateProtectedRequest(HttpContext context)
    {
        if (context.User.Identity?.IsAuthenticated != true)
            return null;

        var expectedClaims = context.User.FindAll(ClaimType).ToArray();
        if (expectedClaims.Length != 1 || !TryDecode(expectedClaims[0].Value, out var expected))
        {
            return Problem(
                StatusCodes.Status401Unauthorized,
                "The browser session context is unavailable.",
                "Refresh the browser session before making protected requests.",
                "session_context_unavailable");
        }

        var suppliedValues = context.Request.Headers[HeaderName];
        // Legacy standalone clients remain usable; the SPA contract requires this header.
        if (suppliedValues.Count == 0)
            return null;
        if (suppliedValues.Count != 1 ||
            !TryDecode(suppliedValues[0], out var supplied))
        {
            return Problem(
                StatusCodes.Status400BadRequest,
                "A valid expected session context is required.",
                $"Send one {HeaderName} header from the authenticated session bootstrap.",
                "expected_session_required");
        }

        if (!CryptographicOperations.FixedTimeEquals(expected, supplied))
        {
            return Problem(
                StatusCodes.Status409Conflict,
                "The browser session changed.",
                "The request was not processed because the authenticated session differs from the expected session.",
                "session_context_mismatch");
        }

        return null;
    }

    private static bool TryDecode(string? value, out byte[] decoded)
    {
        decoded = [];
        if (string.IsNullOrEmpty(value) || value.Length != 43)
            return false;

        try
        {
            decoded = WebEncoders.Base64UrlDecode(value);
            return decoded.Length == BindingLength;
        }
        catch (FormatException)
        {
            decoded = [];
            return false;
        }
        catch (ArgumentException)
        {
            decoded = [];
            return false;
        }
    }

    private static IResult Problem(int status, string title, string detail, string code) =>
        Results.Problem(
            statusCode: status,
            title: title,
            detail: detail,
            extensions: new Dictionary<string, object?> { ["code"] = code });
}

public sealed record SpaSessionContextResponse(Guid AccountId, string ExpectedSession);

public static class SpaSessionBindingEndpoints
{
    public static void Map(WebApplication app)
    {
        app.MapGet("/auth/session-context", (HttpContext context) =>
                GetSessionContext(context))
            .RequireAuthorization()
            .WithName("SpaSessionContext")
            .WithSummary("Return the current account and opaque SPA request-binding context.")
            .Produces<SpaSessionContextResponse>()
            .Produces(StatusCodes.Status401Unauthorized);
    }

    public static IResult GetSessionContext(HttpContext context)
    {
        var accountId = context.User.FindFirst("user_account_id")?.Value;
        if (context.User.Identity?.IsAuthenticated != true ||
            !Guid.TryParse(accountId, out var parsedAccountId) ||
            parsedAccountId == Guid.Empty ||
            !SpaSessionBinding.TryGetExpectedSession(context.User, out var expectedSession))
            return Results.Unauthorized();

        context.Response.Headers.CacheControl = "no-store";
        return Results.Ok(new SpaSessionContextResponse(parsedAccountId, expectedSession));
    }
}
