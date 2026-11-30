using Devices.Security;

/// <summary>Changes the role of an existing building member.</summary>
public sealed record UpdateBuildingMemberRequest(string Role);

public static class BuildingMembershipEndpoints
{
    public static void MapBuildingMembershipEndpoints(this WebApplication app)
    {
        app.MapGet("/api/buildings/{buildingId:guid}/members",
                (Guid buildingId, int? offset, int? limit, BuildingMembershipStore store) =>
                    Results.Ok(store.ListMembers(buildingId, Math.Max(0, offset ?? 0),
                        Math.Clamp(limit ?? 50, 1, 100))))
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ListBuildingMembers")
            .WithSummary("List building members using bounded pagination.");

        app.MapPut("/api/buildings/{buildingId:guid}/members/{userAccountId:guid}",
                (Guid buildingId, Guid userAccountId, UpdateBuildingMemberRequest request,
                    HttpContext context, BuildingMembershipStore store) =>
                {
                    if (userAccountId == Guid.Empty || !TryParseRole(request.Role, out var role))
                        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
                            title: "Invalid membership role",
                            detail: "Provide an account ID and a valid building role.");
                    return ToResult(store.SetExistingRole(buildingId, userAccountId, role,
                        ControlAuditEvent.From(context, "building.member.role_changed", "building_member", null)));
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ChangeBuildingMemberRole")
            .WithSummary("Change the role of an existing building member.");

        app.MapDelete("/api/buildings/{buildingId:guid}/members/{userAccountId:guid}",
                (Guid buildingId, Guid userAccountId, HttpContext context, BuildingMembershipStore store) =>
                    userAccountId == Guid.Empty
                        ? Results.NotFound()
                        : ToResult(store.Remove(buildingId, userAccountId,
                            ControlAuditEvent.From(context, "building.member.removed", "building_member", null))))
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("RemoveBuildingMember")
            .WithSummary("Remove a building member without removing the last owner.");

        app.MapDelete("/api/buildings/{buildingId:guid}/membership",
                (Guid buildingId, HttpContext context, BuildingMembershipStore store) =>
                {
                    var userId = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (userId is null) return Results.Forbid();
                    return ToResult(store.Leave(buildingId,
                        PermissionAuthorization.HasMfaAuthenticationMethod(context.User),
                        ControlAuditEvent.From(context, "building.member.removed", "building_member", null)));
                })
            .RequireBuildingAccess(BuildingRole.Viewer)
            .WithName("LeaveBuilding")
            .WithSummary("Leave a building unless the caller is its last owner.");
    }

    internal static bool TryParseRole(string? value, out BuildingRole role)
    {
        role = value switch
        {
            "viewer" => BuildingRole.Viewer,
            "operator" => BuildingRole.Operator,
            "editor" => BuildingRole.Editor,
            "owner" => BuildingRole.Owner,
            _ => (BuildingRole)(-1)
        };
        return Enum.IsDefined(role);
    }

    private static IResult ToResult(BuildingMembershipChangeStatus status) => status switch
    {
        BuildingMembershipChangeStatus.Changed or BuildingMembershipChangeStatus.Unchanged => Results.NoContent(),
        BuildingMembershipChangeStatus.BuildingNotFound or BuildingMembershipChangeStatus.MemberNotFound => Results.NotFound(),
        BuildingMembershipChangeStatus.NotAuthorized => Results.Forbid(),
        BuildingMembershipChangeStatus.MfaRequired => Results.Problem(
            statusCode: StatusCodes.Status403Forbidden,
            type: "urn:devices:problem:mfa-required",
            title: "MFA required",
            detail: "Verify with multi-factor authentication, then retry this action."),
        BuildingMembershipChangeStatus.LastOwner => Results.Problem(
            statusCode: StatusCodes.Status409Conflict,
            type: "urn:devices:problem:last-building-owner",
            title: "Last owner",
            detail: "A building must retain at least one owner."),
        _ => throw new InvalidOperationException("The membership operation returned an invalid status.")
    };
}
