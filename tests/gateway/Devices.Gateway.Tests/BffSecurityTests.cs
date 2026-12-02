using System.Security.Claims;
using Devices.Gateway.Persistence;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

public sealed class BffSecurityTests
{
    [Theory]
    [InlineData("/", "/")]
    [InlineData("/building-control/?floor=3", "/building-control/?floor=3")]
    [InlineData(null, "/")]
    public void AllowsLocalReturnPaths(string? candidate, string expected)
    {
        Assert.True(OpenRedirectProtection.TryGetLocalReturnUrl(candidate, out var safe));
        Assert.Equal(expected, safe);
    }

    [Theory]
    [InlineData("https://attacker.example/")]
    [InlineData("//attacker.example/")]
    [InlineData("/\\attacker.example/")]
    [InlineData("/\r\nLocation: https://attacker.example/")]
    [InlineData("javascript:alert(1)")]
    public void RejectsExternalAndMalformedReturnPaths(string candidate)
    {
        Assert.False(OpenRedirectProtection.TryGetLocalReturnUrl(candidate, out var safe));
        Assert.Equal("/", safe);
    }

    [Fact]
    public void RequiresOneExactCsrfHeaderValue()
    {
        var headers = new HeaderDictionary();
        Assert.False(CsrfProtection.HasValidHeader(headers));
        headers["X-CSRF"] = "0";
        Assert.False(CsrfProtection.HasValidHeader(headers));
        headers["X-CSRF"] = new[] { "1", "1" };
        Assert.False(CsrfProtection.HasValidHeader(headers));
        headers["X-CSRF"] = "1";
        Assert.True(CsrfProtection.HasValidHeader(headers));
    }

    [Fact]
    public void DevelopmentSessionCookieCanPersistOnLocalHttpButProductionRequiresSecureHostCookie()
    {
        var development = new CookieAuthenticationOptions();
        BffCookieConfiguration.ConfigureSessionCookie(development, allowHttpDevelopment: true);

        Assert.Equal("devices_session", development.Cookie.Name);
        Assert.Equal(CookieSecurePolicy.SameAsRequest, development.Cookie.SecurePolicy);
        Assert.True(development.Cookie.HttpOnly);
        Assert.Equal(SameSiteMode.Lax, development.Cookie.SameSite);

        var production = new CookieAuthenticationOptions();
        BffCookieConfiguration.ConfigureSessionCookie(production, allowHttpDevelopment: false);

        Assert.Equal("__Host-devices_session", production.Cookie.Name);
        Assert.Equal(CookieSecurePolicy.Always, production.Cookie.SecurePolicy);
        Assert.Equal("/", production.Cookie.Path);
    }

    [Fact]
    public void DevelopmentOidcCookiesCanRoundTripOverLocalHttpAndProductionCookiesRemainSecure()
    {
        var development = new OpenIdConnectOptions();
        BffCookieConfiguration.ConfigureOpenIdConnectCookies(development, allowHttpDevelopment: true);

        Assert.Equal(CookieSecurePolicy.SameAsRequest, development.CorrelationCookie.SecurePolicy);
        Assert.Equal(SameSiteMode.Lax, development.CorrelationCookie.SameSite);
        Assert.Equal("/", development.CorrelationCookie.Path);
        Assert.Equal(CookieSecurePolicy.SameAsRequest, development.NonceCookie.SecurePolicy);
        Assert.Equal(SameSiteMode.Lax, development.NonceCookie.SameSite);
        Assert.Equal("/", development.NonceCookie.Path);

        var production = new OpenIdConnectOptions();
        BffCookieConfiguration.ConfigureOpenIdConnectCookies(production, allowHttpDevelopment: false);

        Assert.Equal(CookieSecurePolicy.Always, production.CorrelationCookie.SecurePolicy);
        Assert.Equal(SameSiteMode.None, production.CorrelationCookie.SameSite);
        Assert.Equal("/", production.CorrelationCookie.Path);
        Assert.Equal(CookieSecurePolicy.Always, production.NonceCookie.SecurePolicy);
        Assert.Equal(SameSiteMode.None, production.NonceCookie.SameSite);
        Assert.Equal("/", production.NonceCookie.Path);
    }

