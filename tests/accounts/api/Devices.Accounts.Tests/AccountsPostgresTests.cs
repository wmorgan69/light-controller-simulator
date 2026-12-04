using System.Security.Claims;
using System.Collections.Concurrent;
using Devices.Accounts.Api.Models;
using Devices.Accounts.Api.Persistence;
using Devices.Accounts.Api.Services;
using Devices.Gateway.Persistence;
using Microsoft.Extensions.Configuration;
using Npgsql;

[Collection(AccountsDatabaseCollection.Name)]
public sealed class AccountsPostgresTests
{
    private const string Issuer = "https://accounts-test.invalid/";

    public AccountsPostgresTests() => AccountsTestDatabase.ResetAccounts();

    [Fact]
    public async Task BootstrapMetadataFailureRollsBackAccountAndCanBeRetried()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var profile = new Auth0UserProfile("auth0|bootstrap", "Admin", "admin@example.invalid", true);
        await Assert.ThrowsAsync<InvalidOperationException>(() => store.BootstrapAsync(
            profile, Issuer, profile.UserId, "bootstrap", CancellationToken.None,
            (_, _) => throw new InvalidOperationException("Provider unavailable")));
        Assert.Null(await store.FindByIdentityAsync(Issuer, profile.UserId, CancellationToken.None));

