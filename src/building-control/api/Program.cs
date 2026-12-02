using System.Text.Json.Serialization;
using Devices.Security;

var initializationOnly = args.Length == 1 && args[0] == "--initialize-control";
var builder = WebApplication.CreateBuilder(initializationOnly ? Array.Empty<string>() : args);
if (initializationOnly)
{
    var initializationConnectionString = builder.Configuration.GetConnectionString("ControlInitialization");
    if (string.IsNullOrWhiteSpace(initializationConnectionString))
        throw new InvalidOperationException("ConnectionStrings:ControlInitialization must be configured for control schema initialization.");
    BuildingDesignStore.InitializeDatabase(initializationConnectionString);
    return;
}

_ = AccountsIdentityLookup.ValidateBaseUri(builder.Configuration["Accounts:BaseUrl"], builder.Environment.EnvironmentName);
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));
builder.Services.AddProblemDetails();
builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
builder.Services.AddSingleton(provider =>
{
    var configuration = provider.GetRequiredService<IConfiguration>();
    var connectionString = configuration.GetConnectionString("Control");
    if (string.IsNullOrWhiteSpace(connectionString))
        throw new InvalidOperationException("ConnectionStrings:Control must be configured for Building Control.");
    var maxBuildings = configuration.GetValue<int?>("BuildingControl:MaxBuildings") ?? 10;
    return new BuildingCatalogStore(connectionString, maxBuildings);
});
builder.Services.AddSingleton(provider =>
{
    var configuration = provider.GetRequiredService<IConfiguration>();
    var connectionString = configuration.GetConnectionString("Control");
    if (string.IsNullOrWhiteSpace(connectionString))
        throw new InvalidOperationException("ConnectionStrings:Control must be configured for Building Control.");
    return new BuildingMembershipStore(connectionString);
});
builder.Services.AddSingleton(provider =>
{
    var configuration = provider.GetRequiredService<IConfiguration>();
    var connectionString = configuration.GetConnectionString("Control");
    if (string.IsNullOrWhiteSpace(connectionString))
        throw new InvalidOperationException("ConnectionStrings:Control must be configured for Building Control.");
    return new BuildingInvitationStore(connectionString);
});
builder.Services.AddSingleton<IBuildingAccessResolver, BuildingMembershipAccessResolver>();
builder.Services.AddSingleton(new BuildingAuthorizationOptions(
    AllowMachineSnapshots: true, AllowMachineDiscovery: true));
builder.Services.AddSingleton<BuildingRuntimeRegistry>();
builder.Services.AddSingleton(provider =>
{
    var configuration = provider.GetRequiredService<IConfiguration>();
    var connectionString = configuration.GetConnectionString("Control");
    if (string.IsNullOrWhiteSpace(connectionString))
        throw new InvalidOperationException("ConnectionStrings:Control must be configured for Building Control.");
    return new BuildingControlOwnerLease(connectionString,
        provider.GetRequiredService<IHostApplicationLifetime>(),
        provider.GetRequiredService<ILogger<BuildingControlOwnerLease>>());
});
builder.Services.AddHostedService(provider => provider.GetRequiredService<BuildingControlOwnerLease>());
builder.Services.AddHttpClient("accounts-identity", client => client.Timeout = TimeSpan.FromSeconds(100))
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddSingleton<IAccountsIdentityLookup, AccountsIdentityLookup>();
builder.Services.AddHttpClient(nameof(AccountInvitationClient), client => client.Timeout = TimeSpan.FromSeconds(30))
    .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddSingleton<IAccountInvitationClient, AccountInvitationClient>();
builder.Services.AddHostedService<BuildingInvitationWorker>();
builder.Services.AddHostedService<BuildingEditorStartupService>();
builder.Services.AddSingleton<MqttTelemetryPublisher>();
builder.Services.AddSingleton<IControlAuditEventStore, PostgresControlAuditEventStore>();
builder.Services.AddSingleton<ControlAuditEventQueue>();
builder.Services.AddHostedService(provider => provider.GetRequiredService<ControlAuditEventQueue>());
builder.Services.AddHostedService<ControlAuditRetentionWorker>();
builder.Services.AddHostedService(provider => provider.GetRequiredService<MqttTelemetryPublisher>());

