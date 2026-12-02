using Devices.Security;

public static class SimulatorCapabilities
{
    public static void Map(WebApplication app, BuildingRuntimeRegistry runtimes)
        => Map(app, buildingId => runtimes.TryGet(buildingId, out _));

    public static void Map(WebApplication app, Func<Guid, bool> buildingExists)
    {
        app.MapGet("/api/buildings/{buildingId:guid}/capabilities", (Guid buildingId, HttpContext context) =>
        {
            if (!buildingExists(buildingId)) return Results.NotFound();
            context.Response.Headers.CacheControl = "no-store";
            var role = BuildingAuthorizationContext.GetRole(context);
            if (role is null) return Results.NotFound();
            var mfa = PermissionAuthorization.HasVerifiedMfaAuthentication(context.User);
            return Results.Ok(new
            {
                role = role.Value.ToString().ToLowerInvariant(),
                mutationsAllowed = (int)role.Value >= (int)BuildingRole.Operator,
                editorAllowed = (int)role.Value >= (int)BuildingRole.Editor,
                editorMfaRequired = (int)role.Value >= (int)BuildingRole.Editor && !mfa,
                ownerAllowed = role == BuildingRole.Owner && mfa
            });
        }).RequireBuildingAccess(BuildingRole.Viewer);
    }
}
