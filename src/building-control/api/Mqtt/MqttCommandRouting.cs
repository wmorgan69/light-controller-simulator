using Devices.Contracts;

public static class MqttCommandRouting
{
    public static bool IsValid(string? topic, DeviceCommand command, out Guid buildingId)
    {
        var parts = topic?.Split('/');
        buildingId = Guid.Empty;
        return parts is { Length: 5 } &&
            parts[0] == "buildings" &&
            Guid.TryParseExact(parts[1], "D", out buildingId) &&
            parts[2] == "controllers" &&
            IsTopicLevel(parts[3]) &&
            parts[4] == "commands" &&
            IsTopicLevel(command.CommandId) &&
            string.Equals(parts[3], command.ControllerId, StringComparison.Ordinal);
    }

    private static bool IsTopicLevel(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= 128 &&
        value.All(character => character is not ('/' or '+' or '#') && !char.IsControl(character));
}
