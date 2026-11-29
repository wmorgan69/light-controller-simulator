using System.Text.Json.Serialization;
using Devices.Security;

var initializationOnly = args.Length == 1 && args[0] == "--initialize-telemetry";
var builder = WebApplication.CreateBuilder(initializationOnly ? Array.Empty<string>() : args);
if (initializationOnly)
{
    var initializationConnectionString = builder.Configuration.GetConnectionString("TelemetryInitialization");
    if (string.IsNullOrWhiteSpace(initializationConnectionString))
        throw new InvalidOperationException("ConnectionStrings:TelemetryInitialization must be configured for telemetry schema initialization.");
    TelemetryStore.InitializeDatabase(initializationConnectionString);
    return;
}

builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));
builder.Services.AddProblemDetails();
builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
builder.Services.AddHttpClient(nameof(InstrumentationM2MTokenProvider));
builder.Services.AddSingleton<InstrumentationM2MTokenProvider>();
builder.Services.AddSingleton<IInstrumentationM2MTokenProvider>(provider =>
    provider.GetRequiredService<InstrumentationM2MTokenProvider>());
builder.Services.AddSingleton<TelemetryStoreRegistry>();
builder.Services.AddSingleton<TelemetrySubscriber>();
builder.Services.AddHostedService(provider => provider.GetRequiredService<TelemetrySubscriber>());
builder.Services.AddHttpContextAccessor();
builder.Services.AddHttpClient("building-control-access", client =>
    client.Timeout = TimeSpan.FromSeconds(2))
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddSingleton<IBuildingAccessResolver, BuildingControlAccessResolver>();
builder.Services.AddSingleton(new BuildingAuthorizationOptions(
    AllowMachineSnapshots: false, AllowMachineDiscovery: false));

var app = builder.Build();
app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();
app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
TelemetryApiEndpoints.Map(app);

app.Run();
