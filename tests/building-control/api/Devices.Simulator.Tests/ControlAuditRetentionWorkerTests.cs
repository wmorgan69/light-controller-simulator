using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

public sealed class ControlAuditRetentionWorkerTests
{
    [Fact]
    public async Task ProcessesBatchesUntilCaughtUpAndSchedulesDailyPass()
    {
        var store = new ScriptedAuditStore(1000, 1000, 23);
        var worker = CreateWorker(store, maxBatches: 3);

        var delay = await worker.RunRetentionPassAsync(CancellationToken.None);

        Assert.Equal(3, store.DeleteCalls);
        Assert.Equal(TimeSpan.FromHours(24), delay);
    }

    [Fact]
    public async Task BacklogIsBoundedPerPassAndRetriedPromptly()
    {
        var store = new ScriptedAuditStore(1000, 1000, 1000, 4);
        var worker = CreateWorker(store, maxBatches: 2);

        var firstDelay = await worker.RunRetentionPassAsync(CancellationToken.None);
        var secondDelay = await worker.RunRetentionPassAsync(CancellationToken.None);

        Assert.Equal(TimeSpan.FromSeconds(15), firstDelay);
        Assert.Equal(TimeSpan.FromHours(24), secondDelay);
        Assert.Equal(4, store.DeleteCalls);
    }

    [Fact]
    public async Task FailedBatchIsRetriedPromptly()
    {
        var store = new ScriptedAuditStore(1000, new InvalidOperationException("test failure"), 7);
        var worker = CreateWorker(store, maxBatches: 3);

        var firstDelay = await worker.RunRetentionPassAsync(CancellationToken.None);
        var secondDelay = await worker.RunRetentionPassAsync(CancellationToken.None);

        Assert.Equal(TimeSpan.FromSeconds(15), firstDelay);
        Assert.Equal(TimeSpan.FromHours(24), secondDelay);
        Assert.Equal(3, store.DeleteCalls);
    }

    private static ControlAuditRetentionWorker CreateWorker(IControlAuditEventStore store, int maxBatches)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ControlAudit:RetentionMaxBatchesPerRun"] = maxBatches.ToString(),
            ["ControlAudit:RetentionRetrySeconds"] = "15"
        }).Build();
        return new ControlAuditRetentionWorker(
            store, NullLogger<ControlAuditRetentionWorker>.Instance, configuration);
    }

    private sealed class ScriptedAuditStore(params object[] results) : IControlAuditEventStore
    {
        private readonly Queue<object> responses = new(results);
        public int DeleteCalls { get; private set; }

        public Task WriteAsync(ControlAuditEvent auditEvent, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task<int> DeleteExpiredAsync(CancellationToken cancellationToken)
        {
            DeleteCalls++;
            var result = responses.Dequeue();
            return result switch
            {
                int count => Task.FromResult(count),
                Exception exception => Task.FromException<int>(exception),
                _ => throw new InvalidOperationException("Unexpected retention test response.")
            };
        }
    }
}
