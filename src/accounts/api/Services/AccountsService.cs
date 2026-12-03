using System.Security.Claims;
using Devices.Accounts.Api.Models;
using Devices.Accounts.Api.Persistence;

namespace Devices.Accounts.Api.Services;

public sealed class SessionRevocationPendingException : Exception
{
    public SessionRevocationPendingException()
        : base("The account cannot be re-enabled until session revocations complete.")
    {
    }
}

public sealed class IncompleteInvitationException : Exception
{
    public IncompleteInvitationException()
        : base("The invitation must be completed before the account can be disabled.")
    {
    }
}

public interface IAccountsService
{
    Task<InvitationResendResult> ResendInvitationAsync(
        Guid userId,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken);

    Task<AccountInvitationResponse> InviteAsync(
        CreateAccountInvitationRequest request,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken);

    Task ProvisionInvitationAsync(
        string email,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken);

    Task<bool> SetDisabledAsync(
        Guid userId,
        bool disabled,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken);

    Task BootstrapAdminAsync(string auth0UserId, CancellationToken cancellationToken);
}

public sealed class AccountsService(
    AccountsStore store,
    IIdentityProviderAdmin identityProvider,
    IConfiguration configuration) : IAccountsService
{
    public async Task<InvitationResendResult> ResendInvitationAsync(
        Guid userId,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken)
    {
        var issuer = Required(configuration, "Security:Authority");
        return await store.UnderRevocationLockAsync(userId, async ct =>
        {
            var reservation = await store.ReserveInvitationResendAsync(
                userId, issuer, actor.FindFirst("sub")?.Value ?? "unknown", correlationId, ct);
            if (reservation.Result == InvitationResendResult.Requested)
                await identityProvider.SendPasswordChangeEmailAsync(reservation.Email!, ct);
            return reservation.Result;
        }, cancellationToken);
    }

    public async Task ProvisionInvitationAsync(
        string email,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken)
    {
        var account = await store.BeginProvisioningAsync(
            email.Trim(), actor.FindFirst("sub")?.Value ?? "unknown", correlationId, cancellationToken);
        await store.UnderRevocationLockAsync(account.Id, async ct =>
        {
            var current = await store.FindByUserIdAsync(account.Id, ct);
            if (current is null)
                throw new InvalidOperationException("The account could not be provisioned.");
            if (current.Status != "invited")
                return true;

            var issuer = Required(configuration, "Security:Authority");
            var subject = await store.FindAuth0SubjectAsync(current.Id, issuer, ct);
            if (subject is not null && current.InvitationEmailSentAt is not null)
                return true;
            if (subject is null)
            {
                subject = await identityProvider.EnsureInvitedUserAsync(
                    current.Email, current.Name, current.Id, ct);
                await store.LinkIdentityAsync(current.Id, issuer, subject, ct);
            }
            await identityProvider.EnsureAccountIdAsync(subject, current.Id, ct);
            if (current.InvitationEmailSentAt is null)
            {
                await identityProvider.SendPasswordChangeEmailAsync(current.Email, ct);
                await store.MarkInvitationEmailSentAsync(current.Id, ct);
            }
            return true;
        }, cancellationToken);
    }

    public async Task<AccountInvitationResponse> InviteAsync(
        CreateAccountInvitationRequest request,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken)
    {
        var actorSubject = actor.FindFirst("sub")?.Value ?? "unknown";
        var account = await store.BeginInvitationAsync(
            request.Name, request.Email, actorSubject, correlationId, cancellationToken);
        return await store.UnderRevocationLockAsync(account.Id, async ct =>
        {
            var current = await store.FindByUserIdAsync(account.Id, ct);
            if (current is null || current.Status != "invited")
                throw new InvalidOperationException("The account can no longer be invited.");
            var auth0UserId = await identityProvider.EnsureInvitedUserAsync(current.Email, current.Name, current.Id, ct);
            var issuer = Required(configuration, "Security:Authority");
            await store.LinkIdentityAsync(current.Id, issuer, auth0UserId, ct);
            await identityProvider.EnsureAccountIdAsync(auth0UserId, current.Id, ct);
            if (request.CanCreateBuildings)
                await identityProvider.AssignBuildingCreatorRoleAsync(auth0UserId, ct);
            if (current.InvitationEmailSentAt is null)
            {
                await identityProvider.SendPasswordChangeEmailAsync(current.Email, ct);
                await store.MarkInvitationEmailSentAsync(current.Id, ct);
            }

            return new AccountInvitationResponse(current.Id, current.Email, "invited");
        }, cancellationToken);
    }

    public async Task<bool> SetDisabledAsync(
        Guid userId,
        bool disabled,
        ClaimsPrincipal actor,
        string correlationId,
        CancellationToken cancellationToken)
    {
        var issuer = Required(configuration, "Security:Authority");
        return await store.UnderRevocationLockAsync(userId, async ct =>
        {
            var identity = await store.FindByUserIdAsync(userId, ct);
            if (identity is null)
                return false;

            if (disabled)
            {
                if (identity.Status == "disabled")
                    return true;
                if (identity.Status == "invited" &&
                    (identity.InvitationEmailSentAt is null ||
                     await store.FindAuth0SubjectAsync(userId, issuer, ct) is null))
                    throw new IncompleteInvitationException();
                return await store.SetDisabledAsync(
                    userId, true, actor.FindFirst("sub")?.Value ?? "unknown",
                    correlationId, ct);
            }

            if (identity.Status == "active")
                return true;
            if (identity.Status != "disabled")
                return false;
            if (await store.HasPendingRevocationsAsync(userId, ct))
                throw new SessionRevocationPendingException();
            var externalUserId = await store.FindAuth0SubjectAsync(userId, issuer, ct);
            if (externalUserId is null)
                return false;
            await identityProvider.BlockUserAsync(externalUserId, false, ct);
            var enabled = await store.SetDisabledAsync(
                userId, false, actor.FindFirst("sub")?.Value ?? "unknown",
                correlationId, ct);
            if (!enabled && await store.HasPendingRevocationsAsync(userId, ct))
                throw new SessionRevocationPendingException();
            return enabled;
        }, cancellationToken);
    }

    public async Task BootstrapAdminAsync(string auth0UserId, CancellationToken cancellationToken)
    {
        var issuer = Required(configuration, "Security:Authority");
        await store.UnderAdminBootstrapLockAsync(async ct =>
        {
            var admins = await identityProvider.GetAdminUserIdsAsync(ct);
            foreach (var adminId in admins)
            {
                if (await store.HasActiveAccountForIdentityAsync(issuer, adminId, ct))
                    throw new InvalidOperationException("An active accounts administrator already exists.");
            }

            var profile = await identityProvider.GetUserAsync(auth0UserId, ct);
            await identityProvider.AssignAdminRoleAsync(profile.UserId, ct);
            _ = await store.BootstrapAsync(
                profile, issuer, auth0UserId, "bootstrap", ct,
                async (id, token) => { await identityProvider.EnsureAccountIdAsync(profile.UserId, id, token); });
            return true;
        }, cancellationToken);
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");
}