    [Theory]
    [InlineData(true, "query", "lax")]
    [InlineData(false, "form_post", "none")]
    public async Task OidcChallengeUsesCallbackModeCompatibleWithCorrelationCookie(
        bool development, string expectedResponseMode, string expectedSameSite)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider());
        services.AddAuthentication().AddOpenIdConnect("oidc", options =>
        {
            options.ClientId = "test-client";
            options.ResponseType = OpenIdConnectResponseType.Code;
            options.CallbackPath = "/auth/callback";
            options.Configuration = new OpenIdConnectConfiguration
            {
                AuthorizationEndpoint = "https://issuer.example/authorize",
                TokenEndpoint = "https://issuer.example/token"
            };
            BffCookieConfiguration.ConfigureOpenIdConnectCookies(options, development);
        });
        using var provider = services.BuildServiceProvider();
        using var scope = provider.CreateScope();
        var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
        context.Request.Scheme = development ? "http" : "https";
        context.Request.Host = new HostString("localhost", 5080);

        await context.ChallengeAsync("oidc");

        var authorizationUrl = new Uri(context.Response.Headers.Location.ToString());
        var query = QueryHelpers.ParseQuery(authorizationUrl.Query);
        Assert.Equal("code", query["response_type"].ToString());
        var responseMode = query.TryGetValue("response_mode", out var mode) ? mode.ToString() : "query";
        Assert.Equal(expectedResponseMode, responseMode);
        Assert.Contains(context.Response.Headers.SetCookie, cookie =>
            cookie is not null && cookie.StartsWith(".AspNetCore.Correlation.", StringComparison.Ordinal) &&
            cookie.Contains($"samesite={expectedSameSite}", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task CookieValidationRefreshesUsingTheServerTicketKeyNotTheProtectedCookieValue()
    {
        var refresh = new CapturingRefreshService();
        var context = CreateCookieValidationContext(
            [new Claim(PostgresTicketStore.SessionKeyClaimType, "server-ticket-key")]);

        await new BffCookieEvents(refresh, new TestBrowserSignInStore()).ValidatePrincipal(context);

        Assert.Equal("server-ticket-key", refresh.SessionKey);
        Assert.True(context.ShouldRenew);
    }

    [Fact]
    public async Task CookieValidationRejectsTicketsWithoutAServerSessionKey()
    {
        var refresh = new CapturingRefreshService();
        var context = CreateCookieValidationContext([new Claim("sub", "user")]);

        await new BffCookieEvents(refresh, new TestBrowserSignInStore()).ValidatePrincipal(context);

        Assert.Null(refresh.SessionKey);
        Assert.Null(context.Principal);
    }

    [Fact]
    public async Task CookieValidationUpgradesExistingTicketsWithStableExpectedSessionContext()
    {
        var refresh = new CapturingRefreshService();
        var sessionKey = new Claim(PostgresTicketStore.SessionKeyClaimType, "server-ticket-key");
        var firstContext = CreateCookieValidationContext([sessionKey]);

        await new BffCookieEvents(refresh, new TestBrowserSignInStore()).ValidatePrincipal(firstContext);

        Assert.True(firstContext.ShouldRenew);
        Assert.True(SpaSessionBinding.TryGetExpectedSession(firstContext.Principal, out var first));
        var renewedContext = CreateCookieValidationContext(
            [sessionKey, new Claim(SpaSessionBinding.ClaimType, first)]);

        await new BffCookieEvents(refresh, new TestBrowserSignInStore()).ValidatePrincipal(renewedContext);

        Assert.True(renewedContext.ShouldRenew);
        Assert.True(SpaSessionBinding.TryGetExpectedSession(renewedContext.Principal, out var renewed));
        Assert.Equal(first, renewed);
        Assert.Equal("server-ticket-key", refresh.SessionKey);
    }

    [Theory]
    [InlineData("/auth/session-context")]
    [InlineData("/AUTH/SESSION-CONTEXT/")]
    [InlineData("/auth/mfa/popup")]
    [InlineData("/AUTH/MFA/POPUP/")]
    [InlineData("/auth/mfa/popup/status")]
    [InlineData("/AUTH/MFA/POPUP/STATUS/")]
    public async Task SessionBootstrapCookieChallengeReturns401InsteadOfRedirect(string path)
    {
        var httpContext = new DefaultHttpContext();
        httpContext.Request.Path = path;
        var scheme = new AuthenticationScheme(
            CookieAuthenticationDefaults.AuthenticationScheme,
            CookieAuthenticationDefaults.AuthenticationScheme,
            typeof(CookieAuthenticationHandler));
        var context = new RedirectContext<CookieAuthenticationOptions>(
            httpContext, scheme, new CookieAuthenticationOptions(),
            new AuthenticationProperties(), "/unexpected-login-redirect");

        await new BffCookieEvents(new CapturingRefreshService()).RedirectToLogin(context);

        Assert.Equal(StatusCodes.Status401Unauthorized, httpContext.Response.StatusCode);
        Assert.False(httpContext.Response.Headers.ContainsKey("Location"));
    }

    [Fact]
    public void Auth0EndSessionUrlUsesOidcLogoutParametersAndTheSessionHint()
    {
        var url = BffSignOutEndpoint.BuildLogoutUrl(
            "https://issuer.example/oidc/logout",
            "gateway-client",
            "provider-session-id",
            "https://gateway.example/auth/signed-out",
            "/instrumentation/?floor=3");

        var query = QueryHelpers.ParseQuery(new Uri(url).Query);
        Assert.Equal("provider-session-id", query["logout_hint"].ToString());
        Assert.False(query.ContainsKey("id_token_hint"));
        Assert.Equal("gateway-client", query["client_id"].ToString());
        Assert.Equal("https://gateway.example/auth/signed-out", query["post_logout_redirect_uri"].ToString());
        Assert.Equal("/instrumentation/?floor=3", query["state"].ToString());
        Assert.False(query.ContainsKey("returnTo"));
        Assert.False(query.ContainsKey("access_token"));
        Assert.False(query.ContainsKey("refresh_token"));
    }

    [Theory]
    [InlineData(true, "denied")]
    [InlineData(false, "unavailable")]
    public void SignInFailureRedirectUsesSafeReasonsAndLocalReturnPaths(bool denied, string expectedReason)
    {
        var target = SignInFailureRedirect.Build(denied, "/instrumentation/?floor=3");
        var location = QueryHelpers.ParseQuery(new Uri("https://gateway.invalid" + target).Query);
        Assert.Equal(expectedReason, location["reason"].ToString());
        Assert.Equal("/instrumentation/?floor=3", location["returnUrl"].ToString());

        var hostileTarget = SignInFailureRedirect.Build(denied, "https://attacker.invalid/");
        Assert.Equal("/auth/sign-in-failed?reason=" +
            (denied ? "denied" : "unavailable") + "&returnUrl=%2F", hostileTarget);
    }

    [Fact]
    public void PermissionCheckDoesNotTreatPartialOrUntrustedClaimsAsPermissions()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("permissions", "accounts:administrator"),
            new Claim("scope", "accounts:admin")
        ], "test"));
        Assert.False(Devices.Security.PermissionAuthorization.HasPermission(principal, "accounts:admin"));
        var authorized = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("permissions", "accounts:admin")], "test"));
        Assert.True(Devices.Security.PermissionAuthorization.HasPermission(authorized, "accounts:admin"));
    }

    private static CookieValidatePrincipalContext CreateCookieValidationContext(IEnumerable<Claim> claims)
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(claims, CookieAuthenticationDefaults.AuthenticationScheme));
        var ticket = new AuthenticationTicket(principal, new AuthenticationProperties(),
            CookieAuthenticationDefaults.AuthenticationScheme);
        var browser = BrowserSignIn.NewId();
        ticket.Properties.Items[BrowserSignIn.BrowserItem] = browser;
        var options = new CookieAuthenticationOptions();
        options.Cookie.Name = "devices_session";
        var scheme = new AuthenticationScheme(
            CookieAuthenticationDefaults.AuthenticationScheme,
            CookieAuthenticationDefaults.AuthenticationScheme,
            typeof(CookieAuthenticationHandler));
        var http = new DefaultHttpContext();
        http.Request.Headers.Cookie = "__Host-devices_flow=" + browser;
        return new CookieValidatePrincipalContext(http, scheme, options, ticket);
    }

    private sealed class CapturingRefreshService : ITokenRefreshService
    {
        public string? SessionKey { get; private set; }

        public Task<bool> RefreshIfNeededAsync(
            string sessionKey,
            AuthenticationProperties properties,
            CancellationToken cancellationToken)
        {
            SessionKey = sessionKey;
            return Task.FromResult(true);
        }
    }
}
