using Devices.Security;

public static class TelemetryApiEndpoints
{
    public static void Map(WebApplication app)
    {
        app.MapGet("/health/live", () => Results.Ok(new { status = "live" })).AllowAnonymous();
        app.MapGet("/api/buildings/{buildingId:guid}/telemetry",
                (Guid buildingId, TelemetryStoreRegistry stores) =>
                    stores.TryGet(buildingId, out var store)
                        ? Results.Ok(store.GetSnapshot())
                        : Results.NotFound())
            .RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/telemetry/{controllerId}",
                (Guid buildingId, string controllerId, TelemetryStoreRegistry stores) =>
                {
                    if (!stores.TryGet(buildingId, out var store)) return Results.NotFound();
                    return store.GetController(controllerId) is { } state
                        ? Results.Ok(state) : Results.NotFound();
                })
            .RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/events",
                (Guid buildingId, TelemetryStoreRegistry stores) =>
                    stores.TryGet(buildingId, out var store)
                        ? Results.Ok(store.GetEvents())
                        : Results.NotFound())
            .RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/status",
                (Guid buildingId, TelemetryStoreRegistry stores, TelemetrySubscriber subscriber) =>
                    stores.TryGet(buildingId, out _)
                        ? Results.Ok(subscriber.Status)
                        : Results.NotFound())
            .RequireBuildingAccess(BuildingRole.Viewer);
    }
}
