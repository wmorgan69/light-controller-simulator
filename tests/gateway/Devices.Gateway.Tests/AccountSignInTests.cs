using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

public sealed class AccountSignInTests
{
    private static readonly Guid AccountId = Guid.Parse("01900000-0000-7000-8000-000000000001");

    [Theory]
    [InlineData(null, true)]
    [InlineData("1", true)]
    [InlineData("true", false)]
    [InlineData("0", false)]
    public void PopupSignInMarkerAcceptsOnlyTheExplicitOptIn(string? value, bool expected)
    {
        var properties = new AuthenticationProperties();

        Assert.Equal(expected, BrowserSignIn.TryMarkPopup(properties, value));
        Assert.Equal(expected && value == "1", properties.Items.ContainsKey(BrowserSignIn.PopupItem));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SessionStatusReportsAuthenticationWithoutCaching(bool authenticated)
    {
        using var services = new ServiceCollection()
            .AddLogging()
            .ConfigureHttpJsonOptions(_ => { })
            .BuildServiceProvider();
        var context = new DefaultHttpContext
        {
            Response = { Body = new MemoryStream() },
            RequestServices = services,
            User = authenticated
                ? new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim(ClaimTypes.NameIdentifier, "user")], "cookie"))
                : new ClaimsPrincipal(new ClaimsIdentity())
        };

        await BrowserSignIn.GetSessionStatus(context).ExecuteAsync(context);

        Assert.Equal("no-store", context.Response.Headers.CacheControl);
        context.Response.Body.Position = 0;
        using var document = await JsonDocument.ParseAsync(context.Response.Body);
        Assert.Equal(authenticated, document.RootElement.GetProperty("authenticated").GetBoolean());
    }

    [Fact]
    public async Task MatchingClaimSignsInWithoutRefreshing()
    {
        using var accounts = new Handler(_ => Sync(false));
        using var provider = new Handler(_ => throw new InvalidOperationException("Unexpected refresh"));
        var (events, context) = Create(accounts, provider);
        await events.TokenValidated(context);
        Assert.Null(context.Result);
        Assert.Equal(AccountId.ToString(), context.Principal!.FindFirst("user_account_id")?.Value);
        Assert.Equal("accounts:admin", context.Principal.FindFirst("permissions")?.Value);
        Assert.Equal(1, accounts.Calls);
        Assert.Equal(0, provider.Calls);
    }

    [Fact]
    public async Task RepairRefreshesAndStoresRotatedTokensOnlyAfterProtocolValidation()
    {
        using var accounts = new Handler(request =>
            Sync(request.Headers.Authorization!.Parameter == "initial"));
        using var provider = new Handler(_ => Json(HttpStatusCode.OK,
            """{"access_token":"new-access","refresh_token":"new-refresh","expires_in":600}"""));
        var (events, context) = Create(accounts, provider);
        await events.RedirectToIdentityProvider(new RedirectContext(
            context.HttpContext, context.Scheme, context.Options, context.Properties!)
        {
            ProtocolMessage = new OpenIdConnectMessage()
        });
        await events.TokenValidated(context);
        Assert.Null(context.Result);
        Assert.Equal("initial", context.TokenEndpointResponse!.AccessToken);
        Assert.Equal(2, accounts.Calls);
        Assert.Contains("refresh_token=old-refresh", provider.Body);

        var properties = context.Properties!;
        properties.StoreTokens([
            new AuthenticationToken { Name = "access_token", Value = "initial" },
            new AuthenticationToken { Name = "refresh_token", Value = "old-refresh" },
            new AuthenticationToken { Name = "id_token", Value = "id-token" }
        ]);
        var ticket = new AuthenticationTicket(context.Principal!, properties, context.Scheme.Name);
        using var services = new ServiceCollection().AddLogging()
            .AddSingleton<IBrowserSignInStore, TestBrowserSignInStore>()
            .AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider())
            .AddAuthentication().AddCookie(CookieAuthenticationDefaults.AuthenticationScheme)
            .Services.BuildServiceProvider();
        using var scope = services.CreateScope();
        context.HttpContext.RequestServices = scope.ServiceProvider;
        context.HttpContext.Request.Headers.Cookie = "devices_flow=" + properties.Items[BrowserSignIn.BrowserItem];
        await events.TicketReceived(new TicketReceivedContext(context.HttpContext, context.Scheme, context.Options, ticket));
        Assert.Equal("new-access", properties.GetTokenValue("access_token"));
        Assert.Equal("new-refresh", properties.GetTokenValue("refresh_token"));
        Assert.Equal("id-token", properties.GetTokenValue("id_token"));
        Assert.NotNull(properties.GetTokenValue("expires_at"));
    }

    [Fact]
    public async Task SignInCanBeRetriedAfterRepairWhenRefreshIsDenied()
    {
        var metadataRepaired = false;
        using var accounts = new Handler(_ =>
        {
            var refreshRequired = !metadataRepaired;
            metadataRepaired = true;
            return Sync(refreshRequired);
        });
        using var provider = new Handler(_ => Json(HttpStatusCode.BadRequest, "{}"));

        var (firstEvents, firstContext) = Create(accounts, provider);
        await firstEvents.TokenValidated(firstContext);
        Assert.NotNull(firstContext.Result?.Failure);

        var (retryEvents, retryContext) = Create(accounts, provider);
        await retryEvents.TokenValidated(retryContext);
        Assert.Null(retryContext.Result);
        Assert.Equal(AccountId.ToString(), retryContext.Principal!.FindFirst("user_account_id")?.Value);
        Assert.Equal(1, provider.Calls);
    }

    [Theory]
    [InlineData("missing-refresh")]
    [InlineData("refresh-failed")]
    [InlineData("invalid-refresh-response")]
    [InlineData("missing-claim")]
    [InlineData("wrong-account")]
    [InlineData("wrong-subject")]
    public async Task RepairFailureRejectsSignIn(string scenario)
    {
        using var accounts = new Handler(request =>
            request.Headers.Authorization!.Parameter == "initial"
                ? Sync(true)
                : scenario switch
                {
                    "missing-claim" => Sync(true),
                    "wrong-account" => Sync(false, Guid.NewGuid()),
                    "wrong-subject" => Sync(false, subject: "other"),
                    _ => Sync(false)
                });
        using var provider = new Handler(_ => scenario == "refresh-failed"
            ? Json(HttpStatusCode.BadRequest, "{}")
            : Json(HttpStatusCode.OK, scenario == "invalid-refresh-response"
                ? """{"access_token":"new-access","expires_in":600}"""
                : """{"access_token":"new-access","refresh_token":"new-refresh","expires_in":600}"""));
        var (events, context) = Create(accounts, provider);
        if (scenario == "missing-refresh") context.TokenEndpointResponse!.RefreshToken = null;
        await events.TokenValidated(context);
        Assert.NotNull(context.Result?.Failure);
        Assert.Null(context.Principal!.FindFirst("user_account_id"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ExistingSessionCannotSwitchProviderIdentityOrLocalAccount(bool differentSubject)
    {
        using var accounts = new Handler(_ => Sync(false));
        using var provider = new Handler(_ => throw new InvalidOperationException("Unexpected refresh"));
        var (events, context) = Create(accounts, provider);
        context.HttpContext.User = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", differentSubject ? "auth0|other" : "auth0|user"),
             new Claim("user_account_id", Guid.NewGuid().ToString()),
             new Claim(Devices.Gateway.Persistence.PostgresTicketStore.SessionKeyClaimType, "previous")], "cookie"));
        await events.RedirectToIdentityProvider(new RedirectContext(
            context.HttpContext, context.Scheme, context.Options, context.Properties!)
        {
            ProtocolMessage = new OpenIdConnectMessage()
        });

        await events.TokenValidated(context);

        Assert.NotNull(context.Result?.Failure);
        Assert.Null(context.Principal!.FindFirst("user_account_id"));
        Assert.Equal(differentSubject ? 0 : 1, accounts.Calls);
    }

    private static (Auth0OidcEvents Events, TokenValidatedContext Context) Create(Handler accounts, Handler provider)
    {
        var config = new ConfigurationManager();
        config["Accounts:BaseUrl"] = "http://accounts";
        config["Security:Audience"] = "https://api.example";
        var events = new Auth0OidcEvents(new ClientFactory(accounts), config, NullLogger<Auth0OidcEvents>.Instance);
        var options = new OpenIdConnectOptions
        {
            ClientId = "client",
            ClientSecret = "secret",
            Backchannel = new HttpClient(provider, false),
            ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(
                new OpenIdConnectConfiguration { TokenEndpoint = "https://issuer.example/oauth/token" })
        };
        var scheme = new AuthenticationScheme("oidc", "oidc", typeof(OpenIdConnectHandler));
        var principal = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "auth0|user")], "oidc"));
        var context = new TokenValidatedContext(new DefaultHttpContext(), scheme, options, principal, new AuthenticationProperties())
        {
            TokenEndpointResponse = new OpenIdConnectMessage { AccessToken = "initial", RefreshToken = "old-refresh" }
        };
        context.HttpContext.RequestServices = new ServiceCollection()
            .AddSingleton<IBrowserSignInStore, TestBrowserSignInStore>().BuildServiceProvider();
        context.HttpContext.Items[BrowserSignIn.BrowserItem] = BrowserSignIn.NewId();
        return (events, context);
    }

    private static HttpResponseMessage Sync(bool refresh, Guid? id = null, string subject = "auth0|user") =>
        Json(HttpStatusCode.OK, JsonSerializer.Serialize(new
        {
            userId = id ?? AccountId,
            status = "active",
            permissions = new[] { "accounts:admin" },
            refreshRequired = refresh,
            subject
        }));

    private static HttpResponseMessage Json(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private sealed class ClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, false);
    }

    private sealed class Handler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public int Calls { get; private set; }
        public string Body { get; private set; } = "";

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls++;
            if (request.Content is not null) Body = await request.Content.ReadAsStringAsync(cancellationToken);
            return respond(request);
        }
    }
}
