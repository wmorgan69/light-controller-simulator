using Microsoft.Extensions.Logging.Abstractions;

public sealed class TelemetryStoreRegistry
{
    private const int MaximumTrafficRecordsPerBuilding = 500;
    private const int MaximumControllerIdLength = 256;
    private readonly object gate = new();
    private readonly Dictionary<Guid, TelemetryStore> stores = [];
    private readonly Dictionary<Guid, TrafficLog> traffic = [];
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
        traffic.Add(buildingId, new TrafficLog());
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
            traffic.Add(buildingId, new TrafficLog());
            return store;
        }
    }

    public bool RecordTraffic(Guid buildingId, string source, string? controllerId, string activity, string outcome,
        double? responseTimeMs = null)
    {
        lock (gate)
        {
            if (!traffic.TryGetValue(buildingId, out var log)) return false;
            log.Records.Enqueue(new InstrumentationTrafficRecord(
                Guid.NewGuid().ToString("D"), DateTimeOffset.UtcNow, source,
                BoundControllerId(controllerId), activity, outcome, responseTimeMs));
            while (log.Records.Count > MaximumTrafficRecordsPerBuilding)
                log.LastEvictedAt = log.Records.Dequeue().Timestamp;
            return true;
        }
    }

    public InstrumentationTrafficSnapshot? GetTrafficSnapshot(Guid buildingId)
    {
        lock (gate)
        {
            if (!traffic.TryGetValue(buildingId, out var log)) return null;
            var observedAt = DateTimeOffset.UtcNow;
            var coverageStart = log.LastEvictedAt is { } lastEvictedAt && lastEvictedAt > log.CreatedAt
                ? lastEvictedAt
                : log.CreatedAt;
            return new InstrumentationTrafficSnapshot(observedAt, coverageStart, log.Records.ToArray());
        }
    }

    private static string? BoundControllerId(string? controllerId)
    {
        if (controllerId is null || controllerId.Length <= MaximumControllerIdLength)
            return controllerId;

        const string suffix = "...";
        var prefixLength = MaximumControllerIdLength - suffix.Length;
        if (char.IsHighSurrogate(controllerId[prefixLength - 1]) &&
            char.IsLowSurrogate(controllerId[prefixLength]))
            prefixLength--;
        return controllerId[..prefixLength] + suffix;
    }

    private sealed class TrafficLog
    {
        public DateTimeOffset CreatedAt { get; } = DateTimeOffset.UtcNow;
        public DateTimeOffset? LastEvictedAt { get; set; }
        public Queue<InstrumentationTrafficRecord> Records { get; } = new();
    }
}
