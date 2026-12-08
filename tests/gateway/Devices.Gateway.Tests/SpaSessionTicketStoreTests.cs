using System.Security.Claims;
using Devices.Gateway.Persistence;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[CollectionDefinition("SPA gateway PostgreSQL tickets", DisableParallelization = true)]
public sealed class SpaSessionTicketStoreCollection : ICollectionFixture<SpaSessionDatabaseLock>;

public sealed class SpaSessionDatabaseLock : IDisposable
{
    private readonly NpgsqlConnection connection;

    public SpaSessionDatabaseLock()
    {
        connection = new NpgsqlConnection(SpaSessionTestDatabase.ReadConnectionString(
            "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app"));
        connection.Open();
        // Coordinate with the accounts test assembly, which resets the shared gateway schema.
        using var command = new NpgsqlCommand("SELECT pg_advisory_lock(72491721)", connection) { CommandTimeout = 120 };
        command.ExecuteNonQuery();
    }

    public void Dispose()
    {
        using var command = new NpgsqlCommand("SELECT pg_advisory_unlock(72491721)", connection);
        command.ExecuteNonQuery();
        connection.Dispose();
    }
}

internal static class SpaSessionTestDatabase
{
    public static string ReadConnectionString(string variable, string role)
    {
        var value = Environment.GetEnvironmentVariable(variable);
        if (string.IsNullOrWhiteSpace(value))
            throw new InvalidOperationException($"{variable} must address an isolated PostgreSQL test database.");
        var builder = new NpgsqlConnectionStringBuilder(value);
        if (builder.Database?.StartsWith("devices_accounts_test_", StringComparison.Ordinal) != true ||
            builder.Username != role)
            throw new InvalidOperationException($"{variable} requires an isolated devices_accounts_test_* database and {role} role.");
        return builder.ConnectionString;
    }
}

[Collection("SPA gateway PostgreSQL tickets")]
public sealed class SpaSessionTicketStoreTests
{
    [Fact]
    public async Task BrowserFlowMigrationPreservesTicketsAndEnforcesPersistentStateConstraints()
    {
        var fixture = new TicketFixture();
        var existing = CreateTicket();
        var key = await fixture.Store.StoreAsync(existing);
        await using var migration = new NpgsqlConnection(SpaSessionTestDatabase.ReadConnectionString(
            "DEVICES_GATEWAY_MIGRATION_TEST_CONNECTION_STRING", "gateway_migrator"));
        await migration.OpenAsync();
        await using (var downgrade = new NpgsqlCommand(
            """
            DROP TABLE gateway.browser_sign_in;
            ALTER TABLE gateway.session_ticket DROP COLUMN browser_session_id, DROP COLUMN session_family;
            DROP TABLE gateway.browser_session;
            UPDATE gateway.schema_version SET version = 1;
            """, migration))
            await downgrade.ExecuteNonQueryAsync();
        var upgraded = fixture.Reopen();
        try
        {
            var preserved = await upgraded.RetrieveAsync(key);
            Assert.NotNull(preserved);
            Assert.Equal(existing.Principal.FindFirst("user_account_id")!.Value,
                preserved.Principal.FindFirst("user_account_id")!.Value);
            Assert.Equal("original-refresh", preserved.Properties.GetTokenValue("refresh_token"));
            using var services = FlowServices(fixture);
            var browser = "devices_flow=" + BrowserSignIn.NewId();
            var properties = await BeginFlowAsync(services, FlowEvents(services), browser, new ClaimsPrincipal());
            await using var connection = new NpgsqlConnection(SpaSessionTestDatabase.ReadConnectionString(
                "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app"));
            await connection.OpenAsync();
            await using var update = new NpgsqlCommand("""
                UPDATE gateway.browser_sign_in SET updated_at = 'epoch'
                WHERE browser_key = @browser
                RETURNING substring(id::text, 15, 1) = '7'
                    AND created_at IS NOT NULL AND updated_at > 'epoch'::timestamptz
                """, connection);
            update.Parameters.AddWithValue("browser", properties.Items[BrowserSignIn.BrowserItem]!);
            Assert.Equal(true, await update.ExecuteScalarAsync());
            await using var invalid = new NpgsqlCommand("""
                UPDATE gateway.browser_sign_in SET status = 'untrusted'
                WHERE browser_key = @browser
                """, connection);
            invalid.Parameters.AddWithValue("browser", properties.Items[BrowserSignIn.BrowserItem]!);
            Assert.Equal(PostgresErrorCodes.CheckViolation,
                (await Assert.ThrowsAsync<PostgresException>(() => invalid.ExecuteNonQueryAsync())).SqlState);
        }
        finally { await fixture.Store.RemoveAsync(key); }
    }

