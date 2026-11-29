using System.Collections.Concurrent;
using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Devices.Gateway.Services;
using Devices.Gateway.Persistence;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Npgsql;

[Collection(AccountsDatabaseCollection.Name)]
public sealed class GatewayTicketStoreTests
{
    public GatewayTicketStoreTests() => AccountsTestDatabase.ResetGateway();

    [Fact]
    public async Task TicketStoreEncryptsTokensAndSupportsUserWideRevocation()
    {
        var protector = new EphemeralDataProtectionProvider();
        var store = new PostgresTicketStore(
            AccountsTestDatabase.Configuration("Gateway"), protector);
        var userId = Guid.NewGuid();
        const string accessToken = "test-access-token-that-must-not-be-plaintext";
        var properties = new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddMinutes(10) };
        properties.StoreTokens([new AuthenticationToken { Name = "access_token", Value = accessToken }]);
        var ticket = new AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", userId.ToString())], "test")),
            properties,
            "test");

        var key = await store.StoreAsync(ticket);
        await using var connection = new NpgsqlConnection(AccountsTestDatabase.GatewayConnectionString);
        await connection.OpenAsync();
        await using var query = new NpgsqlCommand(
            "SELECT ticket FROM gateway.session_ticket WHERE session_key = @key", connection);
        query.Parameters.AddWithValue("key", key);
        var encrypted = (byte[])(await query.ExecuteScalarAsync())!;
        Assert.DoesNotContain(accessToken, Encoding.UTF8.GetString(encrypted));

        var restored = await store.RetrieveAsync(key);
        Assert.Equal(accessToken, restored?.Properties.GetTokenValue("access_token"));
        Assert.Equal(key, restored?.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)?.Value);
        Assert.Equal(1, await store.RevokeUserSessionsAsync(userId, CancellationToken.None));
        Assert.Null(await store.RetrieveAsync(key));
    }

    [Fact]
    public async Task ExpiredTicketIsNotRetrieved()
    {
        var store = new PostgresTicketStore(
            AccountsTestDatabase.Configuration("Gateway"), new EphemeralDataProtectionProvider());
        var properties = new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddMinutes(-1) };
        var ticket = new AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", Guid.NewGuid().ToString())], "test")),
            properties,
            "test");
        var key = await store.StoreAsync(ticket);
        Assert.Null(await store.RetrieveAsync(key));
    }

    [Fact]
    public async Task ConcurrentRefreshUsesTheLatestDatabaseTicketAndRotatesOnlyOnce()
    {
        var store = new PostgresTicketStore(
            AccountsTestDatabase.Configuration("Gateway"), new EphemeralDataProtectionProvider());
        var key = await StoreNearExpiryTicketAsync(store);
        var first = (await store.RetrieveAsync(key))!;
        var second = (await store.RetrieveAsync(key))!;
        var issuer = new RotationEnforcingRefreshHandler(failFirst: false);
        var refresh = CreateRefreshService(store, issuer);

        var results = await Task.WhenAll(
            refresh.RefreshIfNeededAsync(key, first.Properties, CancellationToken.None),
            refresh.RefreshIfNeededAsync(key, second.Properties, CancellationToken.None));

        Assert.All(results, Assert.True);
        Assert.Equal(1, issuer.SuccessfulRotations);
        Assert.Equal("rotated-access", first.Properties.GetTokenValue("access_token"));
        Assert.Equal("rotated-access", second.Properties.GetTokenValue("access_token"));
        Assert.Equal("rotated-refresh", (await store.RetrieveAsync(key))!
            .Properties.GetTokenValue("refresh_token"));
    }

    [Fact]
    public async Task TransientRefreshFailurePreservesTicketForRetryAndRecovery()
    {
        var store = new PostgresTicketStore(
            AccountsTestDatabase.Configuration("Gateway"), new EphemeralDataProtectionProvider());
        var key = await StoreNearExpiryTicketAsync(store);
        var issuer = new RotationEnforcingRefreshHandler(failFirst: true);
        var refresh = CreateRefreshService(store, issuer);
        var beforeRetry = (await store.RetrieveAsync(key))!;

        Assert.True(await refresh.RefreshIfNeededAsync(key, beforeRetry.Properties, CancellationToken.None));
        Assert.Equal("old-refresh", (await store.RetrieveAsync(key))!
            .Properties.GetTokenValue("refresh_token"));

        var retry = (await store.RetrieveAsync(key))!;
        Assert.True(await refresh.RefreshIfNeededAsync(key, retry.Properties, CancellationToken.None));
        Assert.Equal(1, issuer.SuccessfulRotations);
        Assert.Equal(2, issuer.Requests);
        Assert.Equal("rotated-refresh", (await store.RetrieveAsync(key))!
            .Properties.GetTokenValue("refresh_token"));
    }

    [Fact]
    public async Task DelayedCookieRenewalPreservesRotatedTokensAndNewerAccountClaims()
    {
        var protection = new EphemeralDataProtectionProvider();
        var store = new PostgresTicketStore(AccountsTestDatabase.Configuration("Gateway"), protection);
        var key = await StoreNearExpiryTicketAsync(store);
        var delayedCookie = (await store.RetrieveAsync(key))!;
        var refreshRequest = (await store.RetrieveAsync(key))!;
        var issuer = new RotationEnforcingRefreshHandler(failFirst: false);
        var refresh = CreateRefreshService(store, issuer);

        Assert.True(await refresh.RefreshIfNeededAsync(key, refreshRequest.Properties, CancellationToken.None));

        var latest = (await store.RetrieveAsync(key))!;
        latest.Principal.Identities.First().AddClaim(new Claim("name", "Updated Account Name"));
        var encryptedLatest = protection.CreateProtector("Devices.Gateway.SessionTicket.v1")
            .Protect(TicketSerializer.Default.Serialize(latest));
        await using (var connection = new NpgsqlConnection(AccountsTestDatabase.GatewayConnectionString))
        {
            await connection.OpenAsync();
            await using var update = new NpgsqlCommand(
                "UPDATE gateway.session_ticket SET ticket = @ticket WHERE session_key = @key", connection);
            update.Parameters.AddWithValue("ticket", encryptedLatest);
            update.Parameters.AddWithValue("key", key);
            Assert.Equal(1, await update.ExecuteNonQueryAsync());
        }

        await store.RenewAsync(key, delayedCookie);

        var persisted = (await store.RetrieveAsync(key))!;
        Assert.Equal("rotated-access", persisted.Properties.GetTokenValue("access_token"));
        Assert.Equal("rotated-refresh", persisted.Properties.GetTokenValue("refresh_token"));
        Assert.Equal("Updated Account Name", persisted.Principal.FindFirst("name")?.Value);
    }

    [Fact]
    public void GatewayRuntimeRoleCannotReadAccountsSchema()
    {
        AccountsTestDatabase.ResetAccounts();
        var exception = Assert.Throws<PostgresException>(() =>
            AccountsTestDatabase.Scalar(
                AccountsTestDatabase.GatewayConnectionString,
                "SELECT * FROM accounts.user_account"));
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, exception.SqlState);
    }

    private static async Task<string> StoreNearExpiryTicketAsync(PostgresTicketStore store)
    {
        var properties = new AuthenticationProperties { ExpiresUtc = DateTimeOffset.UtcNow.AddHours(8) };
        properties.StoreTokens(
        [
            new AuthenticationToken { Name = "access_token", Value = "old-access" },
            new AuthenticationToken { Name = "refresh_token", Value = "old-refresh" },
            new AuthenticationToken
            {
                Name = "expires_at",
                Value = DateTimeOffset.UtcNow.AddSeconds(30).ToString("o")
            }
        ]);
        var ticket = new AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", Guid.NewGuid().ToString())], "test")),
            properties,
            "test");
        return await store.StoreAsync(ticket);
    }

    private static TokenRefreshService CreateRefreshService(
        PostgresTicketStore store,
        HttpMessageHandler issuer)
    {
        var configuration = new ConfigurationManager();
        configuration["Auth0:Domain"] = "issuer.example.invalid";
        configuration["Auth0:BaseUrl"] = "http://test-issuer/";
        configuration["Auth0:ClientId"] = "test-client";
        configuration["Auth0:ClientSecret"] = "test-secret";
        return new TokenRefreshService(
            new SingleHandlerFactory(issuer),
            configuration,
            new TestHostEnvironment("Testing"),
            store);
    }

    private sealed class SingleHandlerFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class TestHostEnvironment(string environmentName) : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = environmentName;
        public string ApplicationName { get; set; } = "GatewayTicketStoreTests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class RotationEnforcingRefreshHandler(bool failFirst) : HttpMessageHandler
    {
        private readonly ConcurrentDictionary<string, byte> rotatedTokens = new();
        private int requests;
        public int Requests => Volatile.Read(ref requests);
        public int SuccessfulRotations => rotatedTokens.Count;

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            var attempt = Interlocked.Increment(ref requests);
            using var body = await JsonDocument.ParseAsync(
                await request.Content!.ReadAsStreamAsync(cancellationToken),
                cancellationToken: cancellationToken);
            var refreshToken = body.RootElement.GetProperty("refresh_token").GetString();
            if (refreshToken != "old-refresh")
                return new HttpResponseMessage(HttpStatusCode.BadRequest);
            if (failFirst && attempt == 1)
                return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            if (!rotatedTokens.TryAdd(refreshToken, 0))
                return new HttpResponseMessage(HttpStatusCode.BadRequest);

            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = System.Net.Http.Json.JsonContent.Create(new
                {
                    access_token = "rotated-access",
                    refresh_token = "rotated-refresh",
                    expires_in = 3600
                })
            };
        }
    }
}