var app = builder.Build();
app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();
app.UseMiddleware<BuildingAccessAuthorizationMiddleware>();
app.MapBuildingMembershipEndpoints();
app.MapBuildingInvitationEndpoints();
app.MapGet("/health/live", () => Results.Ok(new { status = "live" })).AllowAnonymous();
app.MapGet("/api/buildings", (HttpContext context, BuildingMembershipStore memberships) =>
{
    context.Response.Headers.CacheControl = "no-store";
    return PermissionAuthorization.TryGetUserAccountId(context.User, out var userAccountId)
        ? Results.Ok(memberships.ListForUser(userAccountId))
        : Results.Problem(statusCode: StatusCodes.Status403Forbidden,
            title: "User identity required",
            detail: "A valid user account identity is required.");
}).RequireAuthorization();

app.MapGet("/api/buildings/discovery", (BuildingRuntimeRegistry runtimes, HttpContext context) =>
        PermissionAuthorization.IsMachineToken(context.User)
            ? Results.Ok(new { buildingIds = runtimes.All.Select(runtime => runtime.Id) })
            : Results.Forbid())
    .RequireAuthorization(policy => policy.RequireAssertion(context =>
        PermissionAuthorization.IsMachineToken(context.User) &&
        PermissionAuthorization.HasPermission(context.User, "simulator:read")));

app.MapGet("/api/buildings/{buildingId:guid}", (Guid buildingId, HttpContext context, BuildingMembershipStore memberships) =>
{
    context.Response.Headers.CacheControl = "no-store";
    var userId = BuildingAuthorizationContext.GetUserAccountId(context);
    var building = userId is { } id ? memberships.FindDetailsForUser(buildingId, id) : null;
    return building is null ? Results.NotFound() : Results.Ok(building);
}).RequireBuildingAccess(BuildingRole.Viewer);

app.MapPut("/api/buildings/{buildingId:guid}", (Guid buildingId, UpdateBuildingDetailsRequest request,
    HttpContext context, BuildingCatalogStore catalog, BuildingRuntimeRegistry runtimes,
    IHostApplicationLifetime lifetime, ILoggerFactory loggerFactory) =>
{
    context.Response.Headers.CacheControl = "no-store";
    var name = request.Name?.Trim();
    if (!BuildingDetailsValidation.IsValid(name, request.Latitude, request.Longitude))
        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
            title: "Invalid building details",
            detail: "Provide a nonblank name without NUL characters and either no coordinates or a valid WGS84 coordinate pair.");
    if (!BuildingDetailsValidation.TryParseRevision(request.DetailsRevision, out var expectedRevision))
        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
            title: "Invalid building details revision",
            detail: "Provide a positive decimal-string detailsRevision from the building list or details.");
    var userId = BuildingAuthorizationContext.GetUserAccountId(context);
    if (userId is null) return Results.Forbid();
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    BuildingDetailsUpdateResult result;
    try
    {
        result = runtime.UpdateDetails(catalog, userId.Value, name!, request.Latitude, request.Longitude, expectedRevision,
            ControlAuditEvent.From(context, "building.details.updated", "building", buildingId.ToString("D")));
    }
    catch (BuildingDetailsCommitUncertainException exception)
    {
        loggerFactory.CreateLogger("BuildingDetails").LogError(
            "Building details commit outcome is uncertain ({ErrorType}); Building Control is stopping for recovery.",
            exception.InnerException?.GetType().Name ?? exception.GetType().Name);
        lifetime.StopApplication();
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Building details outcome uncertain",
            detail: "The details may have been saved. Building Control is stopping for recovery; check the building details before trying again.");
    }
    return result.Status switch
    {
        BuildingDetailsUpdateStatus.NotFound => Results.NotFound(),
        BuildingDetailsUpdateStatus.Forbidden => Results.Forbid(),
        BuildingDetailsUpdateStatus.Conflict => Results.Problem(statusCode: StatusCodes.Status409Conflict,
            type: "urn:devices:problem:building-details-conflict",
            title: "Building details conflict",
            detail: "The building details have changed. Reload them before trying again."),
        BuildingDetailsUpdateStatus.Updated => Results.Ok(new BuildingCreatedResponse(
            result.Building!.Id, result.Building.Name, result.Building.Latitude, result.Building.Longitude,
            result.Building.DetailsRevision.ToString(System.Globalization.CultureInfo.InvariantCulture))),
        _ => throw new InvalidOperationException("The building details update returned an invalid status.")
    };
}).RequireBuildingAccess(BuildingRole.Editor)
    .WithName("UpdateBuildingDetails")
    .WithSummary("Update a building's name and optional coordinates.");

