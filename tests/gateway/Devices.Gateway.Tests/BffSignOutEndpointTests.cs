using System.Security.Claims;
using System.Text.Json;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;

public sealed class BffSignOutEndpointTests
{
    [Fact]
    public async Task UnavailableOidcMetadataStillRemovesTheLocalTicketAndExpiresTheCookie()
    {
        var ticketStore = new MemoryTicketStore();
        using var services = CreateServices(ticketStore);
        var cookie = await CreateSessionCookieAsync(services, ticketStore);
        using var scope = services.CreateScope();
        var context = CreateContext(scope.ServiceProvider, cookie);
        Assert.True((await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Succeeded);

        var options = new OpenIdConnectOptions
        {
            ClientId = "gateway-client",
            ConfigurationManager = new FakeConfigurationManager(
                _ => Task.FromException<OpenIdConnectConfiguration>(
                    new HttpRequestException("provider detail must not be returned")))
        };
        var result = await BffSignOutEndpoint.HandleAsync(
            context, "/", options, NullLogger<BffSignOutEndpoint>.Instance);
        await result.ExecuteAsync(context);

        Assert.Equal(StatusCodes.Status503ServiceUnavailable, context.Response.StatusCode);
        Assert.Equal(1, ticketStore.RemoveCalls);
        Assert.Empty(ticketStore.Tickets);
        Assert.Contains(context.Response.Headers.SetCookie,
            value => value?.Contains("devices_session=;", StringComparison.Ordinal) == true);
        Assert.DoesNotContain("provider detail", await ReadBodyAsync(context));
    }

    [Fact]
    public async Task LogoutRedirectUsesSessionHintWithoutExposingTokens()
    {
        const string idToken = "id-token-hint-value";
        const string accessToken = "access-token-must-stay-server-side";
        const string refreshToken = "refresh-token-must-stay-server-side";
        var ticketStore = new MemoryTicketStore();
        using var services = CreateServices(ticketStore);
        var cookie = await CreateSessionCookieAsync(services, ticketStore, idToken, accessToken, refreshToken);
        using var scope = services.CreateScope();
        var context = CreateContext(scope.ServiceProvider, cookie);
        Assert.True((await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Succeeded);
        context.Request.Scheme = "https";
        context.Request.Host = new HostString("gateway.example");

        var options = new OpenIdConnectOptions
        {
            ClientId = "gateway-client",
            ConfigurationManager = new FakeConfigurationManager(_ =>
                Task.FromResult(new OpenIdConnectConfiguration
                {
                    EndSessionEndpoint = "https://issuer.example/oidc/logout"
                }))
        };
        var result = await BffSignOutEndpoint.HandleAsync(
            context, "/instrumentation/?floor=3", options, NullLogger<BffSignOutEndpoint>.Instance);
        await result.ExecuteAsync(context);

        var json = await ReadBodyAsync(context);
        Assert.DoesNotContain(idToken, json, StringComparison.Ordinal);
        Assert.DoesNotContain(accessToken, json, StringComparison.Ordinal);
        Assert.DoesNotContain(refreshToken, json, StringComparison.Ordinal);
        using var document = JsonDocument.Parse(json);
        var logoutUrl = document.RootElement.GetProperty("logoutUrl").GetString()!;
        var query = QueryHelpers.ParseQuery(new Uri(logoutUrl).Query);
        Assert.False(query.ContainsKey("id_token_hint"));
        Assert.Equal("provider-session-id", query["logout_hint"].ToString());
        Assert.Equal("https://gateway.example/auth/signed-out", query["post_logout_redirect_uri"].ToString());
        Assert.Equal("/instrumentation/?floor=3", query["state"].ToString());
        Assert.Equal("gateway-client", query["client_id"].ToString());
        Assert.False(query.ContainsKey("returnTo"));
        Assert.Equal(1, ticketStore.RemoveCalls);
        Assert.Empty(ticketStore.Tickets);
        Assert.Contains(context.Response.Headers.SetCookie,
            value => value?.Contains("devices_session=;", StringComparison.Ordinal) == true);
        var cookies = context.Response.Headers.SetCookie.ToString();
        Assert.DoesNotContain(idToken, cookies, StringComparison.Ordinal);
        Assert.DoesNotContain(accessToken, cookies, StringComparison.Ordinal);
        Assert.DoesNotContain(refreshToken, cookies, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissingProviderSessionIdFailsAfterLocalSignOut()
    {
        var ticketStore = new MemoryTicketStore();
        using var services = CreateServices(ticketStore);
        var cookie = await CreateSessionCookieAsync(services, ticketStore, sessionId: null);
        using var scope = services.CreateScope();
        var context = CreateContext(scope.ServiceProvider, cookie);
        Assert.True((await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Succeeded);
        var options = new OpenIdConnectOptions
        {
            ClientId = "gateway-client",
            ConfigurationManager = new FakeConfigurationManager(_ =>
                Task.FromResult(new OpenIdConnectConfiguration { EndSessionEndpoint = "https://issuer.example/logout" }))
        };

        var result = await BffSignOutEndpoint.HandleAsync(
            context, "/", options, NullLogger<BffSignOutEndpoint>.Instance);
        await result.ExecuteAsync(context);

        Assert.Equal(StatusCodes.Status503ServiceUnavailable, context.Response.StatusCode);
        Assert.Empty(ticketStore.Tickets);
        Assert.Contains("Local sign-out completed", await ReadBodyAsync(context));
    }

    private static ServiceProvider CreateServices(MemoryTicketStore ticketStore) =>
        new ServiceCollection()
            .AddLogging()
            .AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider())
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(CookieAuthenticationDefaults.AuthenticationScheme, options =>
            {
                options.Cookie.Name = "devices_session";
                options.SessionStore = ticketStore;
                options.SlidingExpiration = false;
            })
            .Services
            .BuildServiceProvider();

    private static async Task<string> CreateSessionCookieAsync(
        ServiceProvider services,
        MemoryTicketStore ticketStore,
        string idToken = "id-token-hint-value",
        string accessToken = "access-token",
        string refreshToken = "refresh-token",
        string? sessionId = "provider-session-id")
    {
        using var scope = services.CreateScope();
        var context = CreateContext(scope.ServiceProvider, null);
        var properties = new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddHours(1) };
        properties.StoreTokens(
        [
            new AuthenticationToken { Name = "id_token", Value = idToken },
            new AuthenticationToken { Name = "access_token", Value = accessToken },
            new AuthenticationToken { Name = "refresh_token", Value = refreshToken }
        ]);
        var identity = new ClaimsIdentity(
            [new Claim("sub", "auth0|test")], CookieAuthenticationDefaults.AuthenticationScheme);
        if (sessionId is not null)
            identity.AddClaim(new Claim("sid", sessionId));
        var principal = new ClaimsPrincipal(identity);
        await context.SignInAsync(CookieAuthenticationDefaults.AuthenticationScheme, principal, properties);
        Assert.Single(ticketStore.Tickets);
        return context.Response.Headers.SetCookie.Single()!.Split(';', 2)[0];
    }

    private static DefaultHttpContext CreateContext(IServiceProvider services, string? cookie)
    {
        var context = new DefaultHttpContext
        {
            RequestServices = services,
            Response = { Body = new MemoryStream() }
        };
        context.Request.Scheme = "https";
        context.Request.Host = new HostString("gateway.example");
        if (cookie is not null)
            context.Request.Headers.Cookie = cookie;
        return context;
    }

    private static async Task<string> ReadBodyAsync(HttpContext context)
    {
        context.Response.Body.Position = 0;
        using var reader = new StreamReader(context.Response.Body);
        return await reader.ReadToEndAsync();
    }

    private sealed class FakeConfigurationManager(
        Func<CancellationToken, Task<OpenIdConnectConfiguration>> getConfiguration) :
        IConfigurationManager<OpenIdConnectConfiguration>
    {
        public Task<OpenIdConnectConfiguration> GetConfigurationAsync(CancellationToken cancellationToken) =>
            getConfiguration(cancellationToken);

        public void RequestRefresh() { }
    }

    private sealed class MemoryTicketStore : ITicketStore
    {
        private readonly Dictionary<string, AuthenticationTicket> tickets = new(StringComparer.Ordinal);
        private int removeCalls;
        public int RemoveCalls => Volatile.Read(ref removeCalls);
        public IReadOnlyCollection<string> Tickets => tickets.Keys.ToArray();

        public Task<string> StoreAsync(AuthenticationTicket ticket)
        {
            var key = Guid.NewGuid().ToString("N");
            tickets.Add(key, ticket);
            return Task.FromResult(key);
        }

        public Task RenewAsync(string key, AuthenticationTicket ticket)
        {
            tickets[key] = ticket;
            return Task.CompletedTask;
        }

        public Task<AuthenticationTicket?> RetrieveAsync(string key) =>
            Task.FromResult(tickets.GetValueOrDefault(key));

        public Task RemoveAsync(string key)
        {
            Interlocked.Increment(ref removeCalls);
            tickets.Remove(key);
            return Task.CompletedTask;
        }
    }
}
