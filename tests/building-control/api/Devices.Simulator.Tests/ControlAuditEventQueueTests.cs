using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

public sealed class ControlAuditEventQueueTests
{
    [Fact]
    public async Task FullQueueCountsDroppedEventsAndDrainsQueuedEventsOnShutdown()
    {
        var store = new BlockingAuditStore();
        var queue = CreateQueue(store, capacity: 1);
        await queue.StartAsync(CancellationToken.None);
        Assert.True(queue.Enqueue(Event("first")));
        await store.FirstWriteStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.True(queue.Enqueue(Event("second")));
        Assert.False(queue.Enqueue(Event("dropped")));
        Assert.Equal(1, queue.DroppedCount);

        store.ReleaseFirstWrite.TrySetResult();
        await queue.StopAsync(CancellationToken.None);

        Assert.Equal(new[] { "first", "second" }, store.WrittenActions);
        Assert.Equal(1, queue.DroppedCount);
    }

    [Fact]
    public async Task FailedWriteIsRetriedThreeTimesAndCountedAsDropped()
    {
        var store = new FailingAuditStore();
        var queue = CreateQueue(store, capacity: 2);
        await queue.StartAsync(CancellationToken.None);
        Assert.True(queue.Enqueue(Event("failure")));

        await queue.StopAsync(CancellationToken.None);

        Assert.Equal(3, store.Attempts);
        Assert.Equal(1, queue.DroppedCount);
    }

    private static ControlAuditEventQueue CreateQueue(IControlAuditEventStore store, int capacity)
    {
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ControlAudit:QueueCapacity"] = capacity.ToString(),
            ["ControlAudit:ShutdownDrainSeconds"] = "5",
            ["ControlAudit:RetryDelayMilliseconds"] = "0"
        }).Build();
        return new ControlAuditEventQueue(
            NullLogger<ControlAuditEventQueue>.Instance, store, configuration);
    }

    private static ControlAuditEvent Event(string action) =>
        new(DateTimeOffset.UtcNow, null, "test-subject", action, "test-target", null, "success", "test-correlation");

    private sealed class BlockingAuditStore : IControlAuditEventStore
    {
        private readonly List<string> writtenActions = [];
        private int writeCount;

        public TaskCompletionSource FirstWriteStarted { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseFirstWrite { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public IReadOnlyList<string> WrittenActions
        {
            get { lock (writtenActions) return writtenActions.ToArray(); }
        }

        public async Task WriteAsync(ControlAuditEvent auditEvent, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref writeCount) == 1)
            {
                FirstWriteStarted.TrySetResult();
                await ReleaseFirstWrite.Task.WaitAsync(cancellationToken);
            }
            lock (writtenActions) writtenActions.Add(auditEvent.Action);
        }

        public Task<int> DeleteExpiredAsync(CancellationToken cancellationToken) => Task.FromResult(0);
    }

    private sealed class FailingAuditStore : IControlAuditEventStore
    {
        public int Attempts { get; private set; }

        public Task WriteAsync(ControlAuditEvent auditEvent, CancellationToken cancellationToken)
        {
            Attempts++;
            throw new InvalidOperationException("test failure");
        }

        public Task<int> DeleteExpiredAsync(CancellationToken cancellationToken) => Task.FromResult(0);
    }
}
