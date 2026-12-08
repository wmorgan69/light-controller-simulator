using System.Text.Encodings.Web;
using Devices.Gateway.Persistence;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Options;
using Microsoft.AspNetCore.WebUtilities;
using Yarp.ReverseProxy.Transforms;

var builder = WebApplication.CreateBuilder(args);
var ingressSecret = builder.Configuration["DevelopmentProxy:IngressSecret"];
if (!DevelopmentProxyRequestTransform.IsValidSecret(ingressSecret))
    throw new InvalidOperationException("DevelopmentProxy:IngressSecret must be a 64-character lowercase hexadecimal value.");

var authority = Required(builder.Configuration, "Security:Authority");
var audience = Required(builder.Configuration, "Security:Audience");
var clientId = Required(builder.Configuration, "Auth0:ClientId");
var clientSecret = Required(builder.Configuration, "Auth0:ClientSecret");
var requireHttpsMetadata = builder.Configuration.GetValue("Security:RequireHttpsMetadata", true);
var allowHttpDevelopmentCookies =
    builder.Environment.IsDevelopment() || builder.Environment.IsEnvironment("Testing");
if (!requireHttpsMetadata && !builder.Environment.IsEnvironment("Testing"))
    throw new InvalidOperationException("HTTPS metadata may be disabled only for the test OIDC issuer.");
var keysPath = Required(builder.Configuration, "DataProtection:KeysPath");
Directory.CreateDirectory(keysPath);
var keyDirectory = new DirectoryInfo(keysPath);
if (!keyDirectory.Exists)
    throw new DirectoryNotFoundException("The configured Data Protection key directory is unavailable.");

builder.Services
    .AddDataProtection()
    .SetApplicationName("Devices.Gateway")
    .PersistKeysToFileSystem(keyDirectory);
builder.Services.AddMemoryCache();
var browserFlowAdmissionMode = builder.Configuration["BrowserFlowAdmission:Mode"] ?? "Peer";
if (browserFlowAdmissionMode is not ("Peer" or "Ingress"))
    throw new InvalidOperationException("BrowserFlowAdmission:Mode must be Peer or Ingress.");
builder.Services.AddRateLimiter(options => BrowserFlowAdmission.Configure(options, browserFlowAdmissionMode));
builder.Services.AddHttpClient(nameof(Auth0OidcEvents));
builder.Services.AddHttpClient(nameof(TokenRefreshService));
builder.Services.AddHttpClient(nameof(SessionStatusVerifier));
builder.Services.AddSingleton<PostgresTicketStore>();
builder.Services.AddSingleton<IBrowserSignInStore>(services => services.GetRequiredService<PostgresTicketStore>());
builder.Services.AddSingleton<ITicketStore>(services => services.GetRequiredService<PostgresTicketStore>());
builder.Services.AddSingleton<TokenRefreshService>();
builder.Services.AddSingleton<ITokenRefreshService>(services =>
    services.GetRequiredService<TokenRefreshService>());
builder.Services.AddSingleton<SessionStatusVerifier>();
builder.Services.AddSingleton<SessionTicketCleanupWorker>();
builder.Services.AddHostedService(services => services.GetRequiredService<SessionTicketCleanupWorker>());
builder.Services.AddTransient<Auth0OidcEvents>();
builder.Services.AddScoped<BffCookieEvents>();
builder.Services
    .AddOptions<CookieAuthenticationOptions>(CookieAuthenticationDefaults.AuthenticationScheme)
    .Configure<ITicketStore>((options, store) => options.SessionStore = store);
