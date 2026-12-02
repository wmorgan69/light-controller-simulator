using System.Security.Claims;
using System.Text;
using Devices.Gateway.Persistence;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

public sealed class HostedMfaPopupTests
{
    private const string RequestId = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    private static readonly string AccountId = Guid.NewGuid().ToString();

    [Theory]
    [InlineData("")]
    [InlineData("ingress")]
    [InlineData("disabled")]
    public void InvalidAdmissionModeFailsClosed(string mode)
    {
        Assert.Throws<InvalidOperationException>(() =>
            BrowserFlowAdmission.Configure(new RateLimiterOptions(), mode));
    }

    [Theory]
    [InlineData(false, null, null, 401)]
    [InlineData(true, null, null, 403)]
    [InlineData(true, "1", null, 400)]
    [InlineData(true, "1", "invalid", 400)]
    public async Task StartRejectsUnauthenticatedCsrfAndMissingOrInvalidBinding(
        bool authenticated, string? csrf, string? binding, int expectedStatus)
    {
        var context = new DefaultHttpContext();
        if (authenticated) context.User = Principal("previous");
        if (csrf is not null) context.Request.Headers["X-CSRF"] = csrf;
        if (binding is not null) context.Request.Headers[SpaSessionBinding.HeaderName] = binding;

        var result = await HostedMfaPopup.BeginAsync(context, new HostedMfaPopupRequest(RequestId));

        Assert.Equal(expectedStatus, Assert.IsAssignableFrom<IStatusCodeHttpResult>(result).StatusCode);
        var poll = await HostedMfaPopup.PollAsync(context, new HostedMfaPopupRequest(RequestId));
        Assert.Equal(expectedStatus, Assert.IsAssignableFrom<IStatusCodeHttpResult>(poll).StatusCode);
        Assert.False(context.Response.Headers.ContainsKey("Location"));
    }

    [Fact]
    public async Task StartRejectsChangedSessionAndMalformedRequestIdBeforeChallenging()
    {
        var context = ValidStartContext();
        var other = Principal("other");
        context.Request.Headers[SpaSessionBinding.HeaderName] = other.FindFirst(SpaSessionBinding.ClaimType)!.Value;
        var mismatch = await HostedMfaPopup.BeginAsync(context, new HostedMfaPopupRequest(RequestId));
        Assert.Equal(409, Assert.IsAssignableFrom<IStatusCodeHttpResult>(mismatch).StatusCode);
        context.Request.Headers[SpaSessionBinding.HeaderName] = context.User.FindFirst(SpaSessionBinding.ClaimType)!.Value;
        var malformed = await HostedMfaPopup.BeginAsync(context, new HostedMfaPopupRequest("</script>"));
        Assert.IsType<BadRequest>(malformed);
        Assert.IsType<BadRequest>(await HostedMfaPopup.PollAsync(context, new HostedMfaPopupRequest("</script>")));
    }

    [Fact]
    public void PersistentBrowserCookieIsHttpOnlyLaxAndSecureInProduction()
    {
        using var services = new ServiceCollection().AddLogging().AddAuthentication()
            .AddCookie(options => BffCookieConfiguration.ConfigureSessionCookie(options, false))
            .Services.BuildServiceProvider();
        var context = new DefaultHttpContext { RequestServices = services };
        var id = BrowserSignIn.EnsureBrowser(context);
        var cookie = context.Response.Headers.SetCookie.Single()!;
        Assert.StartsWith("__Host-devices_flow=", cookie);
        Assert.Contains("secure", cookie);
        Assert.Contains("httponly", cookie);
        Assert.Contains("samesite=lax", cookie);
        Assert.Contains("max-age=2592000", cookie);
        context.Request.Headers.Cookie = cookie.Split(';', 2)[0];
        Assert.Equal(id, BrowserSignIn.ReadBrowser(context));
        Assert.Equal(id, BrowserSignIn.EnsureBrowser(context));
        Assert.Single(context.Response.Headers.SetCookie.ToArray());
    }

    [Fact]
    public async Task StartReturns429WithoutAnAuthorizationUrlWhenAdmissionIsFull()
    {
        using var services = Services(atCapacity: true);
        using var scope = services.CreateScope();
        var context = ValidStartContext();
        context.RequestServices = scope.ServiceProvider;

        var result = await HostedMfaPopup.BeginAsync(context, new HostedMfaPopupRequest(RequestId));

        Assert.Equal(429, Assert.IsAssignableFrom<IStatusCodeHttpResult>(result).StatusCode);
        Assert.Equal(429, context.Response.StatusCode);
        Assert.False(context.Response.Headers.ContainsKey("Location"));
    }

