public sealed class BuildingTelemetryRepublisher
{
    private readonly object gate = new();
    private readonly Dictionary<Guid, (long Version, long Published)> buildings = [];

    public void Register(Guid buildingId)
    {
        lock (gate)
            buildings.TryAdd(buildingId, (1, 0));
    }

    public void MarkChanged(Guid buildingId)
    {
        lock (gate)
        {
            if (buildings.TryGetValue(buildingId, out var state))
                buildings[buildingId] = (state.Version + 1, state.Published);
        }
    }

    public async Task PublishPendingAsync(Func<Guid, Task<bool>> publish)
    {
        KeyValuePair<Guid, (long Version, long Published)>[] pending;
        lock (gate)
            pending = buildings.Where(pair => pair.Value.Version != pair.Value.Published).ToArray();

        foreach (var (buildingId, state) in pending)
        {
            if (!await publish(buildingId)) continue;
            lock (gate)
            {
                if (buildings.TryGetValue(buildingId, out var current) && current.Version == state.Version)
                    buildings[buildingId] = (current.Version, current.Version);
            }
        }
    }
}