app.MapPost("/api/buildings/{buildingId:guid}/details/reconcile", (Guid buildingId,
    ReconcileBuildingDetailsRequest request, HttpContext context, BuildingCatalogStore catalog,
    BuildingRuntimeRegistry runtimes, IHostApplicationLifetime lifetime, ILoggerFactory loggerFactory) =>
{
    context.Response.Headers.CacheControl = "no-store";
    if (!BuildingDetailsValidation.TryParseRevision(request.DetailsRevision, out var expectedRevision))
        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
            title: "Invalid building details revision",
            detail: "Provide a positive decimal-string detailsRevision from the building list or details.");
    var userId = BuildingAuthorizationContext.GetUserAccountId(context);
    if (userId is null) return Results.Forbid();
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    BuildingDetailsUpdateResult result;
    try
    {
        result = runtime.ReconcileDetails(catalog, userId.Value, expectedRevision,
            ControlAuditEvent.From(context, "building.details.reconciled", "building", buildingId.ToString("D")));
    }
    catch (BuildingDetailsCommitUncertainException exception)
    {
        loggerFactory.CreateLogger("BuildingDetails").LogError(
            "Building details reconciliation commit outcome is uncertain ({ErrorType}); Building Control is stopping for recovery.",
            exception.InnerException?.GetType().Name ?? exception.GetType().Name);
        lifetime.StopApplication();
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Building details reconciliation outcome uncertain",
            detail: "The revision fence may have been committed. Building Control is stopping for recovery; reconcile again after recovery.");
    }
    return result.Status switch
    {
        BuildingDetailsUpdateStatus.NotFound => Results.NotFound(),
        BuildingDetailsUpdateStatus.Forbidden => Results.Forbid(),
        BuildingDetailsUpdateStatus.Conflict => Results.Problem(statusCode: StatusCodes.Status409Conflict,
            type: "urn:devices:problem:building-details-conflict",
            title: "Building details conflict",
            detail: "The supplied revision is newer than the current building details and was not fenced."),
        BuildingDetailsUpdateStatus.Updated => Results.Ok(new BuildingCreatedResponse(
            result.Building!.Id, result.Building.Name, result.Building.Latitude, result.Building.Longitude,
            result.Building.DetailsRevision.ToString(System.Globalization.CultureInfo.InvariantCulture))),
        _ => throw new InvalidOperationException("The building details reconciliation returned an invalid status.")
    };
}).RequireBuildingAccess(BuildingRole.Editor)
    .WithName("ReconcileBuildingDetails")
    .WithSummary("Fence a pending details update and return the current building details.");

app.MapGet("/api/buildings/{buildingId:guid}/access", (HttpContext context) =>
{
    context.Response.Headers.CacheControl = "no-store";
    var role = BuildingAuthorizationContext.GetRole(context);
    return role is { } memberRole
        ? Results.Ok(new BuildingAccessResponse(memberRole.ToString().ToLowerInvariant()))
        : Results.NotFound();
}).RequireBuildingAccess(BuildingRole.Viewer);

