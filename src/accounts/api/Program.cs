using Devices.Accounts.Api.Endpoints;
using Devices.Accounts.Api.Persistence;
using Devices.Accounts.Api.Services;
using Devices.Security;
using System.Text.Json.Serialization;

var builder = WebApplication.CreateBuilder(args);
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));
builder.Services.AddValidation();
builder.Services.AddOpenApi();
builder.Services.AddProblemDetails();
builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
builder.Services.AddHttpClient(nameof(IdentityProviderAdmin)).RemoveAllLoggers();
builder.Services.AddHttpClient(nameof(GatewaySessionRevoker));
builder.Services.AddSingleton<AccountsStore>();
builder.Services.AddSingleton<IIdentityProviderAdmin, IdentityProviderAdmin>();
builder.Services.AddSingleton<IAccountsService, AccountsService>();
builder.Services.AddSingleton<GatewaySessionRevoker>();
builder.Services.AddSingleton<RevocationWorkerHealth>();
builder.Services.AddHostedService<SessionRevocationWorker>();
builder.Services.AddHostedService<AuditRetentionWorker>();

var app = builder.Build();
_ = app.Services.GetRequiredService<AccountsStore>();
app.UseExceptionHandler();
app.UseStatusCodePages();
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi().AllowAnonymous();
}

app.UseAuthentication();
app.UseAuthorization();
app.MapAccountsEndpoints();
app.MapGet("/health/ready", IResult (RevocationWorkerHealth health) =>
    {
        return health.IsHealthy
            ? TypedResults.Ok(new { status = "ready" })
            : TypedResults.Problem(
                statusCode: StatusCodes.Status503ServiceUnavailable,
                title: "Session revocation pending");
    })
    .AllowAnonymous()
    .WithName("AccountsReadiness")
    .WithSummary("Readiness check includes session revocation worker health.");

if (args.Length > 0 && args[0] == "bootstrap-admin")
{
    if (args.Length != 3 || args[1] != "--auth0-user-id" || string.IsNullOrWhiteSpace(args[2]))
        throw new ArgumentException("Usage: bootstrap-admin --auth0-user-id <id>");
    await app.Services.GetRequiredService<IAccountsService>()
        .BootstrapAdminAsync(args[2], CancellationToken.None);
    return;
}

await app.RunAsync();

public partial class Program { }