        Guid? provisionedId = null;
        var account = await store.BootstrapAsync(
            profile, Issuer, profile.UserId, "bootstrap", CancellationToken.None,
            (id, _) => { provisionedId = id; return Task.CompletedTask; });
        Assert.Equal(account.Id, provisionedId);
        Assert.Equal(account.Id, (await store.FindByIdentityAsync(Issuer, profile.UserId, CancellationToken.None))?.Id);
    }

    [Fact]
    public Task InitialMigrationCreatesVersionedSchemaAndUuidv7Rows()
    {
        var id = AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            """
            INSERT INTO accounts.user_account (name, email)
            VALUES ('Test User', 'test@example.invalid')
            RETURNING id::text
            """) as string;
        Assert.NotNull(id);
        Assert.Equal('7', id[14]);
        Assert.Equal(1, Convert.ToInt32(AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT version FROM accounts.schema_version WHERE singleton_key = 1")));
        return Task.CompletedTask;
    }

    [Fact]
    public async Task IdentitySyncActivatesOnlyAnExplicitlyLinkedInvitedAccountAndAuditsIt()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|test", "Invitee", "invitee@example.invalid", false),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        await ExecuteAsync(
            "UPDATE accounts.user_account SET status = 'invited' WHERE id = @id", account.Id);

        var principal = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|test"),
            new Claim("name", "Invitee Updated"),
            new Claim("email", "invitee@example.invalid"),
            new Claim("email_verified", "true")
        ], "test"));
        var synced = await store.SynchronizeAsync(principal, "sync-correlation", CancellationToken.None);

        Assert.NotNull(synced);
        Assert.Equal("active", synced.Status);
        Assert.Equal("Invitee Updated", synced.Name);
        Assert.True(synced.EmailVerified);
        Assert.Equal(1L, AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE action = 'sign_in.sync' AND outcome = 'succeeded'"));
    }

    [Fact]
    public async Task IdentitySyncPreservesVerifiedEmailWhenTrustedClaimIsMissing()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|verified", "Verified User", "verified@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|verified"),
            new Claim("name", "Verified User"),
            new Claim("email", "verified@example.invalid")
        ], "test"));

        var synced = await store.SynchronizeAsync(
            principal, "sync-without-verification-claim", CancellationToken.None);

        Assert.NotNull(synced);
        Assert.Equal(account.Id, synced.Id);
        Assert.True(synced.EmailVerified);
    }

    [Fact]
    public async Task IdentitySyncClearsVerificationWhenEmailChangesWithoutTrustedClaim()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|email-change", "Email User", "old@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        var changedEmail = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|email-change"),
            new Claim("email", "new@example.invalid")
        ], "test"));

        var unverified = await store.SynchronizeAsync(
            changedEmail, "email-change-without-verification", CancellationToken.None);

        Assert.NotNull(unverified);
        Assert.Equal("new@example.invalid", unverified.Email);
        Assert.False(unverified.EmailVerified);
        Assert.Equal(account.Id, unverified.Id);

        var verifiedEmail = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|email-change"),
            new Claim("email", "new@example.invalid"),
            new Claim("email_verified", "true")
        ], "test"));
        var verified = await store.SynchronizeAsync(
            verifiedEmail, "email-change-verified", CancellationToken.None);

        Assert.NotNull(verified);
        Assert.True(verified.EmailVerified);
    }

    [Fact]
    public async Task InvitationRetryResendsEmailAfterProviderFailureWithoutDuplicatingAccount()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider();
        var configuration = new ConfigurationManager();
        configuration["Security:Authority"] = Issuer;
        var service = new AccountsService(store, provider, configuration);
        var actor = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "admin-subject")], "test"));
        var request = new CreateAccountInvitationRequest
        {
            Name = "Invite Retry",
            Email = "retry@example.invalid",
            CanCreateBuildings = true
        };

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.InviteAsync(request, actor, "invitation-first-attempt", CancellationToken.None));
        var retry = await service.InviteAsync(
            request, actor, "invitation-retry", CancellationToken.None);
        _ = await service.InviteAsync(request, actor, "invitation-after-success", CancellationToken.None);

        Assert.Equal("invited", retry.Status);
        Assert.Equal(2, provider.EmailAttempts);
        Assert.Equal(3, provider.BuildingCreatorRoleAssignments);
        Assert.Equal(1L, AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.user_account WHERE lower(email) = 'retry@example.invalid'"));
        Assert.NotNull(await store.FindAuth0SubjectAsync(retry.UserId, Issuer, CancellationToken.None));
        Assert.NotNull(await store.FindByUserIdAsync(retry.UserId, CancellationToken.None));
        Assert.NotNull(AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT invitation_email_sent_at FROM accounts.user_account WHERE id = '" + retry.UserId + "'"));
    }

    [Fact]
    public async Task ApplicationInvitationsWithoutCreatorPermissionDoNotAssignCreatorRole()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider { FailFirstEmail = false };
        var service = new AccountsService(
            store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "admin-subject")], "test"));
        var requests = new[]
        {
            new CreateAccountInvitationRequest { Name = "Default Access", Email = "default@example.invalid" },
            new CreateAccountInvitationRequest
            {
                Name = "Explicit Access",
                Email = "explicit@example.invalid",
                CanCreateBuildings = false
            }
        };

        foreach (var request in requests)
            await service.InviteAsync(request, actor, Guid.NewGuid().ToString("N"), CancellationToken.None);

        Assert.Equal(0, provider.BuildingCreatorRoleAssignments);
        Assert.Equal(2, provider.EmailAttempts);
    }

    [Fact]
    public async Task ResendChecksCompletionAndInitialCooldownAndDoesNotProvisionOrChangeRoles()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider { FailFirstEmail = false };
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin-subject")], "test"));
        var account = await store.BeginInvitationAsync("Invitee", "resend@example.invalid", "admin", "initial", CancellationToken.None);
        Assert.Equal(InvitationResendResult.NotFound,
            await service.ResendInvitationAsync(Guid.NewGuid(), actor, "missing", CancellationToken.None));
        Assert.Equal(InvitationResendResult.Incomplete,
            await service.ResendInvitationAsync(account.Id, actor, "incomplete", CancellationToken.None));
        await store.MarkInvitationEmailSentAsync(account.Id, CancellationToken.None);
        Assert.Equal(InvitationResendResult.Incomplete,
            await service.ResendInvitationAsync(account.Id, actor, "missing-identity", CancellationToken.None));
        await store.LinkIdentityAsync(account.Id, Issuer, "auth0|resend", CancellationToken.None);
        await ExecuteAsync("UPDATE accounts.user_account SET invitation_email_sent_at = NULL WHERE id = @id", account.Id);
        Assert.Equal(InvitationResendResult.Incomplete,
            await service.ResendInvitationAsync(account.Id, actor, "missing-marker", CancellationToken.None));
        await store.MarkInvitationEmailSentAsync(account.Id, CancellationToken.None);
        Assert.Equal(InvitationResendResult.RateLimited,
            await service.ResendInvitationAsync(account.Id, actor, "initial-cooldown", CancellationToken.None));
        Assert.Equal(0, provider.EmailAttempts);

        await ExecuteAsync("UPDATE accounts.user_account SET invitation_email_sent_at = clock_timestamp() - interval '60 seconds' WHERE id = @id", account.Id);
        Assert.Equal(InvitationResendResult.Requested,
            await service.ResendInvitationAsync(account.Id, actor, "resend", CancellationToken.None));
        Assert.Equal(InvitationResendResult.RateLimited,
            await service.ResendInvitationAsync(account.Id, actor, "too-soon", CancellationToken.None));
        Assert.Equal(1, provider.EmailAttempts);
        Assert.Equal(0, provider.CreationAttempts);
        Assert.Equal(0, provider.MetadataAttempts);
        Assert.Equal(0, provider.BuildingCreatorRoleAssignments);
        Assert.Equal(1L, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE action = 'account.invitation_resend' AND actor_subject = 'admin-subject' AND target_type = 'user' AND target_id = '" + account.Id + "' AND outcome = 'requested' AND correlation_id = 'resend'"));
        await ExecuteAsync("UPDATE accounts.user_account SET status = 'active' WHERE id = @id", account.Id);
        Assert.Equal(InvitationResendResult.NotPending,
            await service.ResendInvitationAsync(account.Id, actor, "active", CancellationToken.None));
        await ExecuteAsync("UPDATE accounts.user_account SET status = 'disabled' WHERE id = @id", account.Id);
        Assert.Equal(InvitationResendResult.NotPending,
            await service.ResendInvitationAsync(account.Id, actor, "disabled", CancellationToken.None));
        Assert.Equal(1, provider.EmailAttempts);
    }

    [Fact]
    public async Task ResendReservationSurvivesProviderFailureAndSerializesConcurrentRequests()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider
        {
            FailFirstEmail = true,
            EmailFailure = new IdentityProviderException("provider unavailable")
        };
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin-subject")], "test"));
        var account = await store.BeginInvitationAsync("Invitee", "failure@example.invalid", "admin", "initial", CancellationToken.None);
        await store.LinkIdentityAsync(account.Id, Issuer, "auth0|failure", CancellationToken.None);
        await store.MarkInvitationEmailSentAsync(account.Id, CancellationToken.None);
        await ExecuteAsync("UPDATE accounts.user_account SET invitation_email_sent_at = clock_timestamp() - interval '61 seconds' WHERE id = @id", account.Id);
        await Assert.ThrowsAsync<IdentityProviderException>(() =>
            service.ResendInvitationAsync(account.Id, actor, "failure", CancellationToken.None));
        Assert.Equal(InvitationResendResult.RateLimited,
            await service.ResendInvitationAsync(account.Id, actor, "after-failure", CancellationToken.None));
        Assert.Equal(1, provider.EmailAttempts);

        var migrationConnection = AccountsTestDatabase.Configuration("Accounts").GetConnectionString("AccountsMigrations")!;
        AccountsTestDatabase.Execute(migrationConnection,
            "UPDATE accounts.audit_event SET occurred_at = clock_timestamp() - interval '60 seconds' WHERE action = 'account.invitation_resend'");
        var requests = await Task.WhenAll(
            service.ResendInvitationAsync(account.Id, actor, "concurrent-1", CancellationToken.None),
            service.ResendInvitationAsync(account.Id, actor, "concurrent-2", CancellationToken.None));
        Assert.Single(requests, result => result == InvitationResendResult.Requested);
        Assert.Single(requests, result => result == InvitationResendResult.RateLimited);
        Assert.Equal(2, provider.EmailAttempts);
        Assert.Equal(2L, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE action = 'account.invitation_resend'"));
    }

    [Fact]
    public async Task ResendRechecksStatusAfterAcquiringRevocationLock()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider { FailFirstEmail = false };
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin-subject")], "test"));
        var account = await store.BeginInvitationAsync("Invitee", "lock@example.invalid", "admin", "initial", CancellationToken.None);
        await store.LinkIdentityAsync(account.Id, Issuer, "auth0|lock", CancellationToken.None);
        await store.MarkInvitationEmailSentAsync(account.Id, CancellationToken.None);
        await ExecuteAsync("UPDATE accounts.user_account SET invitation_email_sent_at = clock_timestamp() - interval '61 seconds' WHERE id = @id", account.Id);
        var locked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var changeStatus = store.UnderRevocationLockAsync(account.Id, async ct =>
        {
            locked.SetResult();
            await proceed.Task.WaitAsync(ct);
            return await store.SetDisabledAsync(account.Id, true, "admin-subject", "disable", ct);
        }, timeout.Token);
        await locked.Task.WaitAsync(timeout.Token);
        var resend = service.ResendInvitationAsync(account.Id, actor, "resend", timeout.Token);
        proceed.SetResult();
        Assert.True(await changeStatus);
        Assert.Equal(InvitationResendResult.NotPending, await resend);
        Assert.Equal(0, provider.EmailAttempts);
    }

    [Fact]
    public async Task InternalProvisioningRetriesAndLeavesCompleteInvitationsUnchanged()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider();
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "building@clients")], "test"));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.ProvisionInvitationAsync("retry-internal@example.invalid", actor, "first", CancellationToken.None));
        await service.ProvisionInvitationAsync("RETRY-internal@example.invalid", actor, "retry", CancellationToken.None);
        var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
        var creationAttempts = provider.CreationAttempts;
        var metadataAttempts = provider.MetadataAttempts;
        var updatedAt = AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT updated_at FROM accounts.user_account WHERE id = '" + account.UserId + "'");
        await service.ProvisionInvitationAsync("retry-internal@example.invalid", actor, "complete", CancellationToken.None);

        Assert.Equal(2, provider.EmailAttempts);
        Assert.Equal(1, provider.CreationAttempts);
        Assert.Equal(0, provider.BuildingCreatorRoleAssignments);
        Assert.Equal(creationAttempts, provider.CreationAttempts);
        Assert.Equal(metadataAttempts, provider.MetadataAttempts);
        Assert.Equal("retry-internal@example.invalid", account.Name);
        Assert.Equal(updatedAt, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT updated_at FROM accounts.user_account WHERE id = '" + account.UserId + "'"));
        Assert.Equal(1L, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE action = 'account.invitation'"));
    }

    [Theory]
    [InlineData("active")]
    [InlineData("disabled")]
    public async Task InternalProvisioningDoesNotModifyExistingAccounts(string status)
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|existing", "Original", "existing@example.invalid", true),
            Issuer, "bootstrap", "bootstrap", CancellationToken.None);
        if (status == "disabled")
            await ExecuteAsync("UPDATE accounts.user_account SET status = 'disabled' WHERE id = @id", account.Id);
        var updatedAt = AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT updated_at FROM accounts.user_account WHERE id = '" + account.Id + "'");
        var provider = new RetryingInvitationProvider();
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        await service.ProvisionInvitationAsync("EXISTING@example.invalid",
            new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "building@clients")], "test")),
            "provision", CancellationToken.None);

        var current = await store.FindByUserIdAsync(account.Id, CancellationToken.None);
        Assert.Equal(status, current!.Status);
        Assert.Equal("Original", current.Name);
        Assert.Equal(0, provider.CreationAttempts);
        Assert.Equal(0, provider.MetadataAttempts);
        Assert.Equal(0, provider.EmailAttempts);
        Assert.Equal(updatedAt, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT updated_at FROM accounts.user_account WHERE id = '" + account.Id + "'"));
        Assert.Equal(0L, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE action = 'account.invitation'"));
    }

    [Fact]
    public async Task InternalProvisioningResumesAfterIdentityCreationFailure()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new CreationRetryProvider();
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "building@clients")], "test"));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.ProvisionInvitationAsync("creation-internal@example.invalid", actor, "first", CancellationToken.None));
        var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
        Assert.Null(await store.FindAuth0SubjectAsync(account.UserId, Issuer, CancellationToken.None));
        Assert.Equal(0, provider.EmailAttempts);

        await service.ProvisionInvitationAsync("CREATION-internal@example.invalid", actor, "retry", CancellationToken.None);

        Assert.Equal(account.UserId, Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users).UserId);
        Assert.NotNull(await store.FindAuth0SubjectAsync(account.UserId, Issuer, CancellationToken.None));
        Assert.NotNull((await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.InvitationEmailSentAt);
        Assert.Equal(2, provider.CreationAttempts);
        Assert.Equal(1, provider.EmailAttempts);
    }

    [Fact]
    public async Task InternalProvisioningReusesLinkedIdentityAfterMetadataFailure()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new RetryingInvitationProvider { FailFirstMetadata = true };
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "building@clients")], "test"));

        await Assert.ThrowsAsync<IdentityProviderException>(() =>
            service.ProvisionInvitationAsync("metadata-internal@example.invalid", actor, "first", CancellationToken.None));
        var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
        Assert.NotNull(await store.FindAuth0SubjectAsync(account.UserId, Issuer, CancellationToken.None));
        Assert.Equal(0, provider.EmailAttempts);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.ProvisionInvitationAsync("metadata-internal@example.invalid", actor, "email-failure", CancellationToken.None));
        await service.ProvisionInvitationAsync("metadata-internal@example.invalid", actor, "retry", CancellationToken.None);

        Assert.Equal(1, provider.CreationAttempts);
        Assert.Equal(3, provider.MetadataAttempts);
        Assert.Equal(2, provider.EmailAttempts);
        Assert.NotNull((await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.InvitationEmailSentAt);
    }

    [Fact]
    public async Task ConcurrentInternalProvisioningSendsOneEmail()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new CreationRetryProvider { PauseFirst = true, SucceedFirst = true };
        var service = new AccountsService(store, provider, new ConfigurationManager { ["Security:Authority"] = Issuer });
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "building@clients")], "test"));
        var first = service.ProvisionInvitationAsync("concurrent@example.invalid", actor, "first", CancellationToken.None);
        try
        {
            await provider.CreationStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var second = service.ProvisionInvitationAsync("CONCURRENT@example.invalid", actor, "second", CancellationToken.None);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await using var connection = new NpgsqlConnection(AccountsTestDatabase.AccountsConnectionString);
            await connection.OpenAsync(timeout.Token);
            await using var command = new NpgsqlCommand(
                "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted)", connection);
            while (!(bool)(await command.ExecuteScalarAsync(timeout.Token))!)
            {
                Assert.False(second.IsCompleted);
                await Task.Yield();
            }
            Assert.False(second.IsCompleted);
            provider.AllowCreation.TrySetResult();
            await Task.WhenAll(first, second).WaitAsync(timeout.Token);
            Assert.Equal(1, provider.CreationAttempts);
            Assert.Equal(1, provider.EmailAttempts);
            Assert.Equal(1L, AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString,
                "SELECT count(*) FROM accounts.audit_event WHERE action = 'account.invitation'"));
        }
        finally { provider.AllowCreation.TrySetResult(); }
    }

    [Fact]
    public async Task IncompleteInvitationCannotBeDisabledAndCanBeRetried()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new CreationRetryProvider();
        var configuration = new ConfigurationManager { ["Security:Authority"] = Issuer };
        var service = new AccountsService(store, provider, configuration);
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin")], "test"));
        var request = new CreateAccountInvitationRequest { Name = "Invitee", Email = "creation-retry@example.invalid" };

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            service.InviteAsync(request, actor, "first", CancellationToken.None));
        var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
        await Assert.ThrowsAsync<IncompleteInvitationException>(() =>
            service.SetDisabledAsync(account.UserId, true, actor, "disable", CancellationToken.None));
        Assert.Equal("invited", (await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.Status);
        Assert.Equal(0L, await store.CountPendingRevocationsAsync(CancellationToken.None));

        var retry = await service.InviteAsync(request, actor, "retry", CancellationToken.None);
        Assert.Equal(account.UserId, retry.UserId);
        Assert.True(await service.SetDisabledAsync(account.UserId, true, actor, "disable-complete", CancellationToken.None));
        Assert.Equal(1L, await store.CountPendingRevocationsAsync(CancellationToken.None));
    }

    [Fact]
    public async Task DisableWaitsForInvitationProvisioningToFinish()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new CreationRetryProvider { PauseFirst = true };
        var configuration = new ConfigurationManager { ["Security:Authority"] = Issuer };
        var service = new AccountsService(store, provider, configuration);
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin")], "test"));
        var request = new CreateAccountInvitationRequest { Name = "Invitee", Email = "race-invite@example.invalid" };
        var invitation = service.InviteAsync(request, actor, "invite", CancellationToken.None);
        await provider.CreationStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
        var disable = service.SetDisabledAsync(account.UserId, true, actor, "disable", CancellationToken.None);
        provider.AllowCreation.TrySetResult();
        await Assert.ThrowsAsync<InvalidOperationException>(() => invitation);
        await Assert.ThrowsAsync<IncompleteInvitationException>(() => disable);
        Assert.Equal("invited", (await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.Status);
        Assert.Equal(0L, await store.CountPendingRevocationsAsync(CancellationToken.None));
    }

    [Fact]
    public async Task DisableWaitsForSuccessfulInvitationBeforeQueuingRevocation()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new CreationRetryProvider { PauseFirst = true, SucceedFirst = true };
        var configuration = new ConfigurationManager { ["Security:Authority"] = Issuer };
        var service = new AccountsService(store, provider, configuration);
        var actor = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "admin")], "test"));
        var request = new CreateAccountInvitationRequest { Name = "Invitee", Email = "successful-race@example.invalid" };
        var invitation = service.InviteAsync(request, actor, "invite", CancellationToken.None);
        try
        {
            await provider.CreationStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var account = Assert.Single((await store.ListAsync(0, 50, CancellationToken.None)).Users);
            var disable = service.SetDisabledAsync(account.UserId, true, actor, "disable", CancellationToken.None);

            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await using var connection = new NpgsqlConnection(AccountsTestDatabase.AccountsConnectionString);
            await connection.OpenAsync(timeout.Token);
            await using var command = new NpgsqlCommand(
                "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted)", connection);
            while (!(bool)(await command.ExecuteScalarAsync(timeout.Token))!)
            {
                Assert.False(disable.IsCompleted);
                await Task.Yield();
            }
            Assert.False(disable.IsCompleted);
            Assert.Equal("invited", (await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.Status);

            provider.AllowCreation.TrySetResult();
            Assert.Equal(account.UserId, (await invitation.WaitAsync(timeout.Token)).UserId);
            Assert.True(await disable.WaitAsync(timeout.Token));
            Assert.Equal("disabled", (await store.FindByUserIdAsync(account.UserId, CancellationToken.None))!.Status);
            Assert.Equal(1L, await store.CountPendingRevocationsAsync(CancellationToken.None));
        }
        finally
        {
            provider.AllowCreation.TrySetResult();
        }
    }

    [Fact]
    public async Task ReenableWaitsForInflightRevocationAndLeavesNoPendingWork()
    {
        AccountsTestDatabase.ResetGateway();
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new ControlledIdentityProvider();
        var gatewayTickets = new PostgresTicketStore(
            AccountsTestDatabase.Configuration("Gateway"), new Microsoft.AspNetCore.DataProtection.EphemeralDataProtectionProvider());
        var configuration = new ConfigurationManager();
        configuration["Security:Authority"] = Issuer;
        var service = new AccountsService(store, provider, configuration);
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|race", "Race User", "race@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        var ticket = new Microsoft.AspNetCore.Authentication.AuthenticationTicket(
            new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim("user_account_id", account.Id.ToString())], "test")),
            new Microsoft.AspNetCore.Authentication.AuthenticationProperties
            { ExpiresUtc = DateTimeOffset.UtcNow.AddHours(1) },
            "test");
        var ticketKey = await gatewayTickets.StoreAsync(ticket);
        var actor = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "admin-subject")], "test"));
        Assert.True(await service.SetDisabledAsync(
            account.Id, true, actor, "disable-race", CancellationToken.None));
        var pending = Assert.Single(await store.GetPendingRevocationsAsync(10, CancellationToken.None));

        var worker = store.UnderRevocationLockAsync(account.Id, async ct =>
        {
            Assert.True(await store.IsRevocationPendingForDisabledAccountAsync(pending.Id, account.Id, ct));
            await provider.BlockUserAsync("auth0|race", true, ct);
            await provider.RevokeRefreshTokensAsync("auth0|race", ct);
            Assert.Equal(1, await gatewayTickets.RevokeUserSessionsAsync(account.Id, ct));
            provider.Operations.Enqueue("gateway-tickets");
            await store.CompleteRevocationAsync(pending.Id, ct);
            return true;
        }, CancellationToken.None);
        await provider.BlockStarted.Task.WaitAsync(TimeSpan.FromSeconds(10));

        var enable = service.SetDisabledAsync(
            account.Id, false, actor, "enable-race", CancellationToken.None);
        provider.AllowRevocationToFinish.TrySetResult();
        Assert.True(await worker);
        Assert.True(await enable);

        Assert.Equal(new[] { true, false }, provider.BlockOperations.ToArray());
        Assert.Equal(new[] { "block", "refresh-tokens", "gateway-tickets", "unblock" },
            provider.Operations.ToArray());
        Assert.Equal(0L, await store.CountPendingRevocationsAsync(CancellationToken.None));
        Assert.Equal("active", (await store.FindByUserIdAsync(account.Id, CancellationToken.None))!.Status);
        Assert.Null(await gatewayTickets.RetrieveAsync(ticketKey));
        Assert.Equal("completed", AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT status FROM accounts.session_revocation WHERE id = '" + pending.Id + "'"));
    }

    [Fact]
    public async Task ReenableFailsClosedWhileRevocationAwaitsTheWorker()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var provider = new ControlledIdentityProvider();
        var configuration = new ConfigurationManager();
        configuration["Security:Authority"] = Issuer;
        var service = new AccountsService(store, provider, configuration);
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|pending", "Pending User", "pending@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        var actor = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "admin-subject")], "test"));
        Assert.True(await service.SetDisabledAsync(
            account.Id, true, actor, "disable-pending", CancellationToken.None));
        var pending = Assert.Single(await store.GetPendingRevocationsAsync(10, CancellationToken.None));

        await Assert.ThrowsAsync<SessionRevocationPendingException>(() =>
            service.SetDisabledAsync(account.Id, false, actor, "enable-pending", CancellationToken.None));

        Assert.Equal("disabled", (await store.FindByUserIdAsync(account.Id, CancellationToken.None))!.Status);
        Assert.Equal(1L, await store.CountPendingRevocationsAsync(CancellationToken.None));
        Assert.Empty(provider.BlockOperations);
        Assert.Equal("pending", AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT status FROM accounts.session_revocation WHERE id = '" + pending.Id + "'"));
    }

    [Fact]
    public async Task FailedRevocationIsScheduledForRetryAndCanComplete()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|retry-revoke", "Retry User", "retry-revoke@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        Assert.True(await store.SetDisabledAsync(
            account.Id, true, "admin-subject", "disable-retry", CancellationToken.None));
        var pending = Assert.Single(await store.GetPendingRevocationsAsync(10, CancellationToken.None));

        await store.FailRevocationAsync(pending.Id, "HttpRequestException", CancellationToken.None);
        Assert.Empty(await store.GetPendingRevocationsAsync(10, CancellationToken.None));
        Assert.Equal(1, Convert.ToInt32(AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT attempt_count FROM accounts.session_revocation WHERE id = '" + pending.Id + "'")));

        AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            "UPDATE accounts.session_revocation SET next_attempt_at = clock_timestamp() WHERE id = '" + pending.Id + "'");
        Assert.Single(await store.GetPendingRevocationsAsync(10, CancellationToken.None));
        await store.CompleteRevocationAsync(pending.Id, CancellationToken.None);
        Assert.Equal(0L, await store.CountPendingRevocationsAsync(CancellationToken.None));
    }

    [Fact]
    public async Task PrivilegedIdentitySyncRequiresMfaClaim()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|admin", "Admin", "admin@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        var claims = new[]
        {
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|admin"),
            new Claim("permissions", "accounts:admin")
        };

        Assert.Null(await store.SynchronizeAsync(
            new ClaimsPrincipal(new ClaimsIdentity(claims, "test")),
            "rejected-admin-sign-in", CancellationToken.None));
        Assert.Equal(1L, AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            """
            SELECT count(*) FROM accounts.audit_event
            WHERE action = 'sign_in.sync' AND outcome = 'rejected'
              AND correlation_id = 'rejected-admin-sign-in'
            """));

        var mfaClaims = claims.Append(new Claim("amr", "mfa"));
        Assert.NotNull(await store.SynchronizeAsync(
            new ClaimsPrincipal(new ClaimsIdentity(mfaClaims, "test")),
            "accepted-admin-sign-in", CancellationToken.None));
        Assert.Equal(account.Id, (Guid)AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT id FROM accounts.user_account WHERE email = 'admin@example.invalid'")!);
    }

    [Fact]
    public async Task DisablingInsertsRevocationOutboxAndRejectsFutureSync()
    {
        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        var account = await store.BootstrapAsync(
            new Auth0UserProfile("auth0|disabled", "Disabled", "disabled@example.invalid", true),
            Issuer, "bootstrap", "bootstrap-correlation", CancellationToken.None);
        Assert.True(await store.SetDisabledAsync(
            account.Id, true, "admin-sub", "disable-correlation", CancellationToken.None));

        var principal = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim("iss", Issuer),
            new Claim("sub", "auth0|disabled")
        ], "test"));
        Assert.Null(await store.SynchronizeAsync(principal, "sync-correlation", CancellationToken.None));
        Assert.Equal(1L, AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            """
            SELECT count(*) FROM accounts.session_revocation
            WHERE user_account_id = (SELECT id FROM accounts.user_account WHERE email = 'disabled@example.invalid')
              AND status = 'pending'
            """));
    }

    [Fact]
    public void SchemaEnforcesEmailUniquenessAndBlankConstraintsAndRefreshesUpdatedAt()
    {
        AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            "INSERT INTO accounts.user_account (name, email) VALUES ('One', 'User@example.invalid')");
        var duplicate = Assert.Throws<PostgresException>(() =>
            AccountsTestDatabase.Execute(
                AccountsTestDatabase.AccountsConnectionString,
                "INSERT INTO accounts.user_account (name, email) VALUES ('Two', 'user@EXAMPLE.invalid')"));
        Assert.Equal(PostgresErrorCodes.UniqueViolation, duplicate.SqlState);

        var blank = Assert.Throws<PostgresException>(() =>
            AccountsTestDatabase.Execute(
                AccountsTestDatabase.AccountsConnectionString,
                "INSERT INTO accounts.user_account (name, email) VALUES (' ', 'blank@example.invalid')"));
        Assert.Equal(PostgresErrorCodes.CheckViolation, blank.SqlState);

        AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            """
            UPDATE accounts.user_account
            SET updated_at = '2000-01-01T00:00:00Z'
            WHERE email = 'User@example.invalid'
            """);
        var updatedAt = (DateTime)AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT updated_at FROM accounts.user_account WHERE email = 'User@example.invalid'")!;
        Assert.NotEqual(DateTime.SpecifyKind(DateTime.Parse("2000-01-01T00:00:00Z"), DateTimeKind.Utc), updatedAt);
    }

    [Fact]
    public async Task RuntimeRoleCannotRewriteAuditAndRetentionUsesBoundedPrivilegedFunction()
    {
        AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            """
            INSERT INTO accounts.audit_event
                (actor_subject, action, target_type, outcome, correlation_id, occurred_at)
            VALUES ('test-admin', 'account.test', 'user', 'succeeded', 'retention-test',
                    clock_timestamp() - interval '91 days')
            """);

        var update = Assert.Throws<PostgresException>(() => AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            "UPDATE accounts.audit_event SET outcome = 'changed' WHERE correlation_id = 'retention-test'"));
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, update.SqlState);

        var delete = Assert.Throws<PostgresException>(() => AccountsTestDatabase.Execute(
            AccountsTestDatabase.AccountsConnectionString,
            "DELETE FROM accounts.audit_event WHERE correlation_id = 'retention-test'"));
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, delete.SqlState);

        var store = new AccountsStore(AccountsTestDatabase.Configuration("Accounts"));
        Assert.Equal(1, await store.DeleteExpiredAuditRowsAsync(CancellationToken.None));
        Assert.Equal(0L, AccountsTestDatabase.Scalar(
            AccountsTestDatabase.AccountsConnectionString,
            "SELECT count(*) FROM accounts.audit_event WHERE correlation_id = 'retention-test'"));
    }

    [Fact]
    public void AccountsRuntimeRoleCannotReadGatewayOrOtherApplicationSchemas()
    {
        foreach (var sql in new[]
                 {
                     "SELECT * FROM gateway.session_ticket",
                     "SELECT * FROM control.authorization_probe",
                     "SELECT * FROM telemetry.authorization_probe"
                 })
        {
            var exception = Assert.Throws<PostgresException>(() =>
                AccountsTestDatabase.Scalar(AccountsTestDatabase.AccountsConnectionString, sql));
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, exception.SqlState);
        }
    }

    private static async Task ExecuteAsync(string sql, Guid id)
    {
        await using var connection = new NpgsqlConnection(AccountsTestDatabase.AccountsConnectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.AddWithValue("id", id);
        await command.ExecuteNonQueryAsync();
    }

    private sealed class RetryingInvitationProvider : IIdentityProviderAdmin
    {
        public int CreationAttempts { get; private set; }
        public int MetadataAttempts { get; private set; }
        public int EmailAttempts { get; private set; }
        public int BuildingCreatorRoleAssignments { get; private set; }
        public bool FailFirstMetadata { get; init; }
        public bool FailFirstEmail { get; init; } = true;
        public Exception? EmailFailure { get; init; }

        public Task<string> EnsureInvitedUserAsync(
            string email,
            string name,
            Guid accountId,
            CancellationToken cancellationToken)
        {
            CreationAttempts++;
            return Task.FromResult($"auth0|retry-invite-{accountId:D}");
        }

        public Task<bool> EnsureAccountIdAsync(string userId, Guid accountId, CancellationToken cancellationToken)
        {
            MetadataAttempts++;
            return FailFirstMetadata && MetadataAttempts == 1
                ? Task.FromException<bool>(new IdentityProviderException("Provider temporarily unavailable."))
                : Task.FromResult(false);
        }

        public Task SendPasswordChangeEmailAsync(string email, CancellationToken cancellationToken)
        {
            EmailAttempts++;
            return FailFirstEmail && EmailAttempts == 1
                ? Task.FromException(EmailFailure ?? new InvalidOperationException("Provider temporarily unavailable."))
                : Task.CompletedTask;
        }

        public Task BlockUserAsync(string userId, bool blocked, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task RevokeRefreshTokensAsync(string userId, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task<Auth0UserProfile> GetUserAsync(string userId, CancellationToken cancellationToken) =>
            throw new NotSupportedException();

        public Task AssignAdminRoleAsync(string userId, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task AssignBuildingCreatorRoleAsync(string userId, CancellationToken cancellationToken)
        {
            BuildingCreatorRoleAssignments++;
            return Task.CompletedTask;
        }

        public Task<IReadOnlyList<string>> GetAdminUserIdsAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<string>>([]);
    }

    private sealed class CreationRetryProvider : IIdentityProviderAdmin
    {
        private int attempts;
        private int emailAttempts;
        public int CreationAttempts => attempts;
        public int EmailAttempts => emailAttempts;
        public bool PauseFirst { get; init; }
        public bool SucceedFirst { get; init; }
        public TaskCompletionSource CreationStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource AllowCreation { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task<string> EnsureInvitedUserAsync(string email, string name, Guid accountId, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref attempts) == 1)
            {
                CreationStarted.TrySetResult();
                if (PauseFirst)
                    await AllowCreation.Task.WaitAsync(cancellationToken);
                if (!SucceedFirst)
                    throw new InvalidOperationException("Provider temporarily unavailable.");
            }
            return "auth0|creation-retry";
        }

        public Task<bool> EnsureAccountIdAsync(string userId, Guid accountId, CancellationToken cancellationToken) =>
            Task.FromResult(false);

        public Task SendPasswordChangeEmailAsync(string email, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref emailAttempts);
            return Task.CompletedTask;
        }
        public Task BlockUserAsync(string userId, bool blocked, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task RevokeRefreshTokensAsync(string userId, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task<Auth0UserProfile> GetUserAsync(string userId, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task AssignAdminRoleAsync(string userId, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task AssignBuildingCreatorRoleAsync(string userId, CancellationToken cancellationToken) => Task.CompletedTask;
        public Task<IReadOnlyList<string>> GetAdminUserIdsAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<string>>([]);
    }

    private sealed class ControlledIdentityProvider : IIdentityProviderAdmin
    {
        public TaskCompletionSource BlockStarted { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource AllowRevocationToFinish { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ConcurrentQueue<bool> BlockOperations { get; } = new();
        public ConcurrentQueue<string> Operations { get; } = new();

        public Task<string> EnsureInvitedUserAsync(
            string email,
            string name,
            Guid accountId,
            CancellationToken cancellationToken) =>
            Task.FromResult("auth0|controlled");

        public Task<bool> EnsureAccountIdAsync(string userId, Guid accountId, CancellationToken cancellationToken) =>
            Task.FromResult(false);

        public Task SendPasswordChangeEmailAsync(string email, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public async Task BlockUserAsync(
            string userId,
            bool blocked,
            CancellationToken cancellationToken)
        {
            BlockOperations.Enqueue(blocked);
            Operations.Enqueue(blocked ? "block" : "unblock");
            if (!blocked)
                return;
            BlockStarted.TrySetResult();
            await AllowRevocationToFinish.Task.WaitAsync(cancellationToken);
        }

        public Task RevokeRefreshTokensAsync(string userId, CancellationToken cancellationToken)
        {
            Operations.Enqueue("refresh-tokens");
            return Task.CompletedTask;
        }

        public Task<Auth0UserProfile> GetUserAsync(string userId, CancellationToken cancellationToken) =>
            throw new NotSupportedException();

        public Task AssignAdminRoleAsync(string userId, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task AssignBuildingCreatorRoleAsync(string userId, CancellationToken cancellationToken) =>
            Task.CompletedTask;

        public Task<IReadOnlyList<string>> GetAdminUserIdsAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<string>>([]);
    }
}