app.MapPost("/api/buildings", async (CreateBuildingRequest request, HttpContext context,
    IAccountsIdentityLookup identityLookup, BuildingCatalogStore catalog, BuildingRuntimeRegistry runtimes,
    BuildingControlOwnerLease leases, MqttTelemetryPublisher mqtt, ILoggerFactory loggerFactory,
    CancellationToken cancellationToken) =>
{
    var name = request.Name?.Trim();
    if (!BuildingDetailsValidation.IsValid(name, request.Latitude, request.Longitude))
        return Results.Problem(statusCode: StatusCodes.Status400BadRequest,
            title: "Invalid building details",
            detail: "Provide a nonblank name without NUL characters and either no coordinates or a valid WGS84 coordinate pair.");

    if (!PermissionAuthorization.TryGetUserAccountId(context.User, out var claimedUserId))
        return Results.Problem(statusCode: StatusCodes.Status403Forbidden,
            title: "Building creation denied",
            detail: "A valid signed-in account is required to create a building.");

    Guid? creatorId;
    try
    {
        creatorId = await identityLookup.FindActiveUserIdAsync(context, cancellationToken);
    }
    catch (Exception exception) when (AccountsIdentityLookup.IsDependencyFailure(exception, cancellationToken))
    {
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Account identity unavailable",
            detail: "The building creator could not be verified; no building was created.");
    }
    if (creatorId is null)
        return Results.Problem(statusCode: StatusCodes.Status403Forbidden,
            title: "Building creation denied",
            detail: "An active signed-in account is required to create a building.");
    if (creatorId.Value != claimedUserId)
        return Results.Problem(statusCode: StatusCodes.Status403Forbidden,
            title: "Building creation denied",
            detail: "The trusted account identity could not be verified.");

    var audit = ControlAuditEvent.From(context, "building.created", "building", null) with
    {
        ActorUserId = creatorId
    };
    BuildingCreationResult result;
    try
    {
        result = BuildingRuntimeRegistration.Create(
            () => catalog.Create(name!, request.Latitude, request.Longitude, creatorId.Value, audit),
            context.RequestServices.GetRequiredService<IHostApplicationLifetime>().StopApplication);
    }
    catch (BuildingCreationCommitUncertainException exception)
    {
        loggerFactory.CreateLogger("BuildingCreation").LogError(
            "Building creation failed with an uncertain commit outcome ({ErrorType}); Building Control is stopping for recovery.",
            exception.InnerException?.GetType().Name ?? exception.GetType().Name);
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Building creation outcome uncertain",
            detail: "The building may have been saved. Building Control is stopping for recovery; check the building list before trying again.");
    }
    catch (Exception exception)
    {
        loggerFactory.CreateLogger("BuildingCreation").LogError(
            "Building creation failed before commit ({ErrorType}); no building was created.",
            exception.GetType().Name);
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Building creation unavailable",
            detail: "The building could not be created. Try again later.");
    }
    if (result.Status == BuildingCreationStatus.LimitReached)
        return Results.Problem(statusCode: StatusCodes.Status409Conflict,
            type: "urn:devices:problem:building-limit-reached",
            title: "Building limit reached",
            detail: "The configured deployment building limit has been reached.");

    var created = result.Creation!;
    try
    {
        await BuildingRuntimeRegistration.CompleteAsync(
            token => leases.AcquireBuildingAsync(created.Building.Id, created.Building.LeaseKey, token),
            () => runtimes.Register(created.Building, mqtt, loggerFactory),
            context.RequestServices.GetRequiredService<IHostApplicationLifetime>().StopApplication);
    }
    catch (Exception exception)
    {
        loggerFactory.CreateLogger("BuildingCreation").LogError(exception,
            "Failed to start the runtime for building {BuildingId} after creation; Building Control is stopping for recovery.",
            created.Building.Id);
        return Results.Problem(statusCode: StatusCodes.Status503ServiceUnavailable,
            title: "Building runtime unavailable",
            detail: "The building was saved, but its runtime could not be started. Building Control is stopping for recovery.");
    }

    var response = new BuildingCreatedResponse(
        created.Building.Id, created.Building.Name, created.Building.Latitude, created.Building.Longitude,
        created.Building.DetailsRevision.ToString(System.Globalization.CultureInfo.InvariantCulture));
    return Results.Created($"/api/buildings/{created.Building.Id:D}", response);
})
    .RequireAuthorization(policy => policy.RequireAssertion(context =>
        !PermissionAuthorization.IsMachineToken(context.User) &&
        PermissionAuthorization.HasPermission(context.User, "buildings:create")));

app.MapGet("/api/buildings/{buildingId:guid}/controller-snapshot",
        (Guid buildingId, BuildingRuntimeRegistry runtimes) =>
            runtimes.TryGet(buildingId, out var runtime)
                ? Results.Ok(runtime.Simulator.GetControllerSnapshot())
                : Results.NotFound())
    .RequireAuthorization(policy => policy.RequireAssertion(context =>
        PermissionAuthorization.IsMachineToken(context.User) &&
        PermissionAuthorization.HasPermission(context.User, "simulator:read")));
