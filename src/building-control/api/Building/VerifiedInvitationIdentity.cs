using System.Security.Claims;
using Devices.Security;

public static class VerifiedInvitationIdentity
{
    private const string EmailClaim = "https://devices.example/email";
    private const string VerifiedClaim = "https://devices.example/email_verified";

    public static bool TryRead(ClaimsPrincipal principal, out Guid userId, out string email)
    {
        email = string.Empty;
        if (!PermissionAuthorization.TryGetUserAccountId(principal, out userId))
            return false;
        var addresses = principal.FindAll(EmailClaim).ToArray();
        var verification = principal.FindAll(VerifiedClaim).ToArray();
        if (addresses.Length != 1 || verification.Length != 1 ||
            !string.Equals(verification[0].Value, "true", StringComparison.OrdinalIgnoreCase))
            return false;
        var value = addresses[0].Value.Trim();
        if (string.IsNullOrWhiteSpace(value) || value.Length > 320 || value.Contains('\0'))
            return false;
        email = value;
        return true;
    }
}
