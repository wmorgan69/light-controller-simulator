using System.ComponentModel.DataAnnotations;

namespace Devices.Accounts.Api.Models;

/// <summary>Profile information for the currently authenticated account.</summary>
public sealed record AccountProfileResponse(
    Guid UserId,
    string Name,
    string Email,
    bool EmailVerified,
    string Status,
    IReadOnlyList<string> Permissions);

public sealed record AccountSyncResponse(
    Guid UserId,
    string Name,
    string Email,
    bool EmailVerified,
    string Status,
    IReadOnlyList<string> Permissions,
    bool RefreshRequired,
    string Subject);

/// <summary>Account summary returned by the administrator user list.</summary>
public sealed record AccountListItemResponse(
    Guid UserId,
    string Name,
    string Email,
    bool EmailVerified,
    string Status,
    DateTimeOffset? LastLoginAt,
    DateTimeOffset CreatedAt);

/// <summary>A bounded page of account summaries.</summary>
public sealed record AccountListResponse(
    IReadOnlyList<AccountListItemResponse> Users,
    int Offset,
    int Limit,
    long Total);

/// <summary>Information required to invite an account by email.</summary>
public sealed record CreateAccountInvitationRequest
{
    [Required, EmailAddress, MaxLength(320)]
    public required string Email { get; init; }

    [Required, MinLength(1), MaxLength(200)]
    public required string Name { get; init; }

    public bool CanCreateBuildings { get; init; }
}

/// <summary>Building invitation provisioning request.</summary>
public sealed record ProvisionAccountInvitationRequest
{
    [Required, EmailAddress, MaxLength(320)]
    public required string Email { get; init; }
}

/// <summary>Non-sensitive result of creating or resuming an invitation.</summary>
public sealed record AccountInvitationResponse(
    Guid UserId,
    string Email,
    string Status);

public sealed record AccountRecord(
    Guid Id,
    string Name,
    string Email,
    bool EmailVerified,
    string Status,
    DateTimeOffset? LastLoginAt,
    DateTimeOffset CreatedAt,
    DateTimeOffset? InvitationEmailSentAt);

public sealed record Auth0UserProfile(
    string UserId,
    string Name,
    string Email,
    bool EmailVerified);
