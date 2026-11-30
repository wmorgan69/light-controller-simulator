using System.Security.Claims;

public sealed record ControlAuditEvent(
    DateTimeOffset OccurredAt,
    Guid? ActorUserId,
    string ActorSubject,
    string Action,
    string TargetType,
    string? TargetId,
    string Outcome,
    string CorrelationId)
{
    public static ControlAuditEvent From(
        HttpContext context, string action, string targetType, string? targetId) =>
        new(
            DateTimeOffset.UtcNow,
            Guid.TryParse(context.User.FindFirstValue("https://devices.example/user_account_id"), out var actorId)
                ? actorId
                : null,
            context.User.FindFirstValue("sub") ?? "unknown",
            action,
            targetType,
            targetId,
            "success",
            context.TraceIdentifier);

    public static ControlAuditEvent ForBuildingEntity(
        HttpContext context, string action, string targetType, Guid buildingId, string entityId) =>
        From(context, action, targetType,
            $"buildings/{buildingId:D}/{targetType}s/{Uri.EscapeDataString(entityId)}");
}
