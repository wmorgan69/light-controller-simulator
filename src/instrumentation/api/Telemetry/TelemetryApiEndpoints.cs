using Devices.Security;

/// <summary>Transport health and recent snapshot availability for one building.</summary>
public sealed record BuildingStatusResponse(
    bool MqttConnected,
    bool HttpAvailable,
    DateTimeOffset? LastMqttConnectedAt,
    string Message,
    string? SimulatorHttpSource,
    bool BuildingSnapshotAvailable);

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
        app.MapGet("/api/buildings/{buildingId:guid}/traffic",
                (Guid buildingId, TelemetryStoreRegistry stores) =>
                    stores.GetTrafficSnapshot(buildingId) is { } snapshot
                        ? Results.Ok(snapshot)
                        : Results.NotFound())
            .RequireBuildingAccess(BuildingRole.Viewer);
        app.MapGet("/api/buildings/{buildingId:guid}/status",
                (Guid buildingId, TelemetryStoreRegistry stores, TelemetrySubscriber subscriber) =>
                {
                    if (!stores.TryGet(buildingId, out var store)) return Results.NotFound();
                    var transport = subscriber.Status;
                    return Results.Ok(new BuildingStatusResponse(
                        transport.MqttConnected,
                        transport.HttpAvailable,
                        transport.LastMqttConnectedAt,
                        transport.Message,
                        transport.SimulatorHttpSource,
                        store.HasCurrentSnapshot));
                })
            .RequireBuildingAccess(BuildingRole.Viewer);
    }
}
