using System.Reflection;
using System.Text.Json;
using Devices.Contracts;
using MQTTnet;

public sealed class HeartbeatPublisherTests
{
    [Fact]
    public async Task SchedulerPublishesImmediatelyAndEveryTenSecondsWithoutChanges()
    {
        var scheduler = new HeartbeatScheduler();
        var now = new DateTimeOffset(2025, 1, 1, 0, 0, 0, TimeSpan.Zero);
        var calls = 0;
        Task Publish() { calls++; return Task.CompletedTask; }
        await scheduler.PublishDueAsync(now, Publish);
        await scheduler.PublishDueAsync(now.AddSeconds(9), Publish);
        Assert.Equal(1, calls);
        await scheduler.PublishDueAsync(now.AddSeconds(10), Publish);
        await scheduler.PublishDueAsync(now.AddSeconds(20), Publish);
        Assert.Equal(3, calls);
    }

    [Theory]
    [InlineData(true, "heartbeat", false)]
    [InlineData(false, "state.changed", true)]
    public void MessageKeepsBuildingTopicAndOnlyStateIsRetained(bool heartbeat, string eventType, bool retained)
    {
        var state = DeviceIds.CreateBuilding().First();
        var buildingId = Guid.NewGuid();
        var factory = typeof(MqttTelemetryPublisher).GetMethod("CreateTelemetryMessage",
            BindingFlags.Static | BindingFlags.NonPublic)!;
        var message = (MqttApplicationMessage)factory.Invoke(null, [buildingId, state, heartbeat, false])!;
        using var json = JsonDocument.Parse(message.Payload);
        Assert.Equal($"buildings/{buildingId:D}/controllers/{state.Id}/telemetry", message.Topic);
        Assert.Equal(retained, message.Retain);
        Assert.Equal(eventType, json.RootElement.GetProperty("eventType").GetString());
        Assert.Equal(state.Revision, json.RootElement.GetProperty("state").GetProperty("revision").GetInt32());
    }
}
