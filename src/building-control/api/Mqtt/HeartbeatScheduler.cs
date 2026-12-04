public sealed class HeartbeatScheduler
{
    private DateTimeOffset nextDue = DateTimeOffset.MinValue;

    public async Task PublishDueAsync(DateTimeOffset now, Func<Task> publish)
    {
        if (now < nextDue) return;
        nextDue = now.AddSeconds(10);
        await publish();
    }
}
