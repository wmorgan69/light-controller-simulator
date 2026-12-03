using System.ComponentModel.DataAnnotations;
using System.Security.Claims;
using Devices.Accounts.Api.Models;
using Devices.Accounts.Api.Persistence;
using Devices.Accounts.Api.Services;
using Devices.Security;
using Microsoft.AspNetCore.Http.HttpResults;
using Npgsql;

namespace Devices.Accounts.Api.Endpoints;

public static class AccountsEndpoints
{
    public const string SessionRevocationPendingProblem = "urn:devices:problem:session-revocation-pending";
    public const string IncompleteInvitationProblem = "urn:devices:problem:incomplete-invitation";
    public const string InvitationNotPendingProblem = "urn:devices:problem:invitation-not-pending";
    public const string InvitationResendRateLimitedProblem = "urn:devices:problem:invitation-resend-rate-limited";

    public static WebApplication MapAccountsEndpoints(this WebApplication app)
    {
        app.MapPost("/internal/accounts/invitations", async Task<IResult> (
                ProvisionAccountInvitationRequest request,
                ClaimsPrincipal principal,
                IAccountsService service,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                if (!PermissionAuthorization.IsMachineToken(principal))
                    return TypedResults.Forbid();
                if (string.IsNullOrWhiteSpace(request.Email) ||
                    request.Email.Length > 320 ||
                    !new EmailAddressAttribute().IsValid(request.Email) ||
                    !string.Equals(request.Email, request.Email.Trim(), StringComparison.Ordinal))
                    return TypedResults.ValidationProblem(new Dictionary<string, string[]>
                    {
                        ["email"] = ["A valid email without surrounding whitespace is required."]
                    });
                try
                {
                    await service.ProvisionInvitationAsync(
                        request.Email, principal, context.TraceIdentifier, cancellationToken);
                    return TypedResults.NoContent();
                }
                catch (IdentityProviderException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Invitation provider unavailable",
                        detail: "The invitation could not be completed. Retry the same email to resume it.");
                }
                catch (HttpRequestException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Invitation provider unavailable",
                        detail: "The invitation could not be completed. Retry the same email to resume it.");
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Invitation provider unavailable",
                        detail: "The invitation could not be completed. Retry the same email to resume it.");
                }
            })
            .RequireAuthorization("accounts:invite")
            .WithName("ProvisionAccountInvitation")
            .WithSummary("Provision an account for a building invitation.")
            .WithDescription("Machine-only, idempotent by email; existing complete, active and disabled accounts are unchanged.")
            .Produces(StatusCodes.Status204NoContent)
            .ProducesValidationProblem()
            .Produces(StatusCodes.Status401Unauthorized)
            .Produces(StatusCodes.Status403Forbidden)
            .ProducesProblem(StatusCodes.Status502BadGateway);

        var accounts = app.MapGroup("/api/accounts").WithTags("Accounts");

        accounts.MapPost("/sync", async Task<IResult> (
                ClaimsPrincipal principal,
                AccountsStore store,
                IIdentityProviderAdmin identityProvider,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                try
                {
                    var account = await store.SynchronizeAsync(
                        principal, context.TraceIdentifier, cancellationToken);
                    if (account is null)
                        return TypedResults.Problem(
                            statusCode: StatusCodes.Status403Forbidden,
                            title: "Account access denied",
                            detail: "This account is not eligible to sign in.");
                    var subject = ReadIdentity(principal)!.Value.Subject;
                    var repaired = await identityProvider.EnsureAccountIdAsync(subject, account.Id, cancellationToken);
                    var profile = ToProfile(account, principal);
                    return TypedResults.Ok(new AccountSyncResponse(
                        profile.UserId, profile.Name, profile.Email, profile.EmailVerified,
                        profile.Status, profile.Permissions, NeedsRefresh(principal, account.Id, repaired), subject));
                }
                catch (PostgresException exception) when (exception.SqlState == PostgresErrorCodes.UniqueViolation)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status409Conflict,
                        title: "Account profile conflict",
                        detail: "The identity profile conflicts with an existing account.");
                }
                catch (IdentityProviderException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Identity provider unavailable",
                        detail: "The account identity could not be synchronized.");
                }
            })
            .WithName("SyncAccount")
            .WithSummary("Synchronize the authenticated identity with its invited account.")
            .WithDescription("Activates an invited identity, updates profile claims and records the sign-in audit event.")
            .Produces<AccountSyncResponse>()
            .ProducesProblem(StatusCodes.Status403Forbidden)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status502BadGateway);

        accounts.MapGet("/me", async Task<Results<Ok<AccountProfileResponse>, ProblemHttpResult>> (
                ClaimsPrincipal principal,
                AccountsStore store,
                CancellationToken cancellationToken) =>
            {
                var identity = ReadIdentity(principal);
                var account = identity is null
                    ? null
                    : await store.FindByIdentityAsync(identity.Value.Issuer, identity.Value.Subject, cancellationToken);
                if (account is null || account.Status != "active")
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status403Forbidden,
                        title: "Account access denied",
                        detail: "This account is not active.");
                return TypedResults.Ok(ToProfile(account, principal));
            })
            .WithName("GetMyAccount")
            .WithSummary("Get the current active account profile.")
            .Produces<AccountProfileResponse>()
            .ProducesProblem(StatusCodes.Status403Forbidden);

        var administrators = accounts.MapGroup("/users")
            .RequireAuthorization("accounts:admin");

        administrators.MapGet("", async (
                int? offset,
                int? limit,
                AccountsStore store,
                CancellationToken cancellationToken) =>
                TypedResults.Ok(await store.ListAsync(
                    Math.Max(0, offset ?? 0),
                    Math.Clamp(limit ?? 50, 1, 100),
                    cancellationToken)))
            .WithName("ListAccounts")
            .WithSummary("List accounts using bounded offset pagination.")
            .Produces<AccountListResponse>();

        administrators.MapGet("/{userId:guid}", async Task<Results<Ok<AccountListItemResponse>, NotFound>> (
                Guid userId,
                AccountsStore store,
                CancellationToken cancellationToken) =>
            {
                var user = await store.FindByUserIdAsync(userId, cancellationToken);
                return user is null
                    ? TypedResults.NotFound()
                    : TypedResults.Ok(new AccountListItemResponse(
                        user.Id, user.Name, user.Email, user.EmailVerified, user.Status,
                        user.LastLoginAt, user.CreatedAt));
            })
            .WithName("GetAccountById")
            .WithSummary("Get an account by ID.")
            .Produces<AccountListItemResponse>()
            .Produces(StatusCodes.Status404NotFound);

        administrators.MapPost("/invitations", async Task<IResult> (
                CreateAccountInvitationRequest request,
                ClaimsPrincipal principal,
                IAccountsService service,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                try
                {
                    var invitation = await service.InviteAsync(
                        request, principal, context.TraceIdentifier, cancellationToken);
                    return TypedResults.Created($"/api/accounts/users/{invitation.UserId}", invitation);
                }
                catch (InvalidOperationException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status409Conflict,
                        title: "Invitation conflict",
                        detail: "An active or disabled account cannot be invited.");
                }
                catch (IdentityProviderException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Invitation provider unavailable",
                        detail: "The invitation could not be completed. Retry the same email to resume it.");
                }
            })
            .WithName("InviteAccount")
            .WithSummary("Invite a user by email.")
            .WithDescription("Creates or resumes an invited account, optionally grants building-creation permission, and requests an Auth0 password-change email.")
            .Produces<AccountInvitationResponse>(StatusCodes.Status201Created)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status502BadGateway);

        administrators.MapPost("/{userId:guid}/resend-invitation", async Task<IResult> (
                Guid userId,
                ClaimsPrincipal principal,
                IAccountsService service,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                try
                {
                    var result = await service.ResendInvitationAsync(
                        userId, principal, context.TraceIdentifier, cancellationToken);
                    return result switch
                    {
                        InvitationResendResult.Requested => TypedResults.Accepted($"/api/accounts/users/{userId}"),
                        InvitationResendResult.NotFound => TypedResults.NotFound(),
                        InvitationResendResult.NotPending => TypedResults.Problem(
                            statusCode: StatusCodes.Status409Conflict, type: InvitationNotPendingProblem,
                            title: "Invitation not pending", detail: "Only pending invitations can be resent."),
                        InvitationResendResult.Incomplete => TypedResults.Problem(
                            statusCode: StatusCodes.Status409Conflict, type: IncompleteInvitationProblem,
                            title: "Invitation incomplete",
                            detail: "Retry the original invitation form with the same email to complete setup."),
                        InvitationResendResult.RateLimited => TypedResults.Problem(
                            statusCode: StatusCodes.Status429TooManyRequests, type: InvitationResendRateLimitedProblem,
                            title: "Invitation resend rate limited", detail: "Wait 60 seconds between invitation email requests."),
                        _ => throw new InvalidOperationException("Unknown invitation resend result.")
                    };
                }
                catch (Exception exception) when (exception is IdentityProviderException or HttpRequestException ||
                    exception is OperationCanceledException && !cancellationToken.IsCancellationRequested)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Invitation provider unavailable",
                        detail: "The email request failed or its delivery is uncertain. Wait 60 seconds before retrying.");
                }
            })
            .WithName("ResendAccountInvitation")
            .WithSummary("Request another email for a completed pending invitation.")
            .WithDescription("A 202 means the provider accepted the request, not that email was delivered.")
            .Produces(StatusCodes.Status202Accepted)
            .Produces(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .ProducesProblem(StatusCodes.Status429TooManyRequests)
            .ProducesProblem(StatusCodes.Status502BadGateway);

        administrators.MapPost("/{userId:guid}/disable", async Task<IResult> (
                Guid userId,
                ClaimsPrincipal principal,
                IAccountsService service,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                try
                {
                    return await service.SetDisabledAsync(
                        userId, true, principal, context.TraceIdentifier, cancellationToken)
                        ? TypedResults.Accepted($"/api/accounts/users/{userId}")
                        : TypedResults.NotFound();
                }
                catch (IncompleteInvitationException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status409Conflict,
                        type: IncompleteInvitationProblem,
                        title: "Invitation incomplete",
                        detail: "Retry the invitation with the same email before disabling this account.");
                }
            })
            .WithName("DisableAccount")
            .WithSummary("Disable an account and enqueue session revocation.")
            .Produces(StatusCodes.Status202Accepted)
            .ProducesProblem(StatusCodes.Status409Conflict)
            .Produces(StatusCodes.Status404NotFound);

        administrators.MapPost("/{userId:guid}/enable", async Task<IResult> (
                Guid userId,
                ClaimsPrincipal principal,
                IAccountsService service,
                HttpContext context,
                CancellationToken cancellationToken) =>
            {
                try
                {
                    return await service.SetDisabledAsync(
                        userId, false, principal, context.TraceIdentifier, cancellationToken)
                        ? TypedResults.NoContent()
                        : TypedResults.NotFound();
                }
                catch (SessionRevocationPendingException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status503ServiceUnavailable,
                        type: SessionRevocationPendingProblem,
                        title: "Session revocation pending",
                        detail: "The account remains disabled until its session and refresh-token revocations complete. Retry after the revocation worker succeeds.");
                }
                catch (IdentityProviderException)
                {
                    return TypedResults.Problem(
                        statusCode: StatusCodes.Status502BadGateway,
                        title: "Identity provider unavailable",
                        detail: "The account could not be enabled. Retry after the identity provider recovers.");
                }
            })
            .WithName("EnableAccount")
            .WithSummary("Re-enable a disabled account.")
            .Produces(StatusCodes.Status204NoContent)
            .Produces(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status503ServiceUnavailable)
            .ProducesProblem(StatusCodes.Status502BadGateway);

        app.MapGet("/health/live", () => TypedResults.Ok(new { status = "live" }))
            .AllowAnonymous()
            .WithName("AccountsLiveness")
            .WithSummary("Liveness check with no account data.");

        return app;
    }

    private static AccountProfileResponse ToProfile(AccountRecord account, ClaimsPrincipal principal) =>
        new(account.Id, account.Name, account.Email, account.EmailVerified, account.Status,
            principal.FindAll("permissions").Select(claim => claim.Value).Distinct(StringComparer.Ordinal).ToArray());

    public static bool NeedsRefresh(ClaimsPrincipal principal, Guid accountId, bool metadataRepaired)
    {
        var claims = principal.FindAll("https://devices.example/user_account_id").ToArray();
        return metadataRepaired || claims.Length != 1 ||
            !Guid.TryParse(claims[0].Value, out var claimedId) || claimedId != accountId;
    }

    private static (string Issuer, string Subject)? ReadIdentity(ClaimsPrincipal principal)
    {
        var issuer = principal.FindFirst("iss")?.Value;
        var subject = principal.FindFirst("sub")?.Value;
        return string.IsNullOrWhiteSpace(issuer) || string.IsNullOrWhiteSpace(subject)
            ? null
            : (issuer, subject);
    }
}
