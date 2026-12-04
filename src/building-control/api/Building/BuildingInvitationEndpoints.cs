using Devices.Security;

/// <summary>Requests a building invitation for an email address and role.</summary>
public sealed record CreateBuildingInvitationRequest(string? Email, string? Role);

public static class BuildingInvitationEndpoints
{
    public static void MapBuildingInvitationEndpoints(this WebApplication app)
    {
        app.MapGet("/api/buildings/{buildingId:guid}/invitations",
                (Guid buildingId, int? offset, int? limit, HttpContext context, BuildingInvitationStore store) =>
                {
                    context.Response.Headers.CacheControl = "no-store";
                    var owner = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (owner is null) return Results.Forbid();
                    var page = store.ListForOwnerWithTotalCount(buildingId, owner.Value,
                        Math.Max(0, offset ?? 0), Math.Clamp(limit ?? 50, 1, 100));
                    context.Response.Headers["X-Total-Count"] =
                        page.TotalCount.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    return Results.Ok(page.Items);
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ListBuildingInvitations")
            .WithSummary("List pending building invitations with an exact X-Total-Count header.");

        app.MapPost("/api/buildings/{buildingId:guid}/invitations",
                (Guid buildingId, CreateBuildingInvitationRequest request, HttpContext context,
                    BuildingInvitationStore store) =>
                {
                    var owner = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (owner is null) return Results.Forbid();
                    if (!TryReadAttempt(context, out var attemptId)) return InvalidAttempt();
                    if (!TryNormalizeEmail(request.Email, out var email) ||
                        !BuildingMembershipEndpoints.TryParseRole(request.Role, out var role))
                        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
                            title: "Invalid invitation", detail: "Provide a valid email address and building role.");
                    return store.Create(buildingId, owner.Value, email, role,
                        ControlAuditEvent.From(context, "building.invitation.created", "building_invitation", null), attemptId) switch
                    {
                        BuildingInvitationCreateStatus.Created or BuildingInvitationCreateStatus.Duplicate => Results.Accepted(),
                        BuildingInvitationCreateStatus.RateLimited => Results.Problem(
                            statusCode: StatusCodes.Status429TooManyRequests, title: "Invitation limit reached"),
                        BuildingInvitationCreateStatus.NotAuthorized => Results.NotFound(),
                        BuildingInvitationCreateStatus.AttemptCompleted => AttemptTerminal("completed", StatusCodes.Status409Conflict),
                        BuildingInvitationCreateStatus.AttemptFenced => AttemptTerminal("fenced", StatusCodes.Status409Conflict),
                        BuildingInvitationCreateStatus.AttemptConflict => AttemptConflict(),
                        BuildingInvitationCreateStatus.AttemptRateLimited => AttemptLimit(),
                        _ => throw new InvalidOperationException("Invalid invitation creation status.")
                    };
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("CreateBuildingInvitation")
            .WithSummary("Invite an email address to a building.");

        app.MapDelete("/api/buildings/{buildingId:guid}/invitations/{invitationId:guid}",
                (Guid buildingId, Guid invitationId, HttpContext context, BuildingInvitationStore store) =>
                {
                    var owner = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (owner is null) return Results.Forbid();
                    if (!TryReadAttempt(context, out var attemptId)) return InvalidAttempt();
                    if (invitationId == Guid.Empty) return Results.NotFound();
                    return ChangeResult(store.Revoke(buildingId, invitationId, owner.Value,
                        ControlAuditEvent.From(context, "building.invitation.revoked", "building_invitation",
                            invitationId.ToString("D")), attemptId));
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("RevokeBuildingInvitation")
            .WithSummary("Revoke a pending building invitation.");

        app.MapPost("/api/buildings/{buildingId:guid}/invitations/attempts/{attemptId:guid}/reconcile",
                (Guid buildingId, Guid attemptId, HttpContext context, BuildingInvitationStore store) =>
                {
                    context.Response.Headers.CacheControl = "no-store";
                    var owner = BuildingAuthorizationContext.GetUserAccountId(context);
                    if (owner is null) return Results.Forbid();
                    if (attemptId == Guid.Empty) return InvalidAttempt();
                    return store.Reconcile(buildingId, owner.Value, attemptId,
                        ControlAuditEvent.From(context, "building.invitation.attempt.fenced",
                            "building_invitation_attempt", attemptId.ToString("D"))) switch
                    {
                        BuildingInvitationReconcileStatus.Completed => AttemptTerminal("completed"),
                        BuildingInvitationReconcileStatus.Fenced => AttemptTerminal("fenced"),
                        BuildingInvitationReconcileStatus.NotAuthorized => Results.NotFound(),
                        BuildingInvitationReconcileStatus.AttemptConflict => AttemptConflict(),
                        BuildingInvitationReconcileStatus.AttemptRateLimited => AttemptLimit(),
                        _ => throw new InvalidOperationException("Invalid invitation reconciliation status.")
                    };
                })
            .RequireBuildingAccess(BuildingRole.Owner)
            .WithName("ReconcileBuildingInvitationAttempt")
            .WithSummary("Complete or fence an invitation attempt without replaying it.");

        app.MapGet("/api/invitations", (int? offset, int? limit, HttpContext context, BuildingInvitationStore store) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            return TryReadIdentity(context, out _, out var email)
                ? Results.Ok(store.ListForInvitee(email, true, Math.Max(0, offset ?? 0), Math.Clamp(limit ?? 50, 1, 100)))
                : Results.Forbid();
        }).RequireAuthorization().WithName("ListMyBuildingInvitations")
            .WithSummary("List invitations matching the caller's verified email.");

        app.MapPost("/api/invitations/{invitationId:guid}/accept",
                (Guid invitationId, HttpContext context, BuildingInvitationStore store) =>
                    Respond(invitationId, context, store, true))
            .RequireAuthorization().WithName("AcceptBuildingInvitation")
            .WithSummary("Accept a pending invitation for the caller's verified email.");

        app.MapPost("/api/invitations/{invitationId:guid}/decline",
                (Guid invitationId, HttpContext context, BuildingInvitationStore store) =>
                    Respond(invitationId, context, store, false))
            .RequireAuthorization().WithName("DeclineBuildingInvitation")
            .WithSummary("Decline a pending invitation for the caller's verified email.");
    }

    private static IResult Respond(Guid invitationId, HttpContext context, BuildingInvitationStore store, bool accept)
    {
        if (!TryReadIdentity(context, out var userId, out var email)) return Results.Forbid();
        if (invitationId == Guid.Empty) return Results.NotFound();
        return ChangeResult(store.Respond(invitationId, userId, email, true, accept,
            ControlAuditEvent.From(context, accept ? "building.invitation.accepted" : "building.invitation.declined",
                "building_invitation", invitationId.ToString("D"))));
    }

    private static IResult ChangeResult(BuildingInvitationChangeStatus status) => status switch
    {
        BuildingInvitationChangeStatus.Changed => Results.NoContent(),
        BuildingInvitationChangeStatus.Unavailable or BuildingInvitationChangeStatus.NotAuthorized => Results.NotFound(),
        BuildingInvitationChangeStatus.AttemptCompleted => AttemptTerminal("completed", StatusCodes.Status409Conflict),
        BuildingInvitationChangeStatus.AttemptFenced => AttemptTerminal("fenced", StatusCodes.Status409Conflict),
        BuildingInvitationChangeStatus.AttemptConflict => AttemptConflict(),
        BuildingInvitationChangeStatus.AttemptRateLimited => AttemptLimit(),
        _ => throw new InvalidOperationException("Invalid invitation change status.")
    };

    private static IResult AttemptTerminal(string status, int statusCode = StatusCodes.Status200OK) =>
        Results.Json(new { status }, statusCode: statusCode);

    private static IResult AttemptConflict() => Results.Problem(statusCode: StatusCodes.Status409Conflict,
        title: "Invitation attempt conflict", detail: "The attempt cannot be used for this request.");

    private static IResult AttemptLimit() => Results.Problem(statusCode: StatusCodes.Status429TooManyRequests,
        type: "urn:devices:problem:invitation-attempt-limit", title: "Invitation attempt limit reached",
        detail: "The attempt was not completed or fenced. Recovery requires available capacity.");

    private static IResult InvalidAttempt() => Results.Problem(statusCode: StatusCodes.Status400BadRequest,
        title: "Invalid invitation attempt", detail: "Provide a single non-empty UUID in X-Invitation-Attempt.");

    private static bool TryReadAttempt(HttpContext context, out Guid? attemptId)
    {
        attemptId = null;
        if (!context.Request.Headers.TryGetValue("X-Invitation-Attempt", out var values)) return true;
        if (values.Count != 1 || !Guid.TryParseExact(values[0], "D", out var attempt) || attempt == Guid.Empty)
            return false;
        attemptId = attempt;
        return true;
    }

    private static bool TryReadIdentity(HttpContext context, out Guid userId, out string email)
    {
        email = string.Empty;
        return VerifiedInvitationIdentity.TryRead(context.User, out userId, out var claimEmail) &&
            TryNormalizeEmail(claimEmail, out email);
    }

    private static bool TryNormalizeEmail(string? value, out string email)
    {
        email = string.Empty;
        if (value is null) return false;
        try { email = BuildingInvitationStore.NormalizeEmail(value); return true; }
        catch (ArgumentException) { return false; }
    }

}
