using System.Security.Claims;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Devices.Security;

public enum BuildingRole
{
    Viewer,
    Operator,
    Editor,
    Owner
}

public interface IBuildingAccessResolver
{
    Task<BuildingRole?> GetRoleAsync(
        Guid buildingId,
        Guid userAccountId,
        CancellationToken cancellationToken);
}

public static class BuildingAuthorizationContext
{
    private static readonly object RoleKey = new();
    private static readonly object UserIdKey = new();

    public static BuildingRole? GetRole(HttpContext context) =>
        context.Items.TryGetValue(RoleKey, out var value) && value is BuildingRole role
            ? role
            : null;

    public static Guid? GetUserAccountId(HttpContext context) =>
        context.Items.TryGetValue(UserIdKey, out var value) && value is Guid userId
            ? userId
            : null;

    internal static void Set(HttpContext context, Guid userAccountId, BuildingRole role)
    {
        context.Items[RoleKey] = role;
        context.Items[UserIdKey] = userAccountId;
    }
}

public sealed record BuildingAuthorizationOptions(
    bool AllowMachineSnapshots,
    bool AllowMachineDiscovery);

public sealed record BuildingAccessRequirement(
    BuildingRole MinimumRole,
    bool RequiresMfa,
    bool AllowEditorReadWithoutMfa = false);

public static class BuildingAccessEndpointExtensions
{
    /// <summary>Marks a scoped endpoint with its minimum role; unmarked scoped endpoints are denied.</summary>
    /// <remarks>Editor and owner requirements always require MFA, even if requiresMfa is false.</remarks>
    public static RouteHandlerBuilder RequireBuildingAccess(
        this RouteHandlerBuilder endpoint,
        BuildingRole minimumRole,
        bool requiresMfa = false,
        bool allowEditorReadWithoutMfa = false) =>
        endpoint.WithMetadata(new BuildingAccessRequirement(minimumRole, requiresMfa, allowEditorReadWithoutMfa))
            .RequireAuthorization();
}

public sealed class BuildingAccessUnavailableException(string message, Exception? innerException = null)
    : Exception(message, innerException);

public sealed class BuildingAccessAuthorizationMiddleware(
    RequestDelegate next,
    IBuildingAccessResolver accessResolver,
    BuildingAuthorizationOptions options,
    ILogger<BuildingAccessAuthorizationMiddleware> logger)
{
    public async Task InvokeAsync(HttpContext context)
    {
        if (!context.Request.Path.StartsWithSegments("/api"))
        {
            await next(context);
            return;
        }

        if (PermissionAuthorization.IsMachineToken(context.User))
        {
            if (options.AllowMachineDiscovery &&
                IsDiscoveryRequest(context.Request) &&
                PermissionAuthorization.HasPermission(context.User, "simulator:read"))
            {
                await next(context);
                return;
            }

            if (options.AllowMachineSnapshots &&
                IsControllerSnapshotRequest(context.Request) &&
                PermissionAuthorization.HasPermission(context.User, "simulator:read"))
            {
                await next(context);
                return;
            }

            await WriteProblem(context, StatusCodes.Status403Forbidden,
                "Machine access denied",
                "Machine tokens are limited to building discovery and controller snapshots.");
            return;
        }

        var path = (context.Request.Path.Value ?? string.Empty).TrimEnd('/');
        if (path.Equals("/api/buildings", StringComparison.OrdinalIgnoreCase))
        {
            if (!PermissionAuthorization.TryGetUserAccountId(context.User, out var accountId))
            {
                await WriteProblem(context, StatusCodes.Status403Forbidden,
                    "User identity required",
                    "A valid user account identity is required.");
                return;
            }

            await next(context);
            return;
        }

        if (IsDiscoveryRequest(context.Request))
        {
            await next(context);
            return;
        }

        var segments = context.Request.Path.Value?.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments is not { Length: >= 3 } ||
            !segments[0].Equals("api", StringComparison.OrdinalIgnoreCase) ||
            !segments[1].Equals("buildings", StringComparison.OrdinalIgnoreCase))
        {
            await next(context);
            return;
        }

        if (!Guid.TryParse(segments[2], out var buildingId) || buildingId == Guid.Empty)
        {
            await WriteProblem(context, StatusCodes.Status404NotFound,
                "Building not found", "The requested building is unavailable.");
            return;
        }

        if (context.GetEndpoint() is null)
        {
            await next(context);
            return;
        }

        var requirement = context.GetEndpoint()!.Metadata.GetMetadata<BuildingAccessRequirement>();
        if (requirement is null || !Enum.IsDefined(requirement.MinimumRole))
        {
            await WriteProblem(context, StatusCodes.Status403Forbidden,
                "Building access denied",
                "This endpoint has no valid building access requirement.");
            return;
        }

        if (!PermissionAuthorization.TryGetUserAccountId(context.User, out var userAccountId))
        {
            await WriteProblem(context, StatusCodes.Status403Forbidden,
                "User identity required",
                "A valid user account identity is required.");
            return;
        }

        BuildingRole? role;
        try
        {
            role = await accessResolver.GetRoleAsync(
                buildingId, userAccountId, context.RequestAborted);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            logger.LogWarning(exception,
                "Building access lookup failed for building {BuildingId}; denying the request.",
                buildingId);
            await WriteProblem(context, StatusCodes.Status503ServiceUnavailable,
                "Building access unavailable",
                "Building access could not be verified. Try again later.");
            return;
        }

        if (role is null)
        {
            await WriteProblem(context, StatusCodes.Status404NotFound,
                "Building not found",
                "The requested building is unavailable.");
            return;
        }

        if ((int)role.Value < (int)requirement.MinimumRole)
        {
            await WriteProblem(context, StatusCodes.Status403Forbidden,
                "Building access denied",
                "Your building role does not allow this action.");
            return;
        }

        var editorRead = requirement.AllowEditorReadWithoutMfa &&
            (HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method));
        if ((requirement.RequiresMfa || (int)requirement.MinimumRole >= (int)BuildingRole.Editor && !editorRead) &&
            !PermissionAuthorization.HasVerifiedMfaAuthentication(context.User))
        {
            await WriteProblem(context, StatusCodes.Status403Forbidden,
                "MFA required",
                "Verify with multi-factor authentication, then retry this action.",
                "urn:devices:problem:mfa-required");
            return;
        }

        BuildingAuthorizationContext.Set(context, userAccountId, role.Value);
        await next(context);
    }

    private static bool IsDiscoveryRequest(HttpRequest request) =>
        HttpMethods.IsGet(request.Method) &&
        string.Equals(request.Path.Value, "/api/buildings/discovery", StringComparison.Ordinal);

    private static bool IsControllerSnapshotRequest(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method)) return false;
        var segments = request.Path.Value?.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments is { Length: 4 } &&
            segments[0] == "api" &&
            segments[1] == "buildings" &&
            Guid.TryParse(segments[2], out _) &&
            segments[3] == "controller-snapshot";
    }

    private static async Task WriteProblem(
        HttpContext context,
        int statusCode,
        string title,
        string detail,
        string? type = null)
    {
        context.Response.Headers.CacheControl = "no-store";
        await Results.Problem(
            statusCode: statusCode,
            type: type,
            title: title,
            detail: detail,
            instance: context.Request.Path)
            .ExecuteAsync(context);
    }

}