    [Fact]
    public async Task StartReturnsProviderAuthorizationUrlWithProtectedAccountBoundStateAndMfaAcr()
    {
        using var services = Services();
        using var scope = services.CreateScope();
        var context = ValidStartContext();
        context.RequestServices = scope.ServiceProvider;
        BrowserSignIn.EnsureBrowser(context);

        var response = Assert.IsType<Ok<HostedMfaPopupResponse>>(
            await HostedMfaPopup.BeginAsync(context, new HostedMfaPopupRequest(RequestId)));

        Assert.Equal(200, context.Response.StatusCode);
        Assert.False(context.Response.Headers.ContainsKey("Location"));
        Assert.True(context.Response.Headers.SetCookie.Count > 0);
        var query = QueryHelpers.ParseQuery(new Uri(response.Value!.AuthorizationUrl).Query);
        Assert.Equal(HostedMfaPopup.MfaAcr, query["acr_values"]);
        Assert.Equal("https://api.example", query["audience"]);
        Assert.Equal("S256", query["code_challenge_method"]);
        Assert.DoesNotContain("previous", response.Value.AuthorizationUrl);
        Assert.DoesNotContain(AccountId, response.Value.AuthorizationUrl);
        Assert.DoesNotContain("access_token", response.Value.AuthorizationUrl);
    }