    [Fact]
    public async Task ConcurrentInitialCompletionsConsumeGenerationOnce()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var properties = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, properties, CreateTicket().Principal);
        var completions = await Task.WhenAll(CompleteFlowAsync(services, browser, properties),
            CompleteFlowAsync(services, browser, properties));
        var accepted = Assert.Single(completions, completion => completion.Response.Headers.SetCookie.Count > 0);
        Assert.Single(completions, completion => completion.Response.Headers.SetCookie.Count == 0);
        var cookie = accepted.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        await fixture.Store.RemoveAsync(await SessionKeyFromCookieAsync(services, cookie));
    }

    [Fact]
    public async Task IndependentBrowserGenerationsStillConsumeTheirSharedPredecessorOnlyOnce()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var previous = CreateTicket();
        var previousCookie = await IssueCookieAsync(services, previous.Principal);
        var previousKey = previous.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
        var firstBrowser = "devices_flow=" + BrowserSignIn.NewId();
        var secondBrowser = "devices_flow=" + BrowserSignIn.NewId();
        var first = await BeginFlowAsync(services, events, firstBrowser, previous.Principal);
        var second = await BeginFlowAsync(services, events, secondBrowser, previous.Principal);
        await CallbackAsync(services, events, first, previous.Principal);
        await CallbackAsync(services, events, second, previous.Principal);
        var completions = await Task.WhenAll(CompleteFlowAsync(services, firstBrowser, first, previousCookie),
            CompleteFlowAsync(services, secondBrowser, second, previousCookie));
        var accepted = Assert.Single(completions, completion => completion.Response.Headers.SetCookie.Count > 0);
        Assert.Single(completions, completion => completion.Response.Headers.SetCookie.Count == 0);
        Assert.Null(await fixture.Store.RetrieveAsync(previousKey));
        var cookie = accepted.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        await fixture.Store.RemoveAsync(await SessionKeyFromCookieAsync(services, cookie));
    }

    [Theory]
    [InlineData("/?buildingId=example#details", "/?buildingId=example#details")]
    [InlineData("https://attacker.example", "/")]
    public async Task SameOriginCompletionPreservesOnlyLocalReturnPaths(string returnUri, string expected)
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var properties = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, properties, CreateTicket().Principal, returnUri);
        var context = new DefaultHttpContext { RequestServices = services };
        context.Request.Headers.Cookie = browser;
        var result = Assert.IsType<RedirectHttpResult>(await BrowserSignIn.CompleteAsync(
            context, properties.Items[BrowserSignIn.GenerationItem]));
        Assert.Equal(expected, result.Url);
        var cookie = context.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        await fixture.Store.RemoveAsync(await SessionKeyFromCookieAsync(services, cookie));
    }

    [Fact]
    public async Task PopupSignInCompletionInstallsSessionAndReturnsAnIsolatedClosePage()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var properties = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        properties.Items[BrowserSignIn.PopupItem] = "1";
        await CallbackAsync(services, events, properties, CreateTicket().Principal);
        var context = new DefaultHttpContext { RequestServices = services };
        context.Request.Headers.Cookie = browser;

        var result = Assert.IsType<ContentHttpResult>(await BrowserSignIn.CompleteAsync(
            context, properties.Items[BrowserSignIn.GenerationItem]));
        context.Response.Body = new MemoryStream();
        await result.ExecuteAsync(context);

        Assert.Equal("text/html; charset=utf-8", result.ContentType);
        Assert.Contains("window.close()", System.Text.Encoding.UTF8.GetString(
            ((MemoryStream)context.Response.Body).ToArray()));
        Assert.Contains("nonce-", context.Response.Headers.ContentSecurityPolicy.ToString());
        Assert.Equal("no-store", context.Response.Headers.CacheControl.ToString());
        var cookie = context.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var key = await SessionKeyFromCookieAsync(services, cookie);
        var ticket = await fixture.Store.RetrieveAsync(key);
        Assert.NotNull(ticket);
        await fixture.Store.RemoveAsync(key);
    }

    [Fact]
    public async Task ExpiryRejectsStagedResultsAndCleanupPreservesTheExistingSession()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var completed = await CompleteFlowAsync(services, browser, initial);
        var cookie = completed.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var key = await SessionKeyFromCookieAsync(services, cookie);
        var principal = (await fixture.Store.RetrieveAsync(key))!.Principal;
        var requestId = BrowserSignIn.NewId();
        var popup = await BeginFlowAsync(services, events, browser, principal, requestId);
        await CallbackAsync(services, events, popup, principal);
        await using var connection = new NpgsqlConnection(SpaSessionTestDatabase.ReadConnectionString(
            "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app"));
        await connection.OpenAsync();
        await using var expire = new NpgsqlCommand("""
            UPDATE gateway.browser_sign_in SET expires_at = 'epoch' WHERE browser_key = @browser
            """, connection);
        expire.Parameters.AddWithValue("browser", popup.Items[BrowserSignIn.BrowserItem]!);
        await expire.ExecuteNonQueryAsync();
        try
        {
            Assert.Null(await fixture.Store.FindGenerationAsync(
                popup.Items[BrowserSignIn.BrowserItem]!, requestId, principal, CancellationToken.None));
            Assert.Null(await fixture.Store.ConsumeAsync(
                popup.Items[BrowserSignIn.BrowserItem]!, popup.Items[BrowserSignIn.GenerationItem]!, requestId,
                principal, CancellationToken.None));
            await fixture.Store.DeleteExpiredAsync(CancellationToken.None);
            await using var read = new NpgsqlCommand("""
                SELECT count(*)
                FROM gateway.browser_sign_in WHERE browser_key = @browser
                """, connection);
            read.Parameters.AddWithValue("browser", popup.Items[BrowserSignIn.BrowserItem]!);
            Assert.Equal(0L, await read.ExecuteScalarAsync());
            Assert.NotNull(await fixture.Store.RetrieveAsync(key));
        }
        finally { await fixture.Store.RemoveAsync(key); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OverlappingInitialLoginsRejectOldFormPostEvenWithoutAnySessionCookie(bool newerCompleted)
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var old = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        var oldTicket = CreateTicket();
        // The old callback may already be staged when a later authorization starts.
        Assert.True((await CallbackAsync(services, events, old, oldTicket.Principal)).Result!.Handled);
        var newer = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        var newerTicket = CreateTicket();
        Assert.True((await CallbackAsync(services, events, newer, newerTicket.Principal)).Result!.Handled);
        string? replacement = null;
        try
        {
            if (newerCompleted)
            {
                var accepted = await CompleteFlowAsync(services, browser, newer);
                replacement = accepted.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
                Assert.Equal(newerTicket.Principal.FindFirst("user_account_id")!.Value,
                    (await BootstrapAsync(services, replacement)).AccountId.ToString());
            }
            // Both the session and browser-flow cookies can be absent on cross-site form_post.
            var stale = await CallbackAsync(services, events, old, oldTicket.Principal);
            Assert.NotNull(stale.Result?.Failure);
            Assert.Equal(0, stale.Response.Headers.SetCookie.Count);
            var staleCompletion = await CompleteFlowAsync(services, browser, old);
            Assert.Equal(0, staleCompletion.Response.Headers.SetCookie.Count);
            if (replacement is not null)
                Assert.Equal(newerTicket.Principal.FindFirst("user_account_id")!.Value,
                    (await BootstrapAsync(services, replacement)).AccountId.ToString());
            else
            {
                var accepted = await CompleteFlowAsync(services, browser, newer);
                replacement = accepted.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
            }
            var replay = await CompleteFlowAsync(services, browser, newer);
            Assert.Equal(0, replay.Response.Headers.SetCookie.Count);
        }
        finally
        {
            if (replacement is not null)
                await fixture.Store.RemoveAsync(await SessionKeyFromCookieAsync(services, replacement));
        }
    }

    [Fact]
    public async Task FreshSignInRecoversAfterTheSessionCookieExpires()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var firstCompletion = await CompleteFlowAsync(services, browser, initial);
        var previousCookie = firstCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var previousKey = await SessionKeyFromCookieAsync(services, previousCookie);
        string? nextKey = null;
        try
        {
            await fixture.ExpireAsync(previousKey);

            var renewal = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            await CallbackAsync(services, events, renewal, CreateTicket().Principal);
            var nextCompletion = await CompleteFlowAsync(services, browser, renewal);
            var nextCookie = nextCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
            nextKey = await SessionKeyFromCookieAsync(services, nextCookie);
            Assert.Null(await fixture.Store.RetrieveAsync(previousKey));
            Assert.NotEqual(previousKey, nextKey);
            Assert.Equal((await BootstrapAsync(services, nextCookie)).AccountId.ToString(),
                (await fixture.Store.RetrieveAsync(nextKey))!.Principal.FindFirst("user_account_id")!.Value);
        }
        finally
        {
            await fixture.Store.RemoveAsync(previousKey);
            if (nextKey is not null) await fixture.Store.RemoveAsync(nextKey);
        }
    }

    [Fact]
    public async Task InitialSignInWithoutSessionCookiePreservesAnActiveBrowserSession()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var firstCompletion = await CompleteFlowAsync(services, browser, initial);
        var previousCookie = firstCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var previousKey = await SessionKeyFromCookieAsync(services, previousCookie);
        try
        {
            var later = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            await CallbackAsync(services, events, later, CreateTicket().Principal);
            var completion = await CompleteFlowAsync(services, browser, later);

            Assert.Equal(0, completion.Response.Headers.SetCookie.Count);
            Assert.NotNull(await fixture.Store.RetrieveAsync(previousKey));
        }
        finally { await fixture.Store.RemoveAsync(previousKey); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SignInRecoversTheActiveSessionForTheSameAccount(bool sessionCookieArrivesAtCompletion)
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var firstCompletion = await CompleteFlowAsync(services, browser, initial);
        var previousCookie = firstCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var previousKey = await SessionKeyFromCookieAsync(services, previousCookie);
        string? recoveredKey = null;
        try
        {
            var current = (await fixture.Store.RetrieveAsync(previousKey))!;
            var recovery = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            await CallbackAsync(services, events, recovery, current.Principal);
            var completion = await CompleteFlowAsync(
                services, browser, recovery, sessionCookieArrivesAtCompletion ? previousCookie : null);
            var recoveredCookie = completion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
            recoveredKey = await SessionKeyFromCookieAsync(services, recoveredCookie);
            var recovered = (await fixture.Store.RetrieveAsync(recoveredKey))!;

            Assert.NotEqual(previousKey, recoveredKey);
            Assert.Null(await fixture.Store.RetrieveAsync(previousKey));
            Assert.NotEqual(
                current.Principal.FindFirst(BrowserSignIn.FamilyClaimType)!.Value,
                recovered.Principal.FindFirst(BrowserSignIn.FamilyClaimType)!.Value);
        }
        finally
        {
            await fixture.Store.RemoveAsync(previousKey);
            if (recoveredKey is not null) await fixture.Store.RemoveAsync(recoveredKey);
        }
    }

    [Fact]
    public async Task RecoveryRejectsAnExpiredPredecessorBeforeCleanup()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var firstCompletion = await CompleteFlowAsync(services, browser, initial);
        var previousCookie = firstCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var previousKey = await SessionKeyFromCookieAsync(services, previousCookie);
        string? replacementKey = null;
        try
        {
            var current = (await fixture.Store.RetrieveAsync(previousKey))!;
            var recovery = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            await CallbackAsync(services, events, recovery, current.Principal);
            await fixture.ExpireAsync(previousKey);

            var completion = await CompleteFlowAsync(services, browser, recovery);
            if (completion.Response.Headers.SetCookie.LastOrDefault() is { } sessionCookie)
                replacementKey = await SessionKeyFromCookieAsync(
                    services, sessionCookie.Split(';', 2)[0]);
            Assert.Equal(0, completion.Response.Headers.SetCookie.Count);
        }
        finally
        {
            await fixture.Store.RemoveAsync(previousKey);
            if (replacementKey is not null) await fixture.Store.RemoveAsync(replacementKey);
        }
    }

    [Fact]
    public async Task SignInRecoversAfterExpiredSessionIsCleanedDuringTheFlow()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, initial, CreateTicket().Principal);
        var firstCompletion = await CompleteFlowAsync(services, browser, initial);
        var previousCookie = firstCompletion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var previousKey = await SessionKeyFromCookieAsync(services, previousCookie);
        string? recoveredKey = null;
        try
        {
            var current = (await fixture.Store.RetrieveAsync(previousKey))!;
            var recovery = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            await CallbackAsync(services, events, recovery, current.Principal);
            await fixture.ExpireAsync(previousKey);
            await fixture.Store.DeleteExpiredAsync(CancellationToken.None);
            var rejected = await CompleteFlowAsync(services, browser, recovery);
            Assert.Equal(0, rejected.Response.Headers.SetCookie.Count);
            var fresh = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
            var freshPrincipal = CreateTicket().Principal;
            await CallbackAsync(services, events, fresh, freshPrincipal);
            var completion = await CompleteFlowAsync(services, browser, fresh);
            var freshCookie = completion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
            recoveredKey = await SessionKeyFromCookieAsync(services, freshCookie);

            Assert.NotEqual(previousKey, recoveredKey);
            Assert.Equal(freshPrincipal.FindFirst("user_account_id")!.Value,
                (await fixture.Store.RetrieveAsync(recoveredKey))!.Principal.FindFirst("user_account_id")!.Value);
        }
        finally
        {
            await fixture.Store.RemoveAsync(previousKey);
            if (recoveredKey is not null) await fixture.Store.RemoveAsync(recoveredKey);
        }
    }

    [Fact]
    public async Task InitialCompletionRechecksActualSessionAfterCrossSiteCallback()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var initial = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        var callback = await CallbackAsync(services, events, initial, CreateTicket().Principal);
        Assert.True(callback.Result!.Handled);
        Assert.Equal(0, callback.Response.Headers.SetCookie.Count);
        var current = CreateTicket();
        var cookie = await IssueCookieAsync(services, current.Principal);
        var currentKey = current.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
        try
        {
            var completion = await CompleteFlowAsync(services, browser, initial, cookie);
            Assert.Equal(0, completion.Response.Headers.SetCookie.Count);
            Assert.NotNull(await fixture.Store.RetrieveAsync(currentKey));
            var wrongBrowser = await CompleteFlowAsync(services, "devices_flow=" + BrowserSignIn.NewId(), initial);
            Assert.Equal(0, wrongBrowser.Response.Headers.SetCookie.Count);
        }
        finally { await fixture.Store.RemoveAsync(currentKey); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StalePopupCannotReplaceANewerAccountEvenWhenCallbackOmitsCookies(bool alreadyStaged)
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var previous = CreateTicket();
        await IssueCookieAsync(services, previous.Principal);
        var previousKey = previous.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
        var requestId = BrowserSignIn.NewId();
        var popup = await BeginFlowAsync(services, events, browser, previous.Principal, requestId);
        if (alreadyStaged)
            Assert.True((await CallbackAsync(services, events, popup, previous.Principal)).Result!.Handled);
        await fixture.Store.RemoveAsync(previousKey);
        var next = CreateTicket();
        var login = await BeginFlowAsync(services, events, browser, new ClaimsPrincipal());
        await CallbackAsync(services, events, login, next.Principal);
        var accepted = await CompleteFlowAsync(services, browser, login);
        var nextCookie = accepted.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var nextKey = await SessionKeyFromCookieAsync(services, nextCookie);
        try
        {
            var stale = await CallbackAsync(services, events, popup, previous.Principal);
            Assert.NotNull(stale.Result?.Failure);
            Assert.Equal(0, stale.Response.Headers.SetCookie.Count);
            using var scope = services.CreateScope();
            var poll = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
            poll.Request.Headers.Cookie = nextCookie + "; " + browser;
            poll.User = (await poll.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Principal!;
            poll.Request.Headers["X-CSRF"] = "1";
            poll.Request.Headers[SpaSessionBinding.HeaderName] = poll.User.FindFirst(SpaSessionBinding.ClaimType)!.Value;
            var result = Assert.IsType<Ok<HostedMfaPopupStatus>>(await HostedMfaPopup.PollAsync(poll, new(requestId)));
            Assert.Equal("failed", result.Value!.Status);
            Assert.Equal(0, poll.Response.Headers.SetCookie.Count);
            Assert.NotNull(await fixture.Store.RetrieveAsync(nextKey));
            Assert.Equal(next.Principal.FindFirst("user_account_id")!.Value,
                (await BootstrapAsync(services, nextCookie)).AccountId.ToString());
        }
        finally { await fixture.Store.RemoveAsync(nextKey); }
    }

    [Fact]
    public async Task PopupPollingRequiresTheRequestingSessionEvenWithinTheSameAccount()
    {
        var fixture = new TicketFixture();
        using var services = FlowServices(fixture);
        var events = FlowEvents(services);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var previous = CreateTicket();
        var key = await fixture.Store.StoreAsync(previous);
        var requestId = BrowserSignIn.NewId();
        var popup = await BeginFlowAsync(services, events, browser, previous.Principal, requestId);
        await CallbackAsync(services, events, popup, previous.Principal);
        var other = CreateTicket();
        other = new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(
            previous.Principal.Claims.Where(claim => claim.Type != PostgresTicketStore.SessionKeyClaimType &&
                claim.Type != SpaSessionBinding.ClaimType), "cookie")), other.Properties, "cookie");
        var otherKey = await fixture.Store.StoreAsync(other);
        try
        {
            Assert.Null(await fixture.Store.FindGenerationAsync(
                popup.Items[BrowserSignIn.BrowserItem]!, requestId, other.Principal, CancellationToken.None));
            Assert.NotNull(await fixture.Store.FindGenerationAsync(
                popup.Items[BrowserSignIn.BrowserItem]!, requestId, previous.Principal, CancellationToken.None));
            Assert.NotNull(await fixture.Store.RetrieveAsync(key));
            Assert.NotNull(await fixture.Store.RetrieveAsync(otherKey));
        }
        finally
        {
            await fixture.Store.RemoveAsync(key);
            await fixture.Store.RemoveAsync(otherKey);
        }
    }

    [Theory]
    [InlineData(false, false, false, false)]
    [InlineData(true, false, false, false)]
    [InlineData(false, true, false, false)]
    [InlineData(true, true, false, false)]
    [InlineData(false, true, true, false)]
    [InlineData(false, false, false, true)]
    [InlineData(false, true, false, true)]
    public async Task ValidatedSignInOnlyReplacesItsActiveSameAccountPredecessor(
        bool differentAccount, bool crossSitePost, bool expired, bool popup)
    {
        var fixture = new TicketFixture();
        using var services = new ServiceCollection().AddLogging().AddHttpClient()
            .AddSingleton<IDataProtectionProvider>(fixture.Protection)
            .AddSingleton(fixture.Store)
            .AddSingleton<IBrowserSignInStore>(fixture.Store)
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options => options.SessionStore = fixture.Store)
            .Services.BuildServiceProvider();
        var previous = CreateTicket();
        var cookie = await IssueCookieAsync(services, previous.Principal);
        var previousKey = previous.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
        var previousBinding = previous.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value;
        var browserCookie = "devices_flow=" + BrowserSignIn.NewId();
        var incoming = differentAccount ? CreateTicket() : new AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", previous.Principal.FindFirst("user_account_id")!.Value),
                 new Claim("sub", previous.Principal.FindFirst("sub")!.Value)],
                "oidc")), CreateTicket().Properties, "oidc");
        incoming.Properties.UpdateTokenValue("refresh_token", "new-signin-refresh");
        if (popup)
        {
            incoming.Properties.Items[HostedMfaPopup.RequestItem] = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
            incoming.Properties.Items[HostedMfaPopup.OriginItem] = "https://gateway.example";
        }
        string? newKey = null;
        try
        {
            using var scope = services.CreateScope();
            var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
            context.Request.Headers.Cookie = cookie + "; " + browserCookie;
            context.User = (await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Principal!;
            var configuration = new ConfigurationManager();
            configuration["Security:Audience"] = "https://api.example.test";
            var events = new Auth0OidcEvents(services.GetRequiredService<IHttpClientFactory>(),
                configuration, NullLogger<Auth0OidcEvents>.Instance);
            var scheme = new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler));
            var options = new OpenIdConnectOptions();
            BffCookieConfiguration.ConfigureOpenIdConnectCookies(options, !crossSitePost);
            await events.RedirectToIdentityProvider(new RedirectContext(
                context, scheme, options, incoming.Properties)
            {
                ProtocolMessage = new Microsoft.IdentityModel.Protocols.OpenIdConnect.OpenIdConnectMessage()
            });
            var format = new PropertiesDataFormat(fixture.Protection.CreateProtector("test.oidc.state"));
            var callbackProperties = format.Unprotect(format.Protect(incoming.Properties))!;
            var overlappingProperties = format.Unprotect(format.Protect(incoming.Properties))!;
            using var callbackScope = services.CreateScope();
            var callback = new DefaultHttpContext { RequestServices = callbackScope.ServiceProvider };
            callback.Response.Body = new MemoryStream();
            callback.Request.Headers.Cookie = crossSitePost ? browserCookie : cookie + "; " + browserCookie;
            callback.Request.Method = crossSitePost ? "POST" : "GET";
            var callbackTicket = new AuthenticationTicket(incoming.Principal, callbackProperties, "oidc");
            if (expired) await fixture.ExpireAsync(previousKey);
            var received = new TicketReceivedContext(callback, scheme, options, callbackTicket);
            await events.TicketReceived(received);
            if (differentAccount)
            {
                Assert.NotNull(received.Result?.Failure);
                Assert.Equal(0, callback.Response.Headers.SetCookie.Count);
                Assert.Null(incoming.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType));
                Assert.NotNull(await fixture.Store.RetrieveAsync(previousKey));
                return;
            }
            if (popup)
            {
                Assert.True(received.Result!.Handled);
                var html = System.Text.Encoding.UTF8.GetString(((MemoryStream)callback.Response.Body).ToArray());
                Assert.DoesNotContain("postMessage", html);
                Assert.Equal(0, callback.Response.Headers.SetCookie.Count);
                Assert.NotNull(await fixture.Store.RetrieveAsync(previousKey));
                using var pollScope = services.CreateScope();
                var poll = new DefaultHttpContext { RequestServices = pollScope.ServiceProvider };
                poll.Request.Headers.Cookie = cookie + "; " + browserCookie;
                poll.User = (await poll.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Principal!;
                poll.Request.Headers["X-CSRF"] = "1";
                poll.Request.Headers[SpaSessionBinding.HeaderName] = previousBinding;
                var result = Assert.IsType<Ok<HostedMfaPopupStatus>>(await HostedMfaPopup.PollAsync(poll,
                    new HostedMfaPopupRequest(incoming.Properties.Items[HostedMfaPopup.RequestItem]!)));
                Assert.Equal("completed", result.Value!.Status);
                callback = poll;
                Assert.True(poll.Response.Headers.SetCookie.Count > 0);
                var polledKey = await SessionKeyFromCookieAsync(services, poll.Response.Headers.SetCookie.Last()!.Split(';', 2)[0]);
                incoming = (await fixture.Store.RetrieveAsync(polledKey))!;
            }
            else
            {
                Assert.True(received.Result!.Handled);
                Assert.Equal(0, callback.Response.Headers.SetCookie.Count);
                using var finishScope = services.CreateScope();
                var finish = new DefaultHttpContext { RequestServices = finishScope.ServiceProvider };
                finish.Request.Headers.Cookie = cookie + "; " + browserCookie;
                finish.User = (await finish.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Principal
                    ?? new ClaimsPrincipal();
                var result = Assert.IsType<RedirectHttpResult>(await BrowserSignIn.CompleteAsync(finish,
                    callbackProperties.Items[BrowserSignIn.GenerationItem]));
                if (expired)
                {
                    Assert.Contains("/auth/sign-in-failed", result.Url);
                    Assert.Equal(0, finish.Response.Headers.SetCookie.Count);
                    return;
                }
                Assert.DoesNotContain("/auth/sign-in-failed", result.Url);
                callback = finish;
                var completedKey = await SessionKeyFromCookieAsync(services, finish.Response.Headers.SetCookie.Last()!.Split(';', 2)[0]);
                incoming = (await fixture.Store.RetrieveAsync(completedKey))!;
            }

            newKey = incoming.Principal.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
            Assert.NotEqual(previousKey, newKey);
            Assert.Null(await fixture.Store.RetrieveAsync(previousKey));
            var persisted = (await fixture.Store.RetrieveAsync(newKey))!;
            Assert.Equal(incoming.Principal.FindFirst("user_account_id")!.Value,
                persisted.Principal.FindFirst("user_account_id")!.Value);
            Assert.NotEqual(previousBinding, persisted.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value);
            Assert.Equal("new-signin-refresh", persisted.Properties.GetTokenValue("refresh_token"));
            var replacementCookie = callback.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
            var bound = await BootstrapAsync(services, replacementCookie);
            Assert.Equal(persisted.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value, bound.ExpectedSession);

            using var overlappingScope = services.CreateScope();
            var overlapping = new DefaultHttpContext { RequestServices = overlappingScope.ServiceProvider };
            overlapping.Request.Method = crossSitePost ? "POST" : "GET";
            overlapping.Request.Headers.Cookie = crossSitePost ? browserCookie : replacementCookie + "; " + browserCookie;
            var overlappingEvent = new TicketReceivedContext(overlapping, scheme, options,
                new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim("user_account_id", previous.Principal.FindFirst("user_account_id")!.Value),
                     new Claim("sub", previous.Principal.FindFirst("sub")!.Value)], "oidc")),
                    overlappingProperties, "oidc"));
            await events.TicketReceived(overlappingEvent);
            Assert.NotNull(overlappingEvent.Result?.Failure);
            Assert.Equal(0, overlapping.Response.Headers.SetCookie.Count);
            Assert.NotNull(await fixture.Store.RetrieveAsync(newKey));
            Assert.Equal(bound, await BootstrapAsync(services, replacementCookie));
        }
        finally
        {
            await fixture.Store.RemoveAsync(previousKey);
            if (newKey is not null) await fixture.Store.RemoveAsync(newKey);
        }
    }

    [Fact]
    public async Task ConcurrentCallbacksCanOnlyConsumeThePredecessorOnce()
    {
        var fixture = new TicketFixture();
        using var services = new ServiceCollection().AddLogging().AddHttpClient()
            .AddSingleton<IDataProtectionProvider>(fixture.Protection)
            .AddSingleton(fixture.Store)
            .AddSingleton<IBrowserSignInStore>(fixture.Store)
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options => options.SessionStore = fixture.Store)
            .Services.BuildServiceProvider();
        var previous = CreateTicket();
        var key = await fixture.Store.StoreAsync(previous);
        var browserCookie = "devices_flow=" + BrowserSignIn.NewId();
        try
        {
            var configuration = new ConfigurationManager();
            configuration["Security:Audience"] = "https://api.example.test";
            var events = new Auth0OidcEvents(services.GetRequiredService<IHttpClientFactory>(),
                configuration, NullLogger<Auth0OidcEvents>.Instance);
            var scheme = new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler));
            var properties = new AuthenticationProperties();
            var start = new DefaultHttpContext { User = previous.Principal, RequestServices = services };
            start.Request.Headers.Cookie = browserCookie;
            await events.RedirectToIdentityProvider(new RedirectContext(
                start, scheme, new(), properties)
            {
                ProtocolMessage = new Microsoft.IdentityModel.Protocols.OpenIdConnect.OpenIdConnectMessage()
            });
            async Task<TicketReceivedContext> Callback()
            {
                using var scope = services.CreateScope();
                var http = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
                http.Request.Headers.Cookie = browserCookie;
                var principal = new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim("sub", previous.Principal.FindFirst("sub")!.Value),
                     new Claim("user_account_id", previous.Principal.FindFirst("user_account_id")!.Value)], "oidc"));
                var received = new TicketReceivedContext(http, scheme, new(),
                    new AuthenticationTicket(principal,
                        new AuthenticationProperties(new Dictionary<string, string?>(properties.Items)), "oidc"));
                await events.TicketReceived(received);
                return received;
            }

            var callbacks = await Task.WhenAll(Callback(), Callback());

            Assert.Single(callbacks, callback => callback.Result?.Handled == true);
            Assert.Single(callbacks, callback => callback.Result?.Failure is not null);
            Assert.NotNull(await fixture.Store.RetrieveAsync(key));
            async Task<DefaultHttpContext> Complete()
            {
                using var scope = services.CreateScope();
                var http = new DefaultHttpContext { RequestServices = scope.ServiceProvider, User = previous.Principal };
                http.Request.Headers.Cookie = browserCookie;
                await BrowserSignIn.CompleteAsync(http, properties.Items[BrowserSignIn.GenerationItem]);
                return http;
            }
            var completions = await Task.WhenAll(Complete(), Complete());
            Assert.Single(completions, completion => completion.Response.Headers.SetCookie.Count > 0);
            var successful = completions.Single(completion => completion.Response.Headers.SetCookie.Count > 0);
            await fixture.Store.RemoveAsync(await SessionKeyFromCookieAsync(services,
                successful.Response.Headers.SetCookie.Last()!.Split(';', 2)[0]));
            Assert.Null(await fixture.Store.RetrieveAsync(key));
            Assert.All(callbacks.Where(callback => callback.Result?.Failure is not null),
                callback => Assert.Equal(0, callback.Response.Headers.SetCookie.Count));
        }
        finally
        {
            await fixture.Store.RemoveAsync(key);
        }
    }

    [Fact]
    public async Task BoundCookieRequestsMigrateMissingRequestContextOnceAndShareItConcurrently()
    {
        var fixture = new TicketFixture();
        var ticket = CreateTicket();
        using var flowServices = FlowServices(fixture);
        var browser = "devices_flow=" + BrowserSignIn.NewId();
        var properties = await BeginFlowAsync(flowServices, FlowEvents(flowServices), browser, new ClaimsPrincipal());
        properties.StoreTokens(ticket.Properties.GetTokens());
        await CallbackAsync(flowServices, FlowEvents(flowServices), properties, ticket.Principal);
        var completion = await CompleteFlowAsync(flowServices, browser, properties);
        var sessionCookie = completion.Response.Headers.SetCookie.Last()!.Split(';', 2)[0];
        var cookieKey = await SessionKeyFromCookieAsync(flowServices, sessionCookie);
        var cookie = sessionCookie + "; " + browser;
        using var services = new ServiceCollection().AddLogging()
            .AddSingleton<IDataProtectionProvider>(fixture.Protection)
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options =>
            {
                options.SessionStore = fixture.Store;
                options.Events = new BffCookieEvents(new StoredRefreshService(fixture.Store), fixture.Store);
            })
            .Services.BuildServiceProvider();

        try
        {
            await fixture.RemoveBindingAsync(cookieKey);
            var contexts = await Task.WhenAll(Enumerable.Range(0, 6)
                .Select(_ => BootstrapAsync(services, cookie)));
            Assert.All(contexts, context => Assert.Equal(contexts[0], context));
            var next = await BootstrapAsync(services, cookie);
            Assert.Equal(contexts[0], next);
            var persisted = await fixture.ReadPersistedAsync(cookieKey);
            Assert.Equal(contexts[0].ExpectedSession,
                persisted.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value);
            Assert.Equal("original-refresh", persisted.Properties.GetTokenValue("refresh_token"));
        }
        finally
        {
            await fixture.Store.RemoveAsync(cookieKey);
        }
    }

    [Fact]
    public async Task NewTicketsHaveStableDistinctContextsAndRenewalPreservesRotatedTokens()
    {
        var fixture = new TicketFixture();
        var ticket = CreateTicket();
        var key = await fixture.Store.StoreAsync(ticket);
        var otherKey = await fixture.Store.StoreAsync(CreateTicket());
        try
        {
            var persisted = await fixture.ReadPersistedAsync(key);
            var binding = persisted.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value;
            Assert.NotEqual(binding,
                (await fixture.ReadPersistedAsync(otherKey)).Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value);
            var stale = (await fixture.Store.RetrieveAsync(key))!;
            Assert.True(await fixture.Store.RefreshSessionAsync(key, new AuthenticationProperties(), (properties, _) =>
            {
                properties.UpdateTokenValue("refresh_token", "rotated-refresh");
                return Task.FromResult(true);
            }, CancellationToken.None));
            stale.Properties.IssuedUtc = stale.Properties.IssuedUtc!.Value.AddMinutes(1);
            stale.Properties.ExpiresUtc = stale.Properties.ExpiresUtc!.Value.AddHours(1);
            await fixture.Store.RenewAsync(key, stale);
            var renewed = (await fixture.Store.RetrieveAsync(key))!;
            Assert.Equal(binding, renewed.Principal.FindFirst(SpaSessionBinding.ClaimType)!.Value);
            Assert.Equal("rotated-refresh", renewed.Properties.GetTokenValue("refresh_token"));
        }
        finally
        {
            await fixture.Store.RemoveAsync(key);
            await fixture.Store.RemoveAsync(otherKey);
        }
    }

    [Fact]
    public async Task MigrationAndRefreshPreserveTheLatestTicketWithoutRevivingRevokedSession()
    {
        var fixture = new TicketFixture();
        var key = await fixture.Store.StoreAsync(CreateTicket());
        try
        {
            var stale = (await fixture.Store.RetrieveAsync(key))!;
            await fixture.RemoveBindingAsync(key);
            var refreshEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseRefresh = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var refresh = fixture.Store.RefreshSessionAsync(key, new AuthenticationProperties(), async (properties, _) =>
            {
                refreshEntered.SetResult();
                await releaseRefresh.Task;
                properties.UpdateTokenValue("refresh_token", "rotated-during-migration");
                return true;
            }, CancellationToken.None);
            await refreshEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var migration = fixture.Store.RetrieveAsync(key);
            releaseRefresh.SetResult();
            Assert.True(await refresh);
            var migrated = (await migration)!;
            Assert.Equal("rotated-during-migration", migrated.Properties.GetTokenValue("refresh_token"));
            Assert.NotNull(migrated.Principal.FindFirst(SpaSessionBinding.ClaimType));
            await fixture.Store.RemoveAsync(key);
            await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Store.RenewAsync(key, stale));
            Assert.Null(await fixture.Store.RetrieveAsync(key));
        }
        finally
        {
            await fixture.Store.RemoveAsync(key);
        }
    }

    [Fact]
    public async Task ExpiredLegacyTicketCannotBeMigratedOrRevived()
    {
        var fixture = new TicketFixture();
        var ticket = CreateTicket();
        ticket.Properties.ExpiresUtc = DateTimeOffset.UnixEpoch;
        var key = await fixture.Store.StoreAsync(ticket);
        try
        {
            await fixture.RemoveBindingAsync(key);

            Assert.Null(await fixture.Store.RetrieveAsync(key));
            ticket.Properties.ExpiresUtc = DateTimeOffset.UtcNow.AddHours(8);
            await Assert.ThrowsAsync<InvalidOperationException>(() => fixture.Store.RenewAsync(key, ticket));
            Assert.False(await fixture.Store.RefreshSessionAsync(
                key, ticket.Properties, (_, _) => Task.FromResult(true), CancellationToken.None));
            Assert.Null(await fixture.Store.RetrieveAsync(key));
        }
        finally
        {
            await fixture.Store.RemoveAsync(key);
        }
    }

    private static AuthenticationTicket CreateTicket()
    {
        var accountId = Guid.NewGuid().ToString();
        var properties = new AuthenticationProperties
        {
            IssuedUtc = DateTimeOffset.UtcNow,
            ExpiresUtc = DateTimeOffset.UtcNow.AddHours(8)
        };
        properties.StoreTokens([new AuthenticationToken { Name = "refresh_token", Value = "original-refresh" }]);
        return new AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", accountId), new Claim("sub", "auth0|" + accountId)],
                CookieAuthenticationDefaults.AuthenticationScheme)),
            properties, CookieAuthenticationDefaults.AuthenticationScheme);
    }

    private static ServiceProvider FlowServices(TicketFixture fixture) =>
        new ServiceCollection().AddLogging().AddHttpClient()
            .AddSingleton<IDataProtectionProvider>(fixture.Protection)
            .AddSingleton<IBrowserSignInStore>(fixture.Store)
            .AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options => options.SessionStore = fixture.Store).Services.BuildServiceProvider();

    private static Auth0OidcEvents FlowEvents(ServiceProvider services)
    {
        var configuration = new ConfigurationManager();
        configuration["Security:Audience"] = "https://api.example.test";
        return new Auth0OidcEvents(services.GetRequiredService<IHttpClientFactory>(), configuration,
            NullLogger<Auth0OidcEvents>.Instance);
    }

    private static async Task<AuthenticationProperties> BeginFlowAsync(
        ServiceProvider services, Auth0OidcEvents events, string browser, ClaimsPrincipal user, string? requestId = null)
    {
        var context = new DefaultHttpContext { RequestServices = services, User = user };
        context.Request.Headers.Cookie = browser;
        var properties = new AuthenticationProperties { RedirectUri = "/" };
        if (requestId is not null)
        {
            properties.Items[HostedMfaPopup.RequestItem] = requestId;
            properties.Items[HostedMfaPopup.OriginItem] = "https://gateway.example";
        }
        await events.RedirectToIdentityProvider(new RedirectContext(context,
            new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler)), new(), properties)
        {
            ProtocolMessage = new Microsoft.IdentityModel.Protocols.OpenIdConnect.OpenIdConnectMessage()
        });
        return properties;
    }

    private static async Task<TicketReceivedContext> CallbackAsync(
        ServiceProvider services, Auth0OidcEvents events, AuthenticationProperties properties, ClaimsPrincipal principal,
        string returnUri = "/")
    {
        var http = new DefaultHttpContext { RequestServices = services };
        http.Response.Body = new MemoryStream();
        http.Request.Method = "POST";
        var callback = new TicketReceivedContext(http,
            new AuthenticationScheme("oidc", null, typeof(OpenIdConnectHandler)), new(),
            new AuthenticationTicket(principal, properties.Clone(), "oidc"))
        { ReturnUri = returnUri };
        await events.TicketReceived(callback);
        return callback;
    }

    private static async Task<DefaultHttpContext> CompleteFlowAsync(
        ServiceProvider services, string browser, AuthenticationProperties properties, string? cookie = null)
    {
        using var scope = services.CreateScope();
        var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
        context.Request.Headers.Cookie = cookie is null ? browser : cookie + "; " + browser;
        context.User = (await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme)).Principal
            ?? new ClaimsPrincipal();
        await BrowserSignIn.CompleteAsync(context, properties.Items[BrowserSignIn.GenerationItem]);
        return context;
    }

    private static async Task<string> IssueCookieAsync(ServiceProvider services, ClaimsPrincipal principal)
    {
        using var scope = services.CreateScope();
        var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
        await context.SignInAsync(CookieAuthenticationDefaults.AuthenticationScheme, principal, CreateTicket().Properties);
        return context.Response.Headers.SetCookie.Single()!.Split(';', 2)[0];
    }

    private static async Task<SpaSessionContextResponse> BootstrapAsync(ServiceProvider services, string cookie)
    {
        using var scope = services.CreateScope();
        var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
        context.Request.Headers.Cookie = cookie;
        context.Request.Path = "/auth/session-context";
        var authentication = await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        Assert.True(authentication.Succeeded);
        context.User = authentication.Principal!;
        var response = Assert.IsType<Ok<SpaSessionContextResponse>>(
            SpaSessionBindingEndpoints.GetSessionContext(context));
        return response.Value!;
    }

    private static async Task<string> SessionKeyFromCookieAsync(ServiceProvider services, string cookie)
    {
        using var scope = services.CreateScope();
        var context = new DefaultHttpContext { RequestServices = scope.ServiceProvider };
        context.Request.Headers.Cookie = cookie;
        var auth = await context.AuthenticateAsync(CookieAuthenticationDefaults.AuthenticationScheme);
        Assert.True(auth.Succeeded);
        return auth.Principal!.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
    }

    private sealed class StoredRefreshService(PostgresTicketStore store) : ITokenRefreshService
    {
        public Task<bool> RefreshIfNeededAsync(
            string sessionKey, AuthenticationProperties properties, CancellationToken cancellationToken) =>
            store.RefreshSessionAsync(sessionKey, properties, (_, _) => Task.FromResult(true), cancellationToken);
    }

    private sealed class TicketFixture
    {
        private readonly string connectionString = SpaSessionTestDatabase.ReadConnectionString(
            "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app");
        public EphemeralDataProtectionProvider Protection { get; } = new();
        public PostgresTicketStore Store { get; }

        public TicketFixture()
        {
            Store = Reopen();
        }

        public PostgresTicketStore Reopen()
        {
            var configuration = new ConfigurationManager();
            configuration["ConnectionStrings:Gateway"] = connectionString;
            configuration["ConnectionStrings:GatewayMigrations"] = SpaSessionTestDatabase.ReadConnectionString(
                "DEVICES_GATEWAY_MIGRATION_TEST_CONNECTION_STRING", "gateway_migrator");
            return new PostgresTicketStore(configuration, Protection);
        }

        public async Task RemoveBindingAsync(string key)
        {
            var ticket = await ReadPersistedAsync(key);
            foreach (var identity in ticket.Principal.Identities)
                foreach (var claim in identity.FindAll(SpaSessionBinding.ClaimType).ToArray())
                    identity.RemoveClaim(claim);
            var encrypted = Protection.CreateProtector("Devices.Gateway.SessionTicket.v1")
                .Protect(TicketSerializer.Default.Serialize(ticket));
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(
                "UPDATE gateway.session_ticket SET ticket = @ticket WHERE session_key = @key", connection);
            command.Parameters.AddWithValue("key", key);
            command.Parameters.AddWithValue("ticket", encrypted);
            Assert.Equal(1, await command.ExecuteNonQueryAsync());
        }

        public async Task ExpireAsync(string key)
        {
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(
                "UPDATE gateway.session_ticket SET expires_at = @expiry WHERE session_key = @key", connection);
            command.Parameters.AddWithValue("expiry", DateTimeOffset.UnixEpoch);
            command.Parameters.AddWithValue("key", key);
            Assert.Equal(1, await command.ExecuteNonQueryAsync());
        }

        public async Task<AuthenticationTicket> ReadPersistedAsync(string key)
        {
            await using var connection = new NpgsqlConnection(connectionString);
            await connection.OpenAsync();
            await using var command = new NpgsqlCommand(
                "SELECT ticket FROM gateway.session_ticket WHERE session_key = @key", connection);
            command.Parameters.AddWithValue("key", key);
            var encrypted = Assert.IsType<byte[]>(await command.ExecuteScalarAsync());
            return TicketSerializer.Default.Deserialize(
                Protection.CreateProtector("Devices.Gateway.SessionTicket.v1").Unprotect(encrypted))!;
        }

    }
}
