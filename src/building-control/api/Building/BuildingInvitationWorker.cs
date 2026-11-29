public sealed class BuildingInvitationWorker(
    BuildingInvitationStore store,
    IAccountInvitationClient accounts,
    ILogger<BuildingInvitationWorker> logger) : BackgroundService
{
    private const int BatchSize = 20;
    private static readonly TimeSpan Interval = TimeSpan.FromSeconds(30);

    public async Task RunPassAsync(CancellationToken cancellationToken)
    {
        store.Expire(100);
        for (var index = 0; index < BatchSize; index++)
        {
            var result = await store.ProcessNextAsync(ProvisionAsync, cancellationToken);
            if (result == ProvisioningAttemptStatus.None)
                break;
        }
    }

    private async Task<bool> ProvisionAsync(string email, CancellationToken cancellationToken)
    {
        try
        {
            await accounts.ProvisionAsync(email, cancellationToken);
            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (HttpRequestException exception)
        {
            logger.LogWarning("Building invitation provisioning failed ({ErrorType}); it will be retried.",
                exception.GetType().Name);
            return false;
        }
        catch (OperationCanceledException)
        {
            logger.LogWarning("Building invitation provisioning timed out; it will be retried.");
            return false;
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await RunPassAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                logger.LogError("Building invitation processing failed ({ErrorType}); retrying.",
                    exception.GetType().Name);
            }

            try
            {
                await Task.Delay(Interval, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
        }
    }
}