    [Theory]
    [InlineData("matching", true)]
    [InlineData("cookie-omitted", true)]
    [InlineData("different-account", false)]
    [InlineData("different-subject", false)]
    [InlineData("newer-cookie", false)]
    [InlineData("missing-binding", false)]
    [InlineData("missing-account", false)]
    public async Task ReplacementRequiresProtectedPredecessorAccountAndUnchangedBrowserSession(
        string scenario, bool expected)
    {
        using var services = Services();
        using var scope = services.CreateScope();
        var context = ValidStartContext();
        context.RequestServices = scope.ServiceProvider;
        BrowserSignIn.EnsureBrowser(context);
        var events = services.GetRequiredService<Auth0OidcEvents>();
        var scheme = new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler));
        var properties = new AuthenticationProperties();
        await events.RedirectToIdentityProvider(new RedirectContext(context, scheme, new(), properties)
        {
            ProtocolMessage = new OpenIdConnectMessage()
        });
        var protector = new PropertiesDataFormat(
            services.GetRequiredService<IDataProtectionProvider>().CreateProtector("test.oidc.state"));
        properties = protector.Unprotect(protector.Protect(properties))!;
        var incoming = Principal("incoming",
            scenario == "different-account" ? Guid.NewGuid().ToString() : AccountId,
            scenario == "different-subject" ? "auth0|other" : "auth0|user");
        var current = scenario == "cookie-omitted" ? null :
            Principal(scenario == "newer-cookie" ? "newer" : "previous");
        if (scenario == "missing-binding") properties.Items.Clear();
        if (scenario == "missing-account") properties.Items.Remove("devices.signin.previous.account");

        Assert.Equal(expected, Auth0OidcEvents.IsValidReplacement(properties, incoming, current));
    }

    [Fact]
    public async Task SignedOutCallbackCannotReplaceAnAvailableNewerBrowserSessionOrBecomeAPopup()
    {
        using var services = Services();
        var http = new DefaultHttpContext { RequestServices = services };
        BrowserSignIn.EnsureBrowser(http);
        var properties = new AuthenticationProperties();
        await services.GetRequiredService<Auth0OidcEvents>().RedirectToIdentityProvider(new RedirectContext(
            http, new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler)),
            new(), properties)
        {
            ProtocolMessage = new OpenIdConnectMessage()
        });
        Assert.True(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), null));
        Assert.False(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), Principal("newer")));
        properties.Items[HostedMfaPopup.RequestItem] = RequestId;
        Assert.False(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), null));
    }

    [Fact]
    public void RecoveryAllowsAnAnonymousCompletionOnlyForItsStoredPredecessor()
    {
        var properties = new AuthenticationProperties();
        properties.Items["devices.signin.bound"] = "1";
        properties.Items[Auth0OidcEvents.PreviousSessionItem] = "previous";
        properties.Items["devices.signin.previous.account"] = AccountId;
        properties.Items["devices.signin.previous.subject"] = "auth0|user";
        properties.Items[BrowserSignIn.RecoverySessionItem] = "1";

        Assert.True(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), new ClaimsPrincipal()));
        Assert.False(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), Principal("newer")));

        properties.Items.Remove(BrowserSignIn.RecoverySessionItem);
        Assert.False(Auth0OidcEvents.IsValidReplacement(properties, Principal("incoming"), new ClaimsPrincipal()));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CompletionHasNoOpenerMessagingOrCredentials(bool completed)
    {
        var context = new DefaultHttpContext();
        context.Response.Body = new MemoryStream();
        var properties = new AuthenticationProperties();
        properties.Items[HostedMfaPopup.RequestItem] = RequestId;
        properties.Items[HostedMfaPopup.OriginItem] = "https://gateway.example:8443";

        await HostedMfaPopup.CompleteAsync(context, properties, completed);

        var html = Encoding.UTF8.GetString(((MemoryStream)context.Response.Body).ToArray());
        Assert.DoesNotContain("opener", html);
        Assert.DoesNotContain("postMessage", html);
        Assert.DoesNotContain(RequestId, html);
        Assert.Contains("window.close()", html);
        Assert.DoesNotContain("access_token", html);
        Assert.DoesNotContain("refresh_token", html);
        Assert.Contains("frame-ancestors 'none'", context.Response.Headers.ContentSecurityPolicy.ToString());
        Assert.Equal("no-store", context.Response.Headers.CacheControl);
    }

    [Fact]
    public async Task ProviderDenialSignalsFailureWithoutLoggingOutOrRedirectingTheOpener()
    {
        using var services = Services();
        var context = ValidStartContext();
        context.Response.Body = new MemoryStream();
        var properties = new AuthenticationProperties { RedirectUri = "https://attacker.example" };
        properties.Items[HostedMfaPopup.RequestItem] = RequestId;
        properties.Items[HostedMfaPopup.OriginItem] = "https://gateway.example";
        var failure = new RemoteFailureContext(context,
            new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler)),
            new OpenIdConnectOptions(), new AuthenticationFailureException("denied"))
        {
            Properties = properties
        };

        await services.GetRequiredService<Auth0OidcEvents>().RemoteFailure(failure);

        Assert.True(failure.Result!.Handled);
        Assert.Equal(0, context.Response.Headers.SetCookie.Count);
        Assert.False(context.Response.Headers.ContainsKey("Location"));
        var html = Encoding.UTF8.GetString(((MemoryStream)context.Response.Body).ToArray());
        Assert.Contains("could not be completed", html);
        Assert.DoesNotContain("attacker.example", html);
    }

    private static DefaultHttpContext ValidStartContext()
    {
        var context = new DefaultHttpContext { User = Principal("previous") };
        context.Request.Scheme = "https";
        context.Request.Host = new HostString("gateway.example");
        context.Request.Headers["X-CSRF"] = "1";
        context.Request.Headers[SpaSessionBinding.HeaderName] = context.User.FindFirst(SpaSessionBinding.ClaimType)!.Value;
        return context;
    }

    private static ClaimsPrincipal Principal(string key, string? account = null, string subject = "auth0|user")
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", subject), new Claim("user_account_id", account ?? AccountId),
             new Claim(PostgresTicketStore.SessionKeyClaimType, key)], "test"));
        SpaSessionBinding.EnsureExpectedSession(principal);
        return principal;
    }

    private static ServiceProvider Services(bool atCapacity = false)
    {
        var configuration = new ConfigurationManager();
        configuration["Security:Audience"] = "https://api.example";
        var services = new ServiceCollection().AddLogging().AddHttpClient()
            .AddSingleton<IConfiguration>(configuration)
            .AddSingleton<IBrowserSignInStore>(new TestBrowserSignInStore(atCapacity))
            .AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider())
            .AddTransient<Auth0OidcEvents>();
        services.AddAuthentication().AddCookie()
            .AddOpenIdConnect(options =>
            {
                options.ClientId = "test-client";
                options.CallbackPath = "/auth/callback";
                options.ResponseType = "code";
                options.Configuration = new OpenIdConnectConfiguration
                {
                    AuthorizationEndpoint = "https://issuer.example/authorize"
                };
                options.EventsType = typeof(Auth0OidcEvents);
            });
        return services.BuildServiceProvider();
    }
}
