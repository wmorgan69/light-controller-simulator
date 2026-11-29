public sealed class BuildingEditorStartupService(
    BuildingRuntimeRegistry runtimes,
    MqttTelemetryPublisher mqtt,
    ILoggerFactory loggerFactory) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken)
    {
        runtimes.InitializeEditors(mqtt, loggerFactory);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
