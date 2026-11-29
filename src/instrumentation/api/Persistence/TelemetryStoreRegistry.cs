using Microsoft.Extensions.Logging.Abstractions;

public sealed class TelemetryStoreRegistry
{
    private readonly object gate = new();
    private readonly Dictionary<Guid, TelemetryStore> stores = [];
    private readonly IConfiguration configuration;
    private readonly ILoggerFactory loggerFactory;
    private readonly int maximumBuildings;

    public TelemetryStoreRegistry(IConfiguration configuration, ILoggerFactory loggerFactory)
    {
        this.configuration = configuration;
        this.loggerFactory = loggerFactory;
        maximumBuildings = configuration.GetValue<int?>("Telemetry:MaxBuildings") ?? 10;
        if (maximumBuildings < 1)
            throw new InvalidOperationException("Telemetry:MaxBuildings must be a positive integer.");
    }

    public TelemetryStoreRegistry(Guid buildingId, TelemetryStore store)
    {
        configuration = null!;
        loggerFactory = NullLoggerFactory.Instance;
        maximumBuildings = 1;
        stores.Add(buildingId, store);
    }

    public IReadOnlyList<Guid> BuildingIds
    {
        get { lock (gate) return stores.Keys.Order().ToArray(); }
    }

    public bool TryGet(Guid buildingId, out TelemetryStore store)
    {
        lock (gate) return stores.TryGetValue(buildingId, out store!);
    }

    public TelemetryStore GetOrCreate(Guid buildingId)
    {
        lock (gate)
        {
            if (stores.TryGetValue(buildingId, out var existing)) return existing;
            if (stores.Count >= maximumBuildings)
                throw new InvalidOperationException(
                    $"The discovered building count exceeds Telemetry:MaxBuildings ({maximumBuildings}).");
            var store = new TelemetryStore(buildingId, configuration,
                loggerFactory.CreateLogger<TelemetryStore>());
            stores.Add(buildingId, store);
            return store;
        }
    }
}
