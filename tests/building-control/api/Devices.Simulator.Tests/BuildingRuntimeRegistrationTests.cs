using Microsoft.AspNetCore.Http;

public sealed class BuildingRuntimeRegistrationTests
{
    [Fact]
    public void UncertainCatalogCommitStopsHostAndPropagatesFailure()
    {
        var persisted = false;
        var stopped = false;
        var error = Assert.Throws<BuildingCreationCommitUncertainException>(() => BuildingRuntimeRegistration.Create(
            () => BuildingRuntimeRegistration.ExecuteCatalogCreate(markCommitStarted =>
            {
                markCommitStarted();
                persisted = true;
                throw new IOException("Commit acknowledgement lost");
            }),
            () => stopped = true));

        Assert.True(persisted);
        Assert.True(stopped);
        Assert.IsType<IOException>(error.InnerException);
    }

    [Fact]
    public void PreCommitFailureDoesNotStopHost()
    {
        var stopped = false;
        var failure = new IOException("Insert failed");
        var error = Assert.Throws<IOException>(() => BuildingRuntimeRegistration.Create(
            () => BuildingRuntimeRegistration.ExecuteCatalogCreate(_ => throw failure),
            () => stopped = true));
        Assert.Same(failure, error);
        Assert.False(stopped);
    }

    [Fact]
    public void CatalogLimitDoesNotStopHost()
    {
        var stopped = false;
        var result = BuildingRuntimeRegistration.Create(
            () => new BuildingCreationResult(BuildingCreationStatus.LimitReached, null),
            () => stopped = true);
        Assert.Equal(BuildingCreationStatus.LimitReached, result.Status);
        Assert.False(stopped);
    }

    [Fact]
    public async Task PostCommitRegistrationIgnoresDisconnectedRequest()
    {
        using var request = new CancellationTokenSource();
        var leaseStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finishLease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var registered = false;
        var stopped = false;

        var completion = BuildingRuntimeRegistration.CompleteAsync(
            async token =>
            {
                leaseStarted.SetResult();
                await finishLease.Task;
                Assert.False(token.IsCancellationRequested);
            },
            () => { registered = true; return true; },
            () => stopped = true);
        await leaseStarted.Task;
        request.Cancel();
        finishLease.SetResult();
        await completion;

        Assert.True(registered);
        Assert.False(stopped);
    }

    [Fact]
    public async Task PostCommitFailureStopsHost()
    {
        var stopped = false;
        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            BuildingRuntimeRegistration.CompleteAsync(
                _ => throw new OperationCanceledException(),
                () => true,
                () => stopped = true));
        Assert.True(stopped);
    }

    [Fact]
    public async Task RegistrationRejectionStopsHost()
    {
        var stopped = false;
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            BuildingRuntimeRegistration.CompleteAsync(
                _ => Task.CompletedTask, () => false, () => stopped = true));
        Assert.True(stopped);
    }

    [Fact]
    public void ScopedAuditTargetsDistinguishBuildingsAndRetainEntityId()
    {
        var context = new DefaultHttpContext();
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var firstEvent = ControlAuditEvent.ForBuildingEntity(context, "sensor.triggered", "room", first, "room-1");
        var secondEvent = ControlAuditEvent.ForBuildingEntity(context, "sensor.triggered", "room", second, "room-1");

        Assert.Equal($"buildings/{first:D}/rooms/room-1", firstEvent.TargetId);
        Assert.Equal($"buildings/{second:D}/rooms/room-1", secondEvent.TargetId);
        Assert.NotEqual(firstEvent.TargetId, secondEvent.TargetId);
        Assert.EndsWith("/devices/device%2F1",
            ControlAuditEvent.ForBuildingEntity(context, "fault.created", "device", first, "device/1").TargetId);
    }
}
