using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using Devices.Gateway.Persistence;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OpenIdConnect;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

[Collection("SPA gateway PostgreSQL tickets")]
public sealed class BrowserSessionHttpPostgresTests
{
    [Fact]
    public async Task FailedRefreshRevokesOnlyTheCurrentTicketAndAllowsFreshSignIn()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        host.FailNextRefresh = true;
        var rejected = await host.SendAsync("/me", browser + "; " + initial.Cookie);
        Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
        Assert.Equal(1, host.RefreshRequests);
        Assert.False(rejected.Headers.Contains("Set-Cookie"));
        Assert.Null(await host.Store.RetrieveAsync(old.Key));
        var fresh = await host.LoginAsync(browser + "; " + initial.Cookie);
        var current = await host.IdentityAsync(browser + "; " + fresh.Cookie);
        Assert.NotEqual(old.Family, current.Family);
        await host.Store.RevokeFailedRefreshAsync(
            browser.Split('=')[1], old.Key, Guid.Parse(old.Family), CancellationToken.None);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + fresh.Cookie)).StatusCode);
    }

    [Fact]
    public async Task DelayedFailedRefreshCannotRevokeAReplacement()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        host.HoldNextRefresh = true;
        var failed = host.SendAsync("/me", browser + "; " + initial.Cookie);
        await host.RefreshStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var popup = await host.BeginAsync(browser + "; " + initial.Cookie, popup: true);
        await host.CallbackAsync(popup, old.Account);
        var replacement = await host.PollAsync(popup, browser + "; " + initial.Cookie, old.Binding);
        Assert.Contains("completed", await replacement.Content.ReadAsStringAsync());
        var successor = Cookie(replacement, "devices_session");
        host.ReleaseRefresh.TrySetResult();
        Assert.Equal(HttpStatusCode.Unauthorized, (await failed).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + successor)).StatusCode);
    }

    [Fact]
    public async Task DelayedFailedRefreshCannotRevokeRecoveredSession()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        host.HoldNextRefresh = true;
        var failed = host.SendAsync("/me", browser + "; " + initial.Cookie);
        await host.RefreshStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));

        var recovery = await host.BeginAsync(browser);
        await host.CallbackAsync(recovery, old.Account);
        var completion = await host.SendAsync("/complete?flow=" + recovery.Generation, browser);
        var successor = Cookie(completion, "devices_session");
        var recovered = await host.IdentityAsync(browser + "; " + successor);
        Assert.NotEqual(old.Key, recovered.Key);
        Assert.NotEqual(old.Family, recovered.Family);

        host.ReleaseRefresh.TrySetResult();
        Assert.Equal(HttpStatusCode.Unauthorized, (await failed).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + successor)).StatusCode);
    }

    [Fact]
    public async Task RecoveryCannotRestoreAnExplicitlyRevokedSession()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var recovery = await host.BeginAsync(browser);
        await host.CallbackAsync(recovery, old.Account);
        Assert.Equal(1, await host.Store.RevokeUserSessionsAsync(old.Account, CancellationToken.None));

        var completion = await host.SendAsync("/complete?flow=" + recovery.Generation, browser);
        Assert.Equal(HttpStatusCode.Redirect, completion.StatusCode);
        Assert.False(completion.Headers.Contains("Set-Cookie"));
        Assert.Null(await host.Store.RetrieveAsync(old.Key));
    }

    [Fact]
    public async Task DelayedLogoutCannotRevokeOrReplayARecoveredSession()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var logout = host.SendAsync("/logout", browser + "; " + initial.Cookie, post: true);
        await host.LogoutAuthenticated.Task.WaitAsync(TimeSpan.FromSeconds(15));

        var recovery = await host.BeginAsync(browser);
        await host.CallbackAsync(recovery, old.Account);
        var completion = await host.SendAsync("/complete?flow=" + recovery.Generation, browser);
        var successor = Cookie(completion, "devices_session");
        var recovered = await host.IdentityAsync(browser + "; " + successor);
        Assert.NotEqual(old.Key, recovered.Key);
        Assert.NotEqual(old.Family, recovered.Family);
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await host.SendAsync("/me", browser + "; " + initial.Cookie)).StatusCode);

        host.ReleaseLogout.TrySetResult();
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await logout).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + successor)).StatusCode);
    }

    [Fact]
    public async Task InFlightMutationDoesNotEmitARevokedSlidingRenewalAfterReplacement()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var mutation = host.SendAsync("/held-mutation", browser + "; " + initial.Cookie, post: true);
        await host.MutationAuthenticated.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var popup = await host.BeginAsync(browser + "; " + initial.Cookie, popup: true);
        await host.CallbackAsync(popup, old.Account);
        var replacement = await host.PollAsync(popup, browser + "; " + initial.Cookie, old.Binding);
        Assert.Contains("completed", await replacement.Content.ReadAsStringAsync());
        var successor = Cookie(replacement, "devices_session");
        host.ReleaseMutation.TrySetResult();
        var result = await mutation;
        Assert.Equal(HttpStatusCode.OK, result.StatusCode);
        Assert.Equal("committed", await result.Content.ReadAsStringAsync());
        Assert.False(result.Headers.Contains("Set-Cookie"));
        await using var connection = await host.OpenAsync();
        await using var committed = new NpgsqlCommand("""
            SELECT expires_at = '2099-01-01'::timestamptz FROM gateway.browser_session WHERE browser_key = @browser
            """, connection);
        committed.Parameters.AddWithValue("browser", browser.Split('=')[1]);
        Assert.Equal(true, await committed.ExecuteScalarAsync());
        Assert.Null(await host.Store.RetrieveAsync(old.Key));
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + successor)).StatusCode);
    }

    [Fact]
    public async Task SourceLimiterUsesConnectionPeerRatherThanForwardedHeaders()
    {
        await using var host = await Harness.StartAsync();
        for (var i = 0; i < 60; i++)
        {
            var response = await host.SendAsync("/limited", forwarded: $"192.0.2.{i}");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        Assert.Equal(HttpStatusCode.TooManyRequests,
            (await host.SendAsync("/limited", forwarded: "198.51.100.1")).StatusCode);
    }

    [Fact]
    public async Task IngressModeDoesNotApplySharedPeerLimit()
    {
        await using var host = await Harness.StartAsync(admissionMode: "Ingress");
        for (var i = 0; i < 65; i++)
            Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/limited")).StatusCode);
    }

    [Fact]
    public async Task ReversedFirstVisitResponsesCannotAuthenticateAccountAWithBrowserB()
    {
        await using var host = await Harness.StartAsync();
        // Two requests leave without cookies; apply the browser-cookie responses in A, B order.
        var firstVisits = await Task.WhenAll(host.SendAsync("/browser"), host.SendAsync("/browser"));
        var browserA = Cookie(firstVisits[0], "devices_flow");
        var browserB = Cookie(firstVisits[1], "devices_flow");
        Assert.NotEqual(browserA, browserB);
        var flowA = await host.BeginAsync(browserA);
        await host.CallbackAsync(flowA, Guid.NewGuid());
        var delayedA = host.SendAsync("/complete?hold=1&flow=" + flowA.Generation, browserA);
        await host.CompletionCommitted.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var b = await host.LoginAsync(browserB);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browserB + "; " + b.Cookie)).StatusCode);
        host.ReleaseCompletion.TrySetResult();
        var responseA = await delayedA;
        var cookieA = Cookie(responseA, "devices_session");
        Assert.DoesNotContain(responseA.Headers.GetValues("Set-Cookie"),
            value => value.StartsWith("devices_flow=", StringComparison.Ordinal));
        // Delayed A completion overwrites only the session cookie, never the browser cookie.
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await host.SendAsync("/me", browserB + "; " + cookieA)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await host.SendAsync("/me", cookieA)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browserA + "; " + cookieA)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browserB + "; " + b.Cookie)).StatusCode);
    }

    [Fact]
    public async Task SameBrowserRejectsEvenAnUnrevokedKeyThatIsNotThePersistentCurrentKey()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var login = await host.LoginAsync(browser);
        var detached = await host.SendAsync("/detached", browser);
        var staleCookie = Cookie(detached, "devices_session");
        var staleKey = await detached.Content.ReadAsStringAsync();
        Assert.NotNull(await host.Store.RetrieveAsync(staleKey));
        Assert.Equal(HttpStatusCode.Unauthorized, (await host.SendAsync("/me", browser + "; " + staleCookie)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + login.Cookie)).StatusCode);
    }

    [Fact]
    public async Task LegacyUnboundTicketsFailClosedRatherThanAdoptingAnArbitraryBrowser()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var legacy = await host.SendAsync("/detached?legacy=1", browser);
        var cookie = Cookie(legacy, "devices_session");
        Assert.NotNull(await host.Store.RetrieveAsync(await legacy.Content.ReadAsStringAsync()));
        Assert.Equal(HttpStatusCode.Unauthorized, (await host.SendAsync("/me", browser + "; " + cookie)).StatusCode);
    }

    [Fact]
    public async Task RealHandlerReplacesItsCachedPredecessorWithThePrePersistedKey()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var old = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var popup = await host.BeginAsync(browser + "; " + initial.Cookie, popup: true);
        await host.CallbackAsync(popup, old.Account);
        var completed = await host.PollAsync(popup, browser + "; " + initial.Cookie, old.Binding);
        Assert.True(completed.StatusCode == HttpStatusCode.OK, await completed.Content.ReadAsStringAsync());
        Assert.Contains("completed", await completed.Content.ReadAsStringAsync());
        var replacement = Cookie(completed, "devices_session");
        Assert.NotEqual(initial.Cookie, replacement);
        Assert.DoesNotContain(completed.Headers.GetValues("Set-Cookie"),
            value => value.StartsWith("devices_flow=", StringComparison.Ordinal));
        var current = await host.IdentityAsync(browser + "; " + replacement);
        Assert.Equal(old.Account, current.Account);
        Assert.NotEqual(old.Key, current.Key);
        Assert.Equal(old.Family, current.Family);
        Assert.NotEqual(old.Binding, current.Binding);
        Assert.Null(await host.Store.RetrieveAsync(old.Key));
        Assert.NotNull(await host.Store.RetrieveAsync(current.Key));
        Assert.Equal(HttpStatusCode.Unauthorized,
            (await host.SendAsync("/me", browser + "; " + initial.Cookie)).StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LogoutFencesSameFamilyInBothReplacementOrderings(bool replacementFirst)
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var identity = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var popup = await host.BeginAsync(browser + "; " + initial.Cookie, popup: true);
        await host.CallbackAsync(popup, identity.Account);
        // The real handler authenticates the old request before replacement; release is deterministic.
        var logout = host.SendAsync("/logout", browser + "; " + initial.Cookie, post: true);
        await host.LogoutAuthenticated.Task.WaitAsync(TimeSpan.FromSeconds(15));
        string? successor = null;
        if (replacementFirst)
        {
            var replacement = await host.PollAsync(popup, browser + "; " + initial.Cookie, identity.Binding);
            Assert.Contains("completed", await replacement.Content.ReadAsStringAsync());
            successor = Cookie(replacement, "devices_session");
        }
        host.ReleaseLogout.TrySetResult();
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await logout).StatusCode);
        if (!replacementFirst)
        {
            var rejected = await host.PollAsync(popup, browser + "; " + initial.Cookie, identity.Binding);
            Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
            Assert.False(rejected.Headers.Contains("Set-Cookie"));
            // Even a previously authenticated in-flight completion cannot consume the fenced result.
            Assert.Null(await host.Store.ConsumeAsync(browser.Split('=')[1], popup.Generation, popup.Request,
                (await host.StoreTicketAsync(identity)).Principal, CancellationToken.None));
        }
        Assert.Null(await host.Store.RetrieveAsync(identity.Key));
        if (successor is not null)
            Assert.Equal(HttpStatusCode.Unauthorized, (await host.SendAsync("/me", browser + "; " + successor)).StatusCode);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OldAuthenticatedLogoutDoesNotRevokeAnUnrelatedNewLogin(bool sameAccount)
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var identity = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var logout = host.SendAsync("/logout", browser + "; " + initial.Cookie, post: true);
        await host.LogoutAuthenticated.Task.WaitAsync(TimeSpan.FromSeconds(15));
        // Another logout wins, then a different-account initial login is established.
        await host.Store.LogoutAsync(browser.Split('=')[1],
            (await host.Store.RetrieveAsync(identity.Key))!.Principal, CancellationToken.None);
        var newer = await host.LoginAsync(browser, sameAccount ? identity.Account : null);
        var current = await host.IdentityAsync(browser + "; " + newer.Cookie);
        Assert.Equal(sameAccount, identity.Account == current.Account);
        Assert.NotEqual(identity.Family, current.Family);
        host.ReleaseLogout.TrySetResult();
        var staleLogout = await logout;
        Assert.Equal(HttpStatusCode.ServiceUnavailable, staleLogout.StatusCode);
        Assert.False(staleLogout.Headers.Contains("Set-Cookie"));
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", browser + "; " + newer.Cookie)).StatusCode);
        Assert.NotNull(await host.Store.RetrieveAsync(current.Key));
    }

    [Fact]
    public async Task StagingNeedsNoCookieButConsumptionRequiresTheAuthenticatedPredecessor()
    {
        await using var host = await Harness.StartAsync();
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(browser);
        var identity = await host.IdentityAsync(browser + "; " + initial.Cookie);
        var flow = await host.BeginAsync(browser + "; " + initial.Cookie);
        await host.CallbackAsync(flow, identity.Account);
        var missingBrowser = await host.SendAsync("/complete?flow=" + flow.Generation, initial.Cookie);
        Assert.False(missingBrowser.Headers.Contains("Set-Cookie"));
        var missingPredecessor = await host.SendAsync("/complete?flow=" + flow.Generation, browser);
        Assert.False(missingPredecessor.Headers.Contains("Set-Cookie"));
        Assert.NotNull(await host.Store.RetrieveAsync(identity.Key));
        var accepted = await host.SendAsync("/complete?flow=" + flow.Generation, browser + "; " + initial.Cookie);
        Assert.True(accepted.Headers.Contains("Set-Cookie"), await accepted.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me",
            browser + "; " + Cookie(accepted, "devices_session"))).StatusCode);
    }

    [Fact]
    public async Task AdmissionAndCleanupBoundAnonymousStorageAndPreserveActiveSessions()
    {
        await using var host = await Harness.StartAsync(capacityHeadroom: 2);
        var firstBrowser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var initial = await host.LoginAsync(firstBrowser);
        var secondBrowser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        await host.BeginAsync(secondBrowser);
        var thirdBrowser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var denied = await host.SendAsync("/start", thirdBrowser);
        Assert.Equal(HttpStatusCode.TooManyRequests, denied.StatusCode);
        Assert.False(denied.Headers.Contains("Set-Cookie"));
        // Replacing an admitted browser does not allocate another row.
        await host.BeginAsync(secondBrowser);
        await using var connection = await host.OpenAsync();
        await using (var expire = new NpgsqlCommand("""
            UPDATE gateway.browser_session SET expires_at = 'epoch' WHERE browser_key IN (@browser, @active);
            """, connection))
        {
            expire.Parameters.AddWithValue("browser", secondBrowser.Split('=')[1]);
            expire.Parameters.AddWithValue("active", firstBrowser.Split('=')[1]);
            await expire.ExecuteNonQueryAsync();
        }
        Assert.Equal(HttpStatusCode.TooManyRequests, (await host.SendAsync("/start", thirdBrowser)).StatusCode);
        await using (var expireFlow = new NpgsqlCommand("""
            UPDATE gateway.browser_sign_in SET expires_at = 'epoch' WHERE browser_key = @browser
            """, connection))
        {
            expireFlow.Parameters.AddWithValue("browser", secondBrowser.Split('=')[1]);
            await expireFlow.ExecuteNonQueryAsync();
        }
        var fourthBrowser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var contenders = await Task.WhenAll(host.SendAsync("/start", thirdBrowser), host.SendAsync("/start", fourthBrowser));
        Assert.Single(contenders, response => response.StatusCode == HttpStatusCode.OK);
        Assert.Single(contenders, response => response.StatusCode == HttpStatusCode.TooManyRequests);
        var admittedBrowser = contenders[0].StatusCode == HttpStatusCode.OK ? thirdBrowser : fourthBrowser;
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/me", firstBrowser + "; " + initial.Cookie)).StatusCode);
        await using var timestamps = new NpgsqlCommand("""
            UPDATE gateway.browser_session SET updated_at = 'epoch' WHERE browser_key = @browser
            RETURNING substring(id::text, 15, 1) = '7' AND created_at IS NOT NULL AND updated_at > 'epoch';
            """, connection);
        timestamps.Parameters.AddWithValue("browser", admittedBrowser.Split('=')[1]);
        Assert.Equal(true, await timestamps.ExecuteScalarAsync());
    }

    [Fact]
    public async Task CleanupDeletesAtMostOneThousandExpiredFlowAndBrowserRowsPerPass()
    {
        await using var host = await Harness.StartAsync();
        await using var connection = await host.OpenAsync();
        var browsers = Enumerable.Range(0, 1001).Select(_ => BrowserSignIn.NewId()).ToArray();
        try
        {
            await using var seed = new NpgsqlCommand("""
                INSERT INTO gateway.browser_session(browser_key, expires_at)
                    SELECT browser, 'epoch'::timestamptz FROM unnest(@browsers) AS browser;
                INSERT INTO gateway.browser_sign_in(browser_key, generation, status, expires_at)
                    SELECT browser, browser, 'failed', 'epoch'::timestamptz FROM unnest(@browsers) AS browser;
                """, connection);
            seed.Parameters.AddWithValue("browsers", browsers);
            await seed.ExecuteNonQueryAsync();
            await using var count = new NpgsqlCommand("SELECT count(*) FROM gateway.browser_sign_in", connection);
            var before = (long)(await count.ExecuteScalarAsync())!;
            await host.Store.DeleteExpiredAsync(CancellationToken.None);
            var after = (long)(await count.ExecuteScalarAsync())!;
            Assert.Equal(1000, before - after);
            await using var remaining = new NpgsqlCommand("""
                SELECT count(*) FROM gateway.browser_session WHERE browser_key = ANY(@browsers)
                """, connection);
            remaining.Parameters.AddWithValue("browsers", browsers);
            Assert.InRange((long)(await remaining.ExecuteScalarAsync())!, 1, 1001);
        }
        finally
        {
            await using var cleanup = new NpgsqlCommand("""
                DELETE FROM gateway.browser_session WHERE browser_key = ANY(@browsers)
                """, connection);
            cleanup.Parameters.AddWithValue("browsers", browsers);
            await cleanup.ExecuteNonQueryAsync();
        }
    }

    [Fact]
    public async Task CapacityReclamationMakesBoundedProgressEvenWhenStillOverLimit()
    {
        await using var host = await Harness.StartAsync(capacityHeadroom: 1);
        var browser = Cookie(await host.SendAsync("/browser"), "devices_flow");
        var expired = Enumerable.Range(0, 1002).Select(_ => BrowserSignIn.NewId()).ToArray();
        await using var connection = await host.OpenAsync();
        try
        {
            await using var seed = new NpgsqlCommand("""
                INSERT INTO gateway.browser_session(browser_key, expires_at)
                SELECT browser, 'epoch'::timestamptz FROM unnest(@browsers) AS browser
                """, connection);
            seed.Parameters.AddWithValue("browsers", expired);
            await seed.ExecuteNonQueryAsync();
            Assert.Equal(HttpStatusCode.TooManyRequests, (await host.SendAsync("/start", browser)).StatusCode);
            await using var count = new NpgsqlCommand(
                "SELECT count(*) FROM gateway.browser_session WHERE browser_key = ANY(@browsers)", connection);
            count.Parameters.AddWithValue("browsers", expired);
            Assert.Equal(2L, await count.ExecuteScalarAsync());
            Assert.Equal(HttpStatusCode.OK, (await host.SendAsync("/start", browser)).StatusCode);
        }
        finally
        {
            await using var cleanup = new NpgsqlCommand(
                "DELETE FROM gateway.browser_session WHERE browser_key = ANY(@browsers)", connection);
            cleanup.Parameters.AddWithValue("browsers", expired);
            await cleanup.ExecuteNonQueryAsync();
        }
    }

    private static string Cookie(HttpResponseMessage response, string name) =>
        response.Headers.GetValues("Set-Cookie").Last(value => value.StartsWith(name + "=", StringComparison.Ordinal))
            .Split(';', 2)[0];

    public sealed record Flow(string Generation, string? Request);
    public sealed record Identity(Guid Account, string Key, string Family, string Binding);
    private sealed record Login(HttpResponseMessage Response, string Cookie);

    private sealed class Harness : IAsyncDisposable
    {
        private readonly WebApplication app;
        private readonly HttpClient client;
        private readonly ConcurrentDictionary<string, AuthenticationProperties> flows = new();
        private readonly ConcurrentBag<string> browsers = [];
        private readonly ConcurrentBag<string> detachedKeys = [];
        private readonly ConcurrentDictionary<string, AuthenticationTicket> authenticatedTickets = new();
        public PostgresTicketStore Store { get; }
        public TaskCompletionSource LogoutAuthenticated { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseLogout { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource CompletionCommitted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseCompletion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource MutationAuthenticated { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseMutation { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool FailNextRefresh { get; set; }
        public bool HoldNextRefresh { get; set; }
        public int RefreshRequests;
        public TaskCompletionSource RefreshStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseRefresh { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        private Harness(WebApplication app, PostgresTicketStore store)
        {
            this.app = app;
            Store = store;
            client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
        }

        public static async Task<Harness> StartAsync(int? capacityHeadroom = null, string admissionMode = "Peer")
        {
            var builder = WebApplication.CreateBuilder();
            builder.Environment.EnvironmentName = "Testing";
            builder.Logging.ClearProviders();
            builder.WebHost.ConfigureKestrel(options => options.Listen(IPAddress.Loopback, 0));
            var config = new ConfigurationManager();
            config["ConnectionStrings:Gateway"] = SpaSessionTestDatabase.ReadConnectionString(
                "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app");
            config["ConnectionStrings:GatewayMigrations"] = SpaSessionTestDatabase.ReadConnectionString(
                "DEVICES_GATEWAY_MIGRATION_TEST_CONNECTION_STRING", "gateway_migrator");
            var protection = new EphemeralDataProtectionProvider();
            var store = new PostgresTicketStore(config, protection);
            if (capacityHeadroom is { } headroom)
            {
                await using var connection = new NpgsqlConnection(config["ConnectionStrings:Gateway"]);
                await connection.OpenAsync();
                await using var count = new NpgsqlCommand("SELECT count(*) FROM gateway.browser_session", connection);
                config["Security:MaxBrowserFlows"] = ((long)(await count.ExecuteScalarAsync())! + headroom).ToString();
                store = new PostgresTicketStore(config, protection);
            }
            builder.Services.AddSingleton<IDataProtectionProvider>(protection);
            builder.Services.AddSingleton<IBrowserSignInStore>(store);
            builder.Services.AddRateLimiter(options => BrowserFlowAdmission.Configure(options, admissionMode));
            Harness? host = null;
            builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
            {
                BffCookieConfiguration.ConfigureSessionCookie(options, true);
                options.SessionStore = store;
                options.Events = new BffCookieEvents(new TestRefresh(() => host!), store);
            });
            builder.Services.AddAuthorization();
            var app = builder.Build();
            host = new Harness(app, store);
            app.Use(async (context, next) =>
            {
                if (context.Request.Path == "/complete" && context.Request.Query.ContainsKey("hold"))
                {
                    context.Response.OnStarting(async () =>
                    {
                        host.CompletionCommitted.TrySetResult();
                        await host.ReleaseCompletion.Task.WaitAsync(context.RequestAborted);
                    });
                }
                await next(context);
            });
            app.UseRouting();
            app.UseRateLimiter();
            app.UseAuthentication();
            app.UseAuthorization();
            app.MapGet("/browser", (HttpContext context) =>
            {
                var browser = BrowserSignIn.EnsureBrowser(context);
                host.browsers.Add(browser);
                return Results.Ok();
            });
            app.MapGet("/limited", () => Results.Ok()).RequireRateLimiting(BrowserFlowAdmission.Policy);
            app.MapPost("/oauth/token", () =>
            {
                Interlocked.Increment(ref host.RefreshRequests);
                return Results.StatusCode(StatusCodes.Status403Forbidden);
            });
            app.MapPost("/held-mutation", async (HttpContext context) =>
            {
                host.MutationAuthenticated.TrySetResult();
                await host.ReleaseMutation.Task.WaitAsync(context.RequestAborted);
                await using var connection = await host.OpenAsync();
                await using var update = new NpgsqlCommand("""
                    UPDATE gateway.browser_session SET expires_at = '2099-01-01'::timestamptz
                    WHERE browser_key = @browser
                    """, connection);
                update.Parameters.AddWithValue("browser", BrowserSignIn.ReadBrowser(context)!);
                await update.ExecuteNonQueryAsync(context.RequestAborted);
                return Results.Text("committed");
            }).RequireAuthorization();
            app.MapGet("/start", async (HttpContext context) =>
            {
                var properties = new AuthenticationProperties { RedirectUri = "/" };
                var requestId = context.Request.Query["popup"].ToString();
                if (requestId.Length > 0)
                {
                    properties.Items[HostedMfaPopup.RequestItem] = requestId;
                    properties.Items[HostedMfaPopup.OriginItem] = "https://gateway.example";
                }
                var events = Events();
                await events.RedirectToIdentityProvider(new RedirectContext(context, Scheme(), new(), properties)
                {
                    ProtocolMessage = new()
                });
                if (context.Response.StatusCode == 429) return Results.StatusCode(429);
                var generation = properties.Items[BrowserSignIn.GenerationItem]!;
                host.flows[generation] = properties.Clone();
                return Results.Json(new Flow(generation, requestId.Length == 0 ? null : requestId));
            });
            app.MapPost("/callback", async (HttpContext context) =>
            {
                var properties = host.flows[context.Request.Query["flow"].ToString()].Clone();
                properties.StoreTokens([
                    new AuthenticationToken { Name = "access_token", Value = "access" },
                    new AuthenticationToken { Name = "refresh_token", Value = "refresh" },
                    new AuthenticationToken { Name = "expires_at", Value = DateTimeOffset.UtcNow.ToString("o") }
                ]);
                var account = Guid.Parse(context.Request.Query["account"].ToString());
                var principal = Principal(account);
                var received = new TicketReceivedContext(context, Scheme(), new(),
                    new AuthenticationTicket(principal, properties, "oidc"));
                await Events().TicketReceived(received);
                if (received.Result?.Failure is not null) context.Response.StatusCode = 409;
            });
            app.MapGet("/complete", (HttpContext context, string? flow) => BrowserSignIn.CompleteAsync(context, flow));
            app.MapPost("/auth/mfa/popup/status", (HttpContext context, HostedMfaPopupRequest request) =>
                HostedMfaPopup.PollAsync(context, request)).RequireAuthorization();
            app.MapGet("/api/me", async (HttpContext context) =>
            {
                var ticket = (await context.AuthenticateAsync())!.Ticket!;
                var key = context.User.FindFirst(PostgresTicketStore.SessionKeyClaimType)!.Value;
                host.authenticatedTickets[key] = ticket;
                return Results.Json(new Identity(Guid.Parse(context.User.FindFirst("user_account_id")!.Value),
                    key, context.User.FindFirst(BrowserSignIn.FamilyClaimType)!.Value,
                    context.User.FindFirst(SpaSessionBinding.ClaimType)!.Value));
            }).RequireAuthorization();
            app.MapPost("/logout", async (HttpContext context) =>
            {
                host.LogoutAuthenticated.TrySetResult();
                await host.ReleaseLogout.Task.WaitAsync(context.RequestAborted);
                return await BffSignOutEndpoint.HandleAsync(context, "/", new(),
                    NullLogger<BffSignOutEndpoint>.Instance);
            }).RequireAuthorization();
            app.MapGet("/detached", async (HttpContext context) =>
            {
                var properties = new AuthenticationProperties();
                if (!context.Request.Query.ContainsKey("legacy"))
                    properties.Items[BrowserSignIn.BrowserItem] = BrowserSignIn.ReadBrowser(context);
                var ticket = new AuthenticationTicket(Principal(Guid.NewGuid()), properties, "Cookies");
                var key = await store.StoreAsync(ticket);
                host.detachedKeys.Add(key);
                properties.Items[BrowserSignIn.PersistedKeyItem] = key;
                await BrowserSignIn.IssueAsync(context, ticket);
                return Results.Text(key);
            });
            await app.StartAsync();
            host.client.BaseAddress = new Uri(app.Services.GetRequiredService<IServer>().Features
                .Get<IServerAddressesFeature>()!.Addresses.Single());
            return host;
        }

        public Task<AuthenticationTicket> StoreTicketAsync(Identity identity) =>
            Task.FromResult(authenticatedTickets[identity.Key]);

        public async Task<HttpResponseMessage> SendAsync(string path, string? cookies = null, bool post = false,
            string? binding = null, object? body = null, string? forwarded = null)
        {
            var request = new HttpRequestMessage(post ? HttpMethod.Post : HttpMethod.Get, path);
            if (path == "/me") request.RequestUri = new Uri("/api/me", UriKind.Relative);
            if (path == "/poll") request.RequestUri = new Uri("/auth/mfa/popup/status", UriKind.Relative);
            if (cookies is not null) request.Headers.Add("Cookie", cookies);
            if (forwarded is not null) request.Headers.Add("X-Forwarded-For", forwarded);
            if (post) request.Headers.Add("X-CSRF", "1");
            if (binding is not null) request.Headers.Add(SpaSessionBinding.HeaderName, binding);
            if (body is not null) request.Content = JsonContent.Create(body);
            return await client.SendAsync(request);
        }

        public async Task<Flow> BeginAsync(string cookies, bool popup = false)
        {
            var response = await SendAsync("/start" + (popup ? "?popup=" + BrowserSignIn.NewId() : ""), cookies);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            return (await response.Content.ReadFromJsonAsync<Flow>())!;
        }

        public async Task CallbackAsync(Flow flow, Guid account)
        {
            var response = await SendAsync($"/callback?flow={flow.Generation}&account={account}", post: true);
            Assert.Equal(flow.Request is null ? HttpStatusCode.Redirect : HttpStatusCode.OK, response.StatusCode);
            Assert.False(response.Headers.Contains("Set-Cookie"));
        }

        public async Task<Login> LoginAsync(string browser, Guid? account = null)
        {
            var flow = await BeginAsync(browser);
            await CallbackAsync(flow, account ?? Guid.NewGuid());
            var response = await SendAsync("/complete?flow=" + flow.Generation, browser);
            Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
            return new(response, Cookie(response, "devices_session"));
        }

        public async Task<Identity> IdentityAsync(string cookies) =>
            (await (await SendAsync("/me", cookies)).Content.ReadFromJsonAsync<Identity>())!;

        public Task<HttpResponseMessage> PollAsync(Flow flow, string cookies, string binding) =>
            SendAsync("/poll", cookies, post: true, binding: binding, body: new HostedMfaPopupRequest(flow.Request!));

        public async Task<NpgsqlConnection> OpenAsync()
        {
            var connection = new NpgsqlConnection(SpaSessionTestDatabase.ReadConnectionString(
                "DEVICES_GATEWAY_TEST_CONNECTION_STRING", "gateway_app"));
            await connection.OpenAsync();
            return connection;
        }

        public async ValueTask DisposeAsync()
        {
            ReleaseLogout.TrySetResult();
            ReleaseCompletion.TrySetResult();
            ReleaseMutation.TrySetResult();
            ReleaseRefresh.TrySetResult();
            client.Dispose();
            await app.StopAsync();
            await app.DisposeAsync();
            await using var connection = await OpenAsync();
            await using var command = new NpgsqlCommand("""
                DELETE FROM gateway.session_ticket WHERE browser_session_id IN (
                    SELECT id FROM gateway.browser_session WHERE browser_key = ANY(@browsers))
                    OR session_key = ANY(@keys);
                DELETE FROM gateway.browser_session WHERE browser_key = ANY(@browsers);
                """, connection);
            command.Parameters.AddWithValue("browsers", browsers.ToArray());
            command.Parameters.AddWithValue("keys", detachedKeys.ToArray());
            await command.ExecuteNonQueryAsync();
        }

        private static ClaimsPrincipal Principal(Guid account) => new(new ClaimsIdentity(
            [new Claim("user_account_id", account.ToString()), new Claim("sub", "auth0|" + account)], "oidc"));
        private static AuthenticationScheme Scheme() => new("oidc", null, typeof(OpenIdConnectHandler));
        private static Auth0OidcEvents Events()
        {
            var configuration = new ConfigurationManager();
            configuration["Security:Audience"] = "https://api.example.test";
            return new Auth0OidcEvents(new UnusedClients(), configuration, NullLogger<Auth0OidcEvents>.Instance);
        }

        private sealed class UnusedClients : IHttpClientFactory
        {
            public HttpClient CreateClient(string name) => throw new InvalidOperationException("No provider network calls expected.");
        }
        private sealed class TestRefresh(Func<Harness> host) : ITokenRefreshService
        {
            public async Task<bool> RefreshIfNeededAsync(string sessionKey, AuthenticationProperties properties,
                CancellationToken cancellationToken)
            {
                if (host().HoldNextRefresh)
                {
                    host().HoldNextRefresh = false;
                    host().RefreshStarted.TrySetResult();
                    await host().ReleaseRefresh.Task.WaitAsync(cancellationToken);
                    return false;
                }
                var fail = host().FailNextRefresh;
                host().FailNextRefresh = false;
                if (!fail) return true;
                var config = new ConfigurationManager();
                config["Auth0:Domain"] = "unused.example";
                config["Auth0:BaseUrl"] = host().client.BaseAddress!.ToString();
                config["Auth0:ClientId"] = "test-client";
                config["Auth0:ClientSecret"] = "test-secret";
                var refresh = new TokenRefreshService(new LocalClientFactory(host().client), config,
                    host().app.Environment, host().Store);
                return await refresh.RefreshIfNeededAsync(sessionKey, properties, cancellationToken);
            }
        }

        private sealed class LocalClientFactory(HttpClient client) : IHttpClientFactory
        {
            public HttpClient CreateClient(string name) => client;
        }
    }
}