builder.Services
    .AddAuthentication(options =>
    {
        options.DefaultAuthenticateScheme = CookieAuthenticationDefaults.AuthenticationScheme;
        options.DefaultSignInScheme = CookieAuthenticationDefaults.AuthenticationScheme;
        options.DefaultChallengeScheme = CookieAuthenticationDefaults.AuthenticationScheme;
    })
    .AddCookie(CookieAuthenticationDefaults.AuthenticationScheme, options =>
    {
        BffCookieConfiguration.ConfigureSessionCookie(
            options, allowHttpDevelopmentCookies);
        options.ExpireTimeSpan = TimeSpan.FromHours(8);
        options.SlidingExpiration = true;
        options.EventsType = typeof(BffCookieEvents);
    })
    .AddOpenIdConnect(OpenIdConnectDefaults.AuthenticationScheme, options =>
    {
        options.Authority = authority;
        options.RequireHttpsMetadata = requireHttpsMetadata;
        options.ClientId = clientId;
        options.ClientSecret = clientSecret;
        options.CallbackPath = "/auth/callback";
        options.SignedOutCallbackPath = "/auth/oidc-signout-callback";
        options.ResponseType = "code";
        options.UsePkce = true;
        options.SaveTokens = true;
        options.MapInboundClaims = false;
        options.Scope.Clear();
        options.Scope.Add("openid");
        options.Scope.Add("profile");
        options.Scope.Add("email");
        options.Scope.Add("offline_access");
        BffCookieConfiguration.ConfigureOpenIdConnectCookies(options, allowHttpDevelopmentCookies);
        options.TokenValidationParameters.NameClaimType = "name";
        options.EventsType = typeof(Auth0OidcEvents);
    });
builder.Services.AddAuthorization(options =>
{
    options.DefaultPolicy = new AuthorizationPolicyBuilder(CookieAuthenticationDefaults.AuthenticationScheme)
        .RequireAuthenticatedUser()
        .Build();
    options.AddPolicy("sessions:revoke", policy =>
        policy.AddAuthenticationSchemes(JwtBearerDefaults.AuthenticationScheme)
            .RequireAuthenticatedUser()
            .RequireAssertion(context =>
                Devices.Security.PermissionAuthorization.HasPermission(context.User, "sessions:revoke")));
});
builder.Services
    .AddAuthentication()
    .AddJwtBearer(JwtBearerDefaults.AuthenticationScheme, options =>
    {
        options.Authority = authority;
        options.Audience = audience;
        options.MapInboundClaims = false;
        options.RequireHttpsMetadata = requireHttpsMetadata;
    });

builder.Services
    .AddReverseProxy()
    .LoadFromConfig(builder.Configuration.GetSection("ReverseProxy"))
    .AddTransforms(context =>
    {
        context.UseDefaultForwarders = false;
        context.AddOriginalHost(true);
        context.AddRequestTransform(async transformContext =>
        {
            var host = transformContext.HttpContext.Request.Host.Value;
            if (string.IsNullOrEmpty(host))
                throw new InvalidOperationException("The gateway requires a public Host header.");

            DevelopmentProxyRequestTransform.Apply(transformContext.ProxyRequest, host);
            var token = await transformContext.HttpContext.GetTokenAsync(
                CookieAuthenticationDefaults.AuthenticationScheme, "access_token");
            if (string.IsNullOrWhiteSpace(token))
                throw new InvalidOperationException("Authenticated API proxy requests require a server-side access token.");
            transformContext.ProxyRequest.Headers.Authorization =
                new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        });
    });

var app = builder.Build();
_ = app.Services.GetRequiredService<PostgresTicketStore>();
var buildingControlSite = CreateSiteProvider(builder, "BuildingControl");
var instrumentationSite = CreateSiteProvider(builder, "Instrumentation");

app.Use(async (context, next) =>
{
    var isMachineEndpoint = context.Request.Path.StartsWithSegments("/internal/sessions");
    if (!isMachineEndpoint &&
        !DevelopmentProxyRequestTransform.HasValidIngressCredential(context.Request, ingressSecret!))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }

    if (DevelopmentProxyRequestTransform.HasForwardingHeaders(context.Request))
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }

    await next(context);
});

app.UseDefaultFiles();
app.UseStaticFiles();
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = buildingControlSite,
    RequestPath = "/building-control"
});
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = instrumentationSite,
    RequestPath = "/instrumentation"
});

