using System.Threading.Channels;

public sealed class ControlAuditEventQueue : IHostedService
{
    private readonly ILogger<ControlAuditEventQueue> logger;
    private readonly IControlAuditEventStore store;
    private readonly Channel<ControlAuditEvent> queue;
    private readonly CancellationTokenSource processingCts = new();
    private readonly int drainSeconds;
    private readonly int retryDelayMilliseconds;
    private Task? processingTask;
    private long droppedCount;

    public ControlAuditEventQueue(
        ILogger<ControlAuditEventQueue> logger,
        IControlAuditEventStore store,
        IConfiguration configuration)
    {
        this.logger = logger;
        this.store = store;
        Capacity = configuration.GetValue("ControlAudit:QueueCapacity", 1024);
        drainSeconds = configuration.GetValue("ControlAudit:ShutdownDrainSeconds", 5);
        retryDelayMilliseconds = configuration.GetValue("ControlAudit:RetryDelayMilliseconds", 100);
        if (Capacity is < 1 or > 100_000 || drainSeconds is < 1 or > 60 ||
            retryDelayMilliseconds is < 0 or > 5_000)
            throw new InvalidOperationException("Control audit queue capacity and shutdown drain timeout are outside their supported bounds.");
        queue = Channel.CreateBounded<ControlAuditEvent>(new BoundedChannelOptions(Capacity)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.Wait
        });
    }

    public int Capacity { get; }
    public long DroppedCount => Interlocked.Read(ref droppedCount);

    public bool Enqueue(ControlAuditEvent auditEvent)
    {
        if (queue.Writer.TryWrite(auditEvent)) return true;
        Interlocked.Increment(ref droppedCount);
        logger.LogError("Control audit queue is full; audit event dropped. Dropped count: {DroppedCount}.",
            DroppedCount);
        return false;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        processingTask = ProcessAsync(processingCts.Token);
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        queue.Writer.TryComplete();
        using var drainCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        drainCts.CancelAfter(TimeSpan.FromSeconds(drainSeconds));
        if (processingTask is null) return;
        try
        {
            await processingTask.WaitAsync(drainCts.Token);
        }
        catch (OperationCanceledException)
        {
            processingCts.Cancel();
            while (queue.Reader.TryRead(out _))
                Interlocked.Increment(ref droppedCount);
            try { await processingTask; }
            catch (OperationCanceledException) { }
        }
    }

    private async Task ProcessAsync(CancellationToken cancellationToken)
    {
        await foreach (var auditEvent in queue.Reader.ReadAllAsync(cancellationToken))
        {
            var written = false;
            for (var attempt = 1; attempt <= 3; attempt++)
            {
                try
                {
                    await store.WriteAsync(auditEvent, cancellationToken);
                    written = true;
                    break;
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    Interlocked.Increment(ref droppedCount);
                    throw;
                }
                catch (Exception exception)
                {
                    if (attempt == 3)
                    {
                        logger.LogError(
                            "Control audit write failed after bounded retries ({ErrorType}); audit event dropped.",
                            exception.GetType().Name);
                        break;
                    }
                    if (retryDelayMilliseconds > 0)
                    {
                        try
                        {
                            await Task.Delay(
                                TimeSpan.FromMilliseconds(retryDelayMilliseconds * attempt), cancellationToken);
                        }
                        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                        {
                            Interlocked.Increment(ref droppedCount);
                            throw;
                        }
                    }
                }
            }
            if (!written) Interlocked.Increment(ref droppedCount);
        }
    }
}
