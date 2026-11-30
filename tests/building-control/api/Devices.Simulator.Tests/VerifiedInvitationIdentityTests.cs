using System.Security.Claims;
using Devices.Security;

public sealed class VerifiedInvitationIdentityTests
{
    private const string EmailClaim = "https://devices.example/email";
    private const string VerifiedClaim = "https://devices.example/email_verified";
    private static readonly Guid UserId = Guid.NewGuid();

    [Fact]
    public void ReadsOnlyTheUniqueVerifiedProviderEmailAndAccountId()
    {
        var principal = Principal(
            new(PermissionAuthorization.UserAccountIdClaim, UserId.ToString("D")),
            new(EmailClaim, " user@example.test "), new(VerifiedClaim, "true"));

        Assert.True(VerifiedInvitationIdentity.TryRead(principal, out var userId, out var email));
        Assert.Equal(UserId, userId);
        Assert.Equal("user@example.test", email);
    }

    [Theory]
    [InlineData("false")]
    [InlineData("missing")]
    [InlineData("duplicate")]
    [InlineData("machine")]
    [InlineData("duplicate-email")]
    [InlineData("nul")]
    public void RejectsUnverifiedAmbiguousOrMachineIdentities(string scenario)
    {
        var claims = new List<Claim>
        {
            new(PermissionAuthorization.UserAccountIdClaim, UserId.ToString("D")),
            new(EmailClaim, scenario == "nul" ? "x\0@example.test" : "user@example.test")
        };
        if (scenario != "missing")
            claims.Add(new(VerifiedClaim, scenario == "false" ? "false" : "true"));
        if (scenario == "duplicate") claims.Add(new(VerifiedClaim, "true"));
        if (scenario == "duplicate-email") claims.Add(new(EmailClaim, "other@example.test"));
        if (scenario == "machine") claims.Add(new("gty", "client-credentials"));
        Assert.False(VerifiedInvitationIdentity.TryRead(Principal(claims.ToArray()), out _, out _));
    }

    private static ClaimsPrincipal Principal(params Claim[] claims) =>
        new(new ClaimsIdentity(claims, "test"));
}
