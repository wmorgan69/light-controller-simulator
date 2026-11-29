public sealed class ControlAuditRetentionWorker : BackgroundService
{
    private static readonly TimeSpan DailyInterval = TimeSpan.FromHours(24);
    private readonly IControlAuditEventStore store;
    private readonly ILogger<ControlAuditRetentionWorker> logger;
    private readonly int maxBatchesPerRun;
    private readonly TimeSpan retryDelay;

    public ControlAuditRetentionWorker(
        IControlAuditEventStore store,
        ILogger<ControlAuditRetentionWorker> logger,
        IConfiguration configuration)
    {
        this.store = store;
        this.logger = logger;
        maxBatchesPerRun = configuration.GetValue("ControlAudit:RetentionMaxBatchesPerRun", 10);
        var retrySeconds = configuration.GetValue("ControlAudit:RetentionRetrySeconds", 60);
        if (maxBatchesPerRun is < 1 or > 100 || retrySeconds is < 1 or > 3600)
            throw new InvalidOperationException("Control audit retention batch and retry settings are outside their supported bounds.");
        retryDelay = TimeSpan.FromSeconds(retrySeconds);
    }

    public async Task<TimeSpan> RunRetentionPassAsync(CancellationToken cancellationToken)
    {
        var deletedTotal = 0;
        for (var batch = 0; batch < maxBatchesPerRun; batch++)
        {
            int deleted;
            try
            {
                deleted = await store.DeleteExpiredAsync(cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                logger.LogError(
                    "Control audit retention failed ({ErrorType}); retrying in {RetrySeconds} seconds.",
                    exception.GetType().Name, retryDelay.TotalSeconds);
                return retryDelay;
            }

            if (deleted is < 0 or > IControlAuditEventStore.RetentionBatchSize)
            {
                logger.LogError(
                    "Control audit retention returned an invalid batch count; retrying in {RetrySeconds} seconds.",
                    retryDelay.TotalSeconds);
                return retryDelay;
            }

            deletedTotal += deleted;
            if (deleted < IControlAuditEventStore.RetentionBatchSize)
            {
                if (deletedTotal > 0)
                    logger.LogInformation("Removed {Count} expired control audit records.", deletedTotal);
                return DailyInterval;
            }
        }

        logger.LogWarning(
            "Control audit retention reached its {BatchLimit}-batch work budget; retrying in {RetrySeconds} seconds.",
            maxBatchesPerRun, retryDelay.TotalSeconds);
        return retryDelay;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var delay = await RunRetentionPassAsync(stoppingToken);
            try
            {
                await Task.Delay(delay, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
        }
    }
}
