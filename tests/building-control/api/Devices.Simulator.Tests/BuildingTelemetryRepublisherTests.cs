using System.Threading.Channels;

public sealed class BuildingTelemetryRepublisherTests
{
    [Fact]
    public async Task InitialPublicationSurvivesFullMutationQueueAndTracksConcurrentChange()
    {
        var tracker = new BuildingTelemetryRepublisher();
        var buildingId = Guid.NewGuid();
        var queue = Channel.CreateBounded<int>(new BoundedChannelOptions(128)
        {
            FullMode = BoundedChannelFullMode.DropOldest
        });
        for (var i = 0; i < 128; i++) Assert.True(queue.Writer.TryWrite(i));

        var state = 1;
        tracker.Register(buildingId);
        var publishing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observed = new List<int>();
        var first = tracker.PublishPendingAsync(async id =>
        {
            Assert.Equal(buildingId, id);
            observed.Add(state);
            publishing.SetResult();
            await finish.Task;
            return true;
        });
        await publishing.Task;
        state = 2;
        tracker.MarkChanged(buildingId);
        for (var i = 128; i < 384; i++) Assert.True(queue.Writer.TryWrite(i));
        finish.SetResult();
        await first;
        await tracker.PublishPendingAsync(id => { observed.Add(state); return Task.FromResult(true); });
        await tracker.PublishPendingAsync(_ => throw new InvalidOperationException("No publication should remain pending."));

        Assert.Equal(new[] { 1, 2 }, observed);
        Assert.True(queue.Reader.TryRead(out var firstRemaining));
        Assert.Equal(256, firstRemaining);
    }

    [Fact]
    public async Task FailedPublicationRemainsPendingAndLaterMutationsAreRetried()
    {
        var tracker = new BuildingTelemetryRepublisher();
        var buildingId = Guid.NewGuid();
        tracker.Register(buildingId);
        var calls = 0;
        await tracker.PublishPendingAsync(_ => { calls++; return Task.FromResult(false); });
        await tracker.PublishPendingAsync(_ => { calls++; return Task.FromResult(true); });
        tracker.MarkChanged(buildingId);
        await tracker.PublishPendingAsync(_ => { calls++; return Task.FromResult(true); });
        Assert.Equal(3, calls);
    }
}