app.UseRouting();
app.UseRateLimiter();
app.UseAuthentication();
app.Use(async (context, next) =>
{
    var methodIsUnsafe = HttpMethods.IsPost(context.Request.Method) ||
        HttpMethods.IsPut(context.Request.Method) || HttpMethods.IsPatch(context.Request.Method) ||
        HttpMethods.IsDelete(context.Request.Method);
    var isApiOrLogout = SpaSessionBinding.IsProtectedRequestPath(context.Request.Path);
    if (methodIsUnsafe && isApiOrLogout &&
        !CsrfProtection.HasValidHeader(context.Request.Headers))
    {
        await Results.Problem(
            statusCode: StatusCodes.Status403Forbidden,
            title: "CSRF validation failed",
            detail: "The required same-origin request header is missing.")
            .ExecuteAsync(context);
        return;
    }

    if (isApiOrLogout && context.User.Identity?.IsAuthenticated == true)
    {
        var bindingError = SpaSessionBinding.ValidateProtectedRequest(context);
        if (bindingError is not null)
        {
            await bindingError.ExecuteAsync(context);
            return;
        }
    }

    if (context.Request.Path.StartsWithSegments("/api") &&
        context.User.Identity?.IsAuthenticated == true)
    {
        var result = await context.RequestServices.GetRequiredService<SessionStatusVerifier>()
            .CheckAsync(context.User, await context.GetTokenAsync("access_token"), context.RequestAborted);
        if (result != SessionCheckResult.Active)
        {
            if (result == SessionCheckResult.Unavailable)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                await Results.Problem(
                    statusCode: StatusCodes.Status503ServiceUnavailable,
                    title: "Account status unavailable",
                    detail: "The account status could not be verified; the request was not forwarded.")
                    .ExecuteAsync(context);
                return;
            }
            await context.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            await Results.Problem(
                statusCode: StatusCodes.Status401Unauthorized,
                title: "Account access denied",
                detail: "The account is no longer active.")
                .ExecuteAsync(context);
            return;
        }
    }
    await next(context);
});
app.UseAuthorization();

app.MapShellSite();
app.MapSpaDocuments();
SpaSessionBindingEndpoints.Map(app);
HostedMfaPopup.Map(app);
app.MapGet("/auth/complete", BrowserSignIn.CompleteAsync).AllowAnonymous()
    .WithName("CompleteBrowserSignIn")
    .WithSummary("Complete a correlated sign-in after restoring same-origin browser cookies.");

app.MapGet("/auth/login", async (
        HttpContext context,
        string? returnUrl,
        string? stepUp,
        string? popup) =>
    {
        if (!OpenRedirectProtection.TryGetLocalReturnUrl(returnUrl, out var safeReturnUrl))
            return Results.BadRequest();
        var properties = new AuthenticationProperties { RedirectUri = safeReturnUrl };
        if (!BrowserSignIn.TryMarkPopup(properties, popup))
            return Results.BadRequest();
        if (stepUp is not null)
        {
            if (!string.Equals(stepUp, "mfa", StringComparison.Ordinal))
                return Results.BadRequest();
            properties.Parameters["acr_values"] =
                "http://schemas.openid.net/pape/policies/2007/06/multi-factor";
        }
        if (BrowserSignIn.ReadBrowser(context) is null)
        {
            if (context.Request.Query.ContainsKey("flowCookie"))
                return Results.Redirect(SignInFailureRedirect.Build(false, safeReturnUrl));
            BrowserSignIn.EnsureBrowser(context);
            return Results.Redirect(QueryHelpers.AddQueryString(
                context.Request.Path + context.Request.QueryString, "flowCookie", "1"));
        }
        await context.ChallengeAsync(OpenIdConnectDefaults.AuthenticationScheme, properties);
        return Results.Empty;
    })
    .AllowAnonymous()
    .RequireRateLimiting(BrowserFlowAdmission.Policy)
    .WithName("BeginSignIn")
    .Produces(StatusCodes.Status429TooManyRequests)
    .WithSummary("Start Auth0 authorization-code sign-in with PKCE.")
    .WithDescription("Only local return paths are accepted; stepUp=mfa requests an MFA-authenticated session and popup=1 closes the sign-in window after successful completion.");

