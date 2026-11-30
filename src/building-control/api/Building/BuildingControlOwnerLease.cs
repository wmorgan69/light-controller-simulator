using Npgsql;

public sealed class BuildingControlOwnerLease(
    string connectionString,
    IHostApplicationLifetime applicationLifetime,
    ILogger<BuildingControlOwnerLease> logger) : IHostedService, IAsyncDisposable
{
    private readonly object gate = new();
    private readonly Dictionary<Guid, NpgsqlConnection> connections = [];
    private CancellationTokenSource? monitorCancellation;
    private Task? monitorTask;

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var targets = new List<(Guid Id, int LeaseKey)>();
        await using (var catalog = new NpgsqlConnection(connectionString))
        {
            await catalog.OpenAsync(cancellationToken);
            await using var command = catalog.CreateCommand();
            command.CommandText = "SELECT id, runtime_lease_key FROM control.building ORDER BY id";
            await using var reader = await command.ExecuteReaderAsync(cancellationToken);
            while (await reader.ReadAsync(cancellationToken))
                targets.Add((reader.GetGuid(0), reader.GetInt32(1)));
        }

        try
        {
            foreach (var target in targets)
                await AcquireAsync(target.Id, target.LeaseKey, cancellationToken);
            monitorCancellation = new CancellationTokenSource();
            monitorTask = MonitorAsync(monitorCancellation.Token);
        }
        catch
        {
            await ReleaseAllAsync();
            throw;
        }
    }

    public async Task AcquireBuildingAsync(Guid buildingId, int leaseKey, CancellationToken cancellationToken)
    {
        lock (gate)
            if (connections.ContainsKey(buildingId)) return;
        await AcquireAsync(buildingId, leaseKey, cancellationToken);
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (monitorCancellation is not null)
            await monitorCancellation.CancelAsync();
        if (monitorTask is not null)
        {
            try { await monitorTask.WaitAsync(cancellationToken); }
            catch (OperationCanceledException) { }
        }
        await ReleaseAllAsync();
        monitorCancellation?.Dispose();
        monitorCancellation = null;
        monitorTask = null;
    }

    private async Task AcquireAsync(Guid buildingId, int leaseKey, CancellationToken cancellationToken)
    {
        var settings = new NpgsqlConnectionStringBuilder(connectionString)
        {
            Pooling = false,
            Timeout = 5,
            CommandTimeout = 3,
            ApplicationName = $"building-control-lease-{buildingId:N}"
        };
        var candidate = new NpgsqlConnection(settings.ConnectionString);
        try
        {
            await candidate.OpenAsync(cancellationToken);
            await using var command = candidate.CreateCommand();
            command.CommandText = """
                SELECT pg_try_advisory_lock(
                    (SELECT oid::integer FROM pg_database WHERE datname = current_database()), @key)
                """;
            command.Parameters.AddWithValue("key", leaseKey);
            if (await command.ExecuteScalarAsync(cancellationToken) is not true)
                throw new InvalidOperationException($"Another Building Control process already owns building '{buildingId}'.");
            lock (gate)
            {
                if (!connections.TryAdd(buildingId, candidate))
                    throw new InvalidOperationException($"A runtime lease for building '{buildingId}' is already registered.");
            }
        }
        catch
        {
            await candidate.DisposeAsync();
            throw;
        }
    }

    private async Task MonitorAsync(CancellationToken cancellationToken)
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
            while (await timer.WaitForNextTickAsync(cancellationToken))
            {
                KeyValuePair<Guid, NpgsqlConnection>[] active;
                lock (gate) active = connections.ToArray();
                foreach (var (buildingId, leaseConnection) in active)
                {
                    using var probeTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                    probeTimeout.CancelAfter(TimeSpan.FromSeconds(3));
                    await using var command = leaseConnection.CreateCommand();
                    command.CommandText = "SELECT 1";
                    await command.ExecuteScalarAsync(probeTimeout.Token);
                    logger.LogDebug("Building Control lease remains active for building {BuildingId}", buildingId);
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            if (cancellationToken.IsCancellationRequested) return;
            logger.LogError(exception,
                "Building Control lost a PostgreSQL owner lease; stopping the application.");
            applicationLifetime.StopApplication();
        }
    }

    private async Task ReleaseAllAsync()
    {
        NpgsqlConnection[] active;
        lock (gate)
        {
            active = connections.Values.ToArray();
            connections.Clear();
        }
        foreach (var connection in active)
            await connection.DisposeAsync();
    }

    public ValueTask DisposeAsync() => new(StopAsync(CancellationToken.None));
}
