using Devices.Contracts;

public sealed class MqttCommandRoutingTests
{
    private const string BuildingId = "0195b7d0-96d1-7b11-9d8a-7744b0d1c516";

    [Fact]
    public void AcceptsMatchingControllerAndSingleLevelCommandId()
    {
        Assert.True(MqttCommandRouting.IsValid($"buildings/{BuildingId}/controllers/controller-a/commands",
            Command("controller-a", "cmd-1"), out var buildingId));
        Assert.Equal(Guid.Parse(BuildingId), buildingId);
    }

    [Theory]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-a/commands", "controller-b", "cmd-1")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-a/commands", "controller-a", "other/ack")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-a/commands", "controller-a", "#")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-a/commands", "controller-a", "+")]
    [InlineData("buildings//controllers/controller-a/commands", "controller-a", "cmd-1")]
    [InlineData("buildings/not-a-guid/controllers/controller-a/commands", "controller-a", "cmd-1")]
    [InlineData("building/controllers/controller-a/commands", "controller-a", "cmd-1")]
    [InlineData("buildings/0195b7d0-96d1-7b11-9d8a-7744b0d1c516/controllers/controller-a/commands/extra", "controller-a", "cmd-1")]
    public void RejectsMismatchedOrUnsafeRouting(string topic, string controllerId, string commandId)
    {
        Assert.False(MqttCommandRouting.IsValid(topic, Command(controllerId, commandId), out _));
    }

    [Fact]
    public void RejectsOversizedCommandId()
    {
        Assert.False(MqttCommandRouting.IsValid($"buildings/{BuildingId}/controllers/controller-a/commands",
            Command("controller-a", new string('a', 129)), out _));
    }

    private static DeviceCommand Command(string controllerId, string commandId) =>
        new(commandId, controllerId, "trigger", "room-a", null, null, null, DateTimeOffset.UtcNow);
}