app.MapGet("/auth/session", BrowserSignIn.GetSessionStatus)
    .AllowAnonymous()
    .WithName("SessionStatus")
    .WithSummary("Report whether the browser has an authenticated session.");

app.MapPost("/auth/logout", async (
        HttpContext context,
        string? returnUrl,
        IOptionsMonitor<OpenIdConnectOptions> oidcOptions,
        ILogger<BffSignOutEndpoint> logger) =>
    {
        var options = oidcOptions.Get(OpenIdConnectDefaults.AuthenticationScheme);
        return await BffSignOutEndpoint.HandleAsync(context, returnUrl, options, logger);
    })
    .RequireAuthorization()
    .WithName("SignOut")
    .WithSummary("End the local session and return the provider logout URL.")
    .Produces(StatusCodes.Status200OK)
    .Produces(StatusCodes.Status503ServiceUnavailable)
    .Produces(StatusCodes.Status400BadRequest);

app.MapGet("/auth/signed-out", (string? state) =>
    {
        return OpenRedirectProtection.TryGetLocalReturnUrl(state, out var safeReturnUrl)
            ? Results.Redirect(safeReturnUrl)
            : Results.Redirect("/");
    })
    .AllowAnonymous()
    .WithName("SignedOut")
    .WithSummary("Return from Auth0 sign-out.");

app.MapGet("/auth/sign-in-failed", (string? reason, string? returnUrl) =>
    {
        var denied = string.Equals(reason, "denied", StringComparison.Ordinal);
        var title = denied ? "Sign-in not permitted" : "Sign-in is temporarily unavailable";
        var message = denied
            ? "This account is not currently allowed to access the applications."
            : "A temporary problem prevented sign-in. Please try again.";
        var safeReturnUrl = OpenRedirectProtection.TryGetLocalReturnUrl(returnUrl, out var safe)
            ? safe
            : "/";
        var retryUrl = QueryHelpers.AddQueryString("/auth/login", "returnUrl", safeReturnUrl);
        var html = $"""
            <!doctype html>
            <html lang="en">
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1">
              <title>{HtmlEncoder.Default.Encode(title)}</title>
            </head>
            <body>
              <main>
                <h1>{HtmlEncoder.Default.Encode(title)}</h1>
                <p role="status" aria-live="polite">{HtmlEncoder.Default.Encode(message)}</p>
                <p><a href="{HtmlEncoder.Default.Encode(retryUrl)}">Try signing in again</a></p>
                <p><a href="/">Return to applications</a></p>
              </main>
            </body>
            </html>
            """;
        return Results.Content(html, "text/html; charset=utf-8");
    })
    .AllowAnonymous()
    .WithName("SignInFailure")
    .WithSummary("Show a safe, accessible sign-in recovery page.");

app.MapDelete("/internal/sessions/users/{userId:guid}", async (
        Guid userId,
        PostgresTicketStore tickets,
        CancellationToken cancellationToken) =>
    {
        _ = await tickets.RevokeUserSessionsAsync(userId, cancellationToken);
        return Results.NoContent();
    })
    .RequireAuthorization("sessions:revoke")
    .WithName("RevokeUserSessions")
    .WithSummary("Revoke all server-side sessions for a disabled account.")
    .Produces(StatusCodes.Status204NoContent);

app.MapReverseProxy().RequireAuthorization();

app.Run();

static string Required(IConfiguration configuration, string key) =>
    !string.IsNullOrWhiteSpace(configuration[key])
        ? configuration[key]!
        : throw new InvalidOperationException($"{key} must be configured.");

static IFileProvider CreateSiteProvider(WebApplicationBuilder builder, string site)
{
    var configuredPath = builder.Configuration[$"Sites:{site}"]
        ?? throw new InvalidOperationException($"Sites:{site} must be configured.");
    var path = Path.IsPathRooted(configuredPath)
        ? configuredPath
        : Path.GetFullPath(configuredPath, builder.Environment.ContentRootPath);
    if (!Directory.Exists(path))
        throw new DirectoryNotFoundException($"The configured {site} site directory does not exist.");
    return new PhysicalFileProvider(path);
}
