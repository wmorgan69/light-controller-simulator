using Devices.Contracts;

public sealed class BuildingRuntime(Guid id, BuildingCatalogEntry catalog, BuildingDesignStore store)
{
    private readonly object catalogGate = new();
    private BuildingCatalogEntry currentCatalog = catalog;
    public Guid Id { get; } = id;
    public BuildingCatalogEntry Catalog => Volatile.Read(ref currentCatalog);
    public BuildingDesignStore Store { get; } = store;
    public BuildingSimulator Simulator { get; } = new();
    public BuildingEditorService? Editor { get; set; }

    public BuildingDetailsUpdateResult UpdateDetails(
        BuildingCatalogStore catalogStore, Guid actorId, string name, double? latitude, double? longitude,
        long expectedRevision, ControlAuditEvent audit)
    {
        lock (catalogGate)
        {
            var result = catalogStore.UpdateDetails(Id, actorId, name, latitude, longitude, expectedRevision, audit);
            if (result.Building is { } updated)
                Volatile.Write(ref currentCatalog, updated);
            return result;
        }
    }

    public BuildingDetailsUpdateResult ReconcileDetails(
        BuildingCatalogStore catalogStore, Guid actorId, long expectedRevision, ControlAuditEvent audit)
    {
        lock (catalogGate)
        {
            var result = catalogStore.ReconcileDetails(Id, actorId, expectedRevision, audit);
            if (result.Building is { } current)
                Volatile.Write(ref currentCatalog, current);
            return result;
        }
    }
}

public sealed class BuildingRuntimeRegistry
{
    private readonly object gate = new();
    private readonly Dictionary<Guid, BuildingRuntime> runtimes = [];
    private readonly string connectionString;
    private readonly BuildingCatalogStore catalogStore;
    private readonly int maximumBuildings;

    public BuildingRuntimeRegistry(
        IConfiguration configuration,
        BuildingCatalogStore catalogStore)
    {
        connectionString = configuration.GetConnectionString("Control")
            ?? throw new InvalidOperationException("ConnectionStrings:Control must be configured for Building Control.");
        this.catalogStore = catalogStore;
        maximumBuildings = configuration.GetValue<int?>("BuildingControl:MaxBuildings") ?? 10;
        if (maximumBuildings < 1)
            throw new InvalidOperationException("BuildingControl:MaxBuildings must be a positive integer.");

        BuildingDesignStore.ValidateDatabase(connectionString);
        var buildings = catalogStore.ReadAll();
        if (buildings.Count > maximumBuildings)
            throw new InvalidOperationException(
                $"The database contains {buildings.Count} buildings, exceeding BuildingControl:MaxBuildings ({maximumBuildings}).");
        foreach (var building in buildings)
            runtimes.Add(building.Id, CreateRuntime(building));
    }

    public IReadOnlyList<BuildingRuntime> All
    {
        get
        {
            lock (gate) return runtimes.Values.OrderBy(runtime => runtime.Catalog.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(runtime => runtime.Id).ToArray();
        }
    }

    public int MaximumBuildings => maximumBuildings;

    public bool TryGet(Guid buildingId, out BuildingRuntime runtime)
    {
        lock (gate) return runtimes.TryGetValue(buildingId, out runtime!);
    }

    public bool Register(
        BuildingCatalogEntry building,
        MqttTelemetryPublisher mqtt,
        ILoggerFactory loggerFactory)
    {
        lock (gate)
        {
            if (runtimes.ContainsKey(building.Id)) return true;
            if (runtimes.Count >= maximumBuildings) return false;
            var runtime = CreateRuntime(building);
            runtime.Editor = new BuildingEditorService(runtime.Id, runtime.Store, runtime.Simulator, mqtt,
                loggerFactory.CreateLogger<BuildingEditorService>());
            runtimes.Add(building.Id, runtime);
            mqtt.RequestInitialStatePublication(building.Id);
            return true;
        }
    }

    public void InitializeEditors(MqttTelemetryPublisher mqtt, ILoggerFactory loggerFactory)
    {
        lock (gate)
        {
            foreach (var runtime in runtimes.Values)
                runtime.Editor ??= new BuildingEditorService(runtime.Id, runtime.Store, runtime.Simulator, mqtt,
                    loggerFactory.CreateLogger<BuildingEditorService>());
        }
    }

    public IReadOnlyList<ControllerState> GetAllControllers() =>
        All.SelectMany(runtime => runtime.Simulator.GetControllers()).ToArray();

    private BuildingRuntime CreateRuntime(BuildingCatalogEntry building) =>
        new(building.Id, building, new BuildingDesignStore(connectionString, building.Id));
}
