using Devices.Security;

/// <summary>Changes the role of an existing building member.</summary>
public sealed record UpdateBuildingMemberRequest(string Role);

public static class BuildingMembershipEndpoints
{
    public static void MapBuildingMembershipEndpoints(this WebApplication app)
    {
        app.MapGet("/api/buildings/{buildingId:guid}/members",
                (Guid buildingId, int? offset, int? limit, HttpContext context, BuildingMembershipStore store) =>
                {
                    var owner = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (owner is null) return Results.Forbid();
                    var page = store.ListMembersForOwnerWithTotalCount(buildingId, owner.Value,
                        Math.Max(0, offset ?? 0), Math.Clamp(limit ?? 50, 1, 100));
                    if (page.Role is null) return Results.NotFound();
                    if (page.Role != BuildingRole.Owner)
                        return Results.Problem(statusCode: StatusCodes.Status403Forbidden,
                            title: "Building access denied", detail: "Your building role does not allow this action.");
                    context.Response.Headers["X-Total-Count"] =
                        page.TotalCount!.Value.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    return Results.Ok(page.Items);
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ListBuildingMembers")
            .WithSummary("List building members using bounded pagination with an exact X-Total-Count header.");

        app.MapPut("/api/buildings/{buildingId:guid}/members/{userAccountId:guid}",
                (Guid buildingId, Guid userAccountId, UpdateBuildingMemberRequest request,
                    HttpContext context, BuildingMembershipStore store) =>
                {
                    if (!TryReadAttempt(context, out var attemptId)) return InvalidAttempt();
                    if (userAccountId == Guid.Empty || !TryParseRole(request.Role, out var role))
                        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
                            title: "Invalid membership role",
                            detail: "Provide an account ID and a valid building role.");
                    return ToResult(store.SetExistingRole(buildingId, userAccountId, role,
                        ControlAuditEvent.From(context, "building.member.role_changed", "building_member", null),
                        attemptId, PermissionAuthorization.HasVerifiedMfaAuthentication(context.User)));
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ChangeBuildingMemberRole")
            .WithSummary("Change the role of an existing building member.");

        app.MapDelete("/api/buildings/{buildingId:guid}/members/{userAccountId:guid}",
                (Guid buildingId, Guid userAccountId, HttpContext context, BuildingMembershipStore store) =>
                {
                    if (!TryReadAttempt(context, out var attemptId)) return InvalidAttempt();
                    return userAccountId == Guid.Empty
                        ? Results.NotFound()
                        : ToResult(store.Remove(buildingId, userAccountId,
                            ControlAuditEvent.From(context, "building.member.removed", "building_member", null),
                            attemptId, PermissionAuthorization.HasVerifiedMfaAuthentication(context.User)));
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("RemoveBuildingMember")
            .WithSummary("Remove a building member without removing the last owner.");

        app.MapDelete("/api/buildings/{buildingId:guid}/membership",
                (Guid buildingId, HttpContext context, BuildingMembershipStore store) =>
                {
                    var userId = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (userId is null) return Results.Forbid();
                    if (!TryReadAttempt(context, out var attemptId)) return InvalidAttempt();
                    return ToResult(store.Leave(buildingId,
                        PermissionAuthorization.HasVerifiedMfaAuthentication(context.User),
                        ControlAuditEvent.From(context, "building.member.removed", "building_member", null), attemptId));
                })
            .RequireBuildingAccess(BuildingRole.Viewer)
            .WithName("LeaveBuilding")
            .WithSummary("Leave a building unless the caller is its last owner.");

        app.MapPost("/api/buildings/{buildingId:guid}/membership/attempts/{attemptId:guid}/reconcile",
                (Guid buildingId, Guid attemptId, HttpContext context, BuildingMembershipStore store) =>
                {
                    var owner = BuildingAuthorizationContext.GetRole(context) == BuildingRole.Owner;
                    return Reconcile(buildingId, attemptId, context, store, owner);
                })
            .RequireBuildingAccess(BuildingRole.Viewer)
            .WithName("ReconcileBuildingMembershipAttempt")
            .WithSummary("Reconcile a membership attempt without replaying it.");

        app.MapPost("/api/membership-attempts/{buildingId:guid}/{attemptId:guid}/reconcile",
                (Guid buildingId, Guid attemptId, HttpContext context, BuildingMembershipStore store) =>
                {
                    if (!PermissionAuthorization.TryGetUserAccountId(context.User, out _)) return Results.Forbid();
                    return Reconcile(buildingId, attemptId, context, store, false);
                })
            .RequireAuthorization()
            .WithName("ReconcileFormerBuildingMembershipAttempt")
            .WithSummary("Reconcile the caller's own self-leave attempt after leaving a building.");
    }

    private static IResult Reconcile(Guid buildingId, Guid attemptId, HttpContext context, BuildingMembershipStore store, bool asOwner)
    {
        context.Response.Headers.CacheControl = "no-store";
        if (buildingId == Guid.Empty || attemptId == Guid.Empty) return InvalidAttempt();
        return store.ReconcileAttempt(buildingId, attemptId, asOwner,
            PermissionAuthorization.HasVerifiedMfaAuthentication(context.User),
            ControlAuditEvent.From(context, "building.membership.attempt.fenced", "building_membership_attempt", null)) switch
        {
            BuildingMembershipReconcileStatus.Completed => AttemptTerminal("completed"),
            BuildingMembershipReconcileStatus.Fenced => AttemptTerminal("fenced"),
            BuildingMembershipReconcileStatus.BuildingNotFound or BuildingMembershipReconcileStatus.NotAuthorized => Results.NotFound(),
            BuildingMembershipReconcileStatus.MfaRequired => MfaRequired(),
            BuildingMembershipReconcileStatus.AttemptConflict => AttemptConflict(),
            BuildingMembershipReconcileStatus.AttemptRateLimited => AttemptLimit(),
            _ => throw new InvalidOperationException("Invalid membership reconciliation status.")
        };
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
        BuildingMembershipChangeStatus.MfaRequired => MfaRequired(),
        BuildingMembershipChangeStatus.LastOwner => Results.Problem(
            statusCode: StatusCodes.Status409Conflict,
            type: "urn:devices:problem:last-building-owner",
            title: "Last owner",
            detail: "A building must retain at least one owner."),
        BuildingMembershipChangeStatus.AttemptCompleted => AttemptTerminal("completed", StatusCodes.Status409Conflict),
        BuildingMembershipChangeStatus.AttemptFenced => AttemptTerminal("fenced", StatusCodes.Status409Conflict),
        BuildingMembershipChangeStatus.AttemptConflict => AttemptConflict(),
        BuildingMembershipChangeStatus.AttemptRateLimited => AttemptLimit(),
        _ => throw new InvalidOperationException("The membership operation returned an invalid status.")
    };

    private static IResult MfaRequired() => Results.Problem(statusCode: StatusCodes.Status403Forbidden,
        type: "urn:devices:problem:mfa-required", title: "MFA required",
        detail: "Verify with multi-factor authentication, then retry this action.");

    private static IResult AttemptTerminal(string status, int statusCode = StatusCodes.Status200OK) =>
        Results.Json(new { status }, statusCode: statusCode);

    private static IResult AttemptConflict() => Results.Problem(statusCode: StatusCodes.Status409Conflict,
        type: "urn:devices:problem:membership-attempt-conflict", title: "Membership attempt conflict",
        detail: "The attempt cannot be used for this request.");

    private static IResult AttemptLimit() => Results.Problem(statusCode: StatusCodes.Status429TooManyRequests,
        type: "urn:devices:problem:membership-attempt-limit", title: "Membership attempt limit reached",
        detail: "The attempt was not completed or fenced. Recovery requires available capacity.");

    private static IResult InvalidAttempt() => Results.Problem(statusCode: StatusCodes.Status400BadRequest,
        type: "urn:devices:problem:membership-attempt-invalid", title: "Invalid membership attempt",
        detail: "Provide a single non-empty UUID in X-Membership-Attempt.");

    private static bool TryReadAttempt(HttpContext context, out Guid? attemptId)
    {
        attemptId = null;
        if (!context.Request.Headers.TryGetValue("X-Membership-Attempt", out var values)) return true;
        if (values.Count != 1 || !Guid.TryParseExact(values[0], "D", out var attempt) || attempt == Guid.Empty)
            return false;
        attemptId = attempt;
        return true;
    }
}