app.MapGet("/api/buildings/{buildingId:guid}/controllers", (Guid buildingId, BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? Results.Ok(runtime.Simulator.GetControllers())
            : Results.NotFound()).RequireBuildingAccess(BuildingRole.Viewer);
app.MapGet("/api/buildings/{buildingId:guid}/building-view", (Guid buildingId, BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? Results.Ok(runtime.Simulator.GetBuildingView())
            : Results.NotFound()).RequireBuildingAccess(BuildingRole.Viewer);
app.MapGet("/api/buildings/{buildingId:guid}/building-design-status", (Guid buildingId,
    BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? Results.Ok(runtime.Editor!.ReadStatus())
            : Results.NotFound()).RequireBuildingAccess(BuildingRole.Viewer);
SimulatorCapabilities.Map(app, app.Services.GetRequiredService<BuildingRuntimeRegistry>());
app.MapGet("/api/buildings/{buildingId:guid}/building-editor", (Guid buildingId,
    BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? Results.Ok(runtime.Editor!.Read())
                : Results.NotFound()).RequireBuildingAccess(BuildingRole.Editor, allowEditorReadWithoutMfa: true);
app.MapGet("/api/buildings/{buildingId:guid}/building-editor/default-design", (Guid buildingId,
    BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out _)
            ? Results.Ok(BuildingDesignSeed.Create())
                : Results.NotFound()).RequireBuildingAccess(BuildingRole.Editor, allowEditorReadWithoutMfa: true);
app.MapPost("/api/buildings/{buildingId:guid}/building-editor/save", (Guid buildingId,
    BuildingEditorWriteRequest request, HttpContext context, BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? runtime.Editor!.Save(request,
                ControlAuditEvent.From(context, "editor.saved", "building", buildingId.ToString("D")))
                : Results.NotFound()).RequireBuildingAccess(BuildingRole.Editor);
app.MapPost("/api/buildings/{buildingId:guid}/building-editor/reconcile", (Guid buildingId,
    BuildingEditorReconcileRequest request, HttpContext context, BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? runtime.Editor!.Reconcile(request,
                ControlAuditEvent.From(context, "editor.save_reconciled", "building", buildingId.ToString("D")))
                : Results.NotFound()).RequireBuildingAccess(BuildingRole.Editor)
    .WithSummary("Fence an uncertain editor save and return the current design");
app.MapPost("/api/buildings/{buildingId:guid}/building-editor/retry", (Guid buildingId,
    HttpContext context, BuildingRuntimeRegistry runtimes) =>
        runtimes.TryGet(buildingId, out var runtime)
            ? runtime.Editor!.Retry(ControlAuditEvent.From(context, "editor.activation_retry",
                "building", buildingId.ToString("D")))
                : Results.NotFound()).RequireBuildingAccess(BuildingRole.Editor);
app.MapPost("/api/buildings/{buildingId:guid}/building-editor/retry-cleanup", (Guid buildingId,
    HttpContext context, BuildingRuntimeRegistry runtimes, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    var result = runtime.Editor!.RetryCleanup();
    audit.Enqueue(ControlAuditEvent.From(context, "editor.cleanup_retry", "building", buildingId.ToString("D")));
    return result;
}).RequireBuildingAccess(BuildingRole.Editor);
app.MapGet("/api/buildings/{buildingId:guid}/controllers/{controllerId}",
        (Guid buildingId, string controllerId, BuildingRuntimeRegistry runtimes) =>
            !runtimes.TryGet(buildingId, out var runtime) ? Results.NotFound() :
            runtime.Simulator.GetController(controllerId) is { } controller
                ? Results.Ok(controller) : Results.NotFound()).RequireBuildingAccess(BuildingRole.Viewer);
app.MapGet("/api/buildings/{buildingId:guid}/status", (Guid buildingId,
    BuildingRuntimeRegistry runtimes, MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out _)) return Results.NotFound();
    return Results.Ok(new
    {
        mqttConnected = mqtt.Status.MqttConnected,
        httpAvailable = mqtt.Status.HttpAvailable,
        lastMqttConnectedAt = mqtt.Status.LastMqttConnectedAt,
        message = mqtt.Status.Message,
        auditEventsDropped = audit.DroppedCount,
        auditQueueCapacity = audit.Capacity
    });
}).RequireBuildingAccess(BuildingRole.Viewer);

app.MapPost("/api/buildings/{buildingId:guid}/rooms/{roomId}/sensor/trigger", (Guid buildingId, string roomId,
    HttpContext context, BuildingRuntimeRegistry runtimes, MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    var result = runtime.Simulator.TriggerSensor(roomId, out var controller);
    if (result == SensorTriggerResult.RoomNotFound) return Results.NotFound();
    if (result == SensorTriggerResult.SensorFaulted) return Results.Conflict("The room sensor has an active fault.");
    _ = mqtt.PublishAsync(buildingId, controller!);
    audit.Enqueue(ControlAuditEvent.ForBuildingEntity(context, "sensor.triggered", "room", buildingId, roomId));
    return Results.Ok(controller);
}).RequireBuildingAccess(BuildingRole.Operator);

app.MapPost("/api/buildings/{buildingId:guid}/rooms/{roomId}/sensor/reset", (Guid buildingId, string roomId,
    HttpContext context, BuildingRuntimeRegistry runtimes, MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    if (!runtime.Simulator.ResetSensor(roomId, out var controller)) return Results.NotFound();
    _ = mqtt.PublishAsync(buildingId, controller);
    audit.Enqueue(ControlAuditEvent.ForBuildingEntity(context, "sensor.reset", "room", buildingId, roomId));
    return Results.Ok(controller);
}).RequireBuildingAccess(BuildingRole.Operator);

app.MapPost("/api/buildings/{buildingId:guid}/devices/{deviceId}/faults", (Guid buildingId, string deviceId,
    FaultRequest request, HttpContext context, BuildingRuntimeRegistry runtimes,
    MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    var result = runtime.Simulator.AddFault(deviceId, request, out var controller);
    if (result == FaultMutationResult.ControllerNotFound) return Results.NotFound();
    if (result == FaultMutationResult.InvalidTarget) return Results.BadRequest("The fault scope or target is invalid for this controller.");
    if (result == FaultMutationResult.Duplicate) return Results.Conflict("A fault already exists for this target.");
    _ = mqtt.PublishAsync(buildingId, controller!);
    audit.Enqueue(ControlAuditEvent.ForBuildingEntity(context, "fault.created", "device", buildingId, deviceId));
    return Results.Ok(controller);
}).RequireBuildingAccess(BuildingRole.Operator);

app.MapDelete("/api/buildings/{buildingId:guid}/devices/{deviceId}/faults/{faultId}", (Guid buildingId,
    string deviceId, string faultId, HttpContext context, BuildingRuntimeRegistry runtimes,
    MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    if (!runtime.Simulator.ClearFault(deviceId, faultId, out var controller)) return Results.NotFound();
    _ = mqtt.PublishAsync(buildingId, controller);
    audit.Enqueue(ControlAuditEvent.ForBuildingEntity(context, "fault.cleared", "device", buildingId, deviceId));
    return Results.Ok(controller);
}).RequireBuildingAccess(BuildingRole.Operator);

app.MapPost("/api/buildings/{buildingId:guid}/scenarios/reset", (Guid buildingId, HttpContext context,
    BuildingRuntimeRegistry runtimes, MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    var controllers = runtime.Simulator.ResetBuilding();
    foreach (var controller in controllers)
        _ = mqtt.PublishAsync(buildingId, controller);
    audit.Enqueue(ControlAuditEvent.From(context, "scenario.reset", "building", buildingId.ToString("D")));
    return Results.Ok(controllers);
}).RequireBuildingAccess(BuildingRole.Operator);
app.MapPost("/api/buildings/{buildingId:guid}/scenarios/occupancy", (Guid buildingId, HttpContext context,
    BuildingRuntimeRegistry runtimes, MqttTelemetryPublisher mqtt, ControlAuditEventQueue audit) =>
{
    if (!runtimes.TryGet(buildingId, out var runtime)) return Results.NotFound();
    var controllers = runtime.Simulator.SetRandomOccupancy();
    foreach (var controller in controllers)
        _ = mqtt.PublishAsync(buildingId, controller);
    audit.Enqueue(ControlAuditEvent.From(context, "scenario.occupancy", "building", buildingId.ToString("D")));
    return Results.Ok(controllers);
}).RequireBuildingAccess(BuildingRole.Operator);

app.Run();
