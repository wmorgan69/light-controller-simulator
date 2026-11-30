using System.Security.Claims;
using Devices.Accounts.Api.Endpoints;

public sealed class AccountClaimSynchronizationTests
{
    [Fact]
    public void RefreshIsRequiredForRepairMissingWrongOrAmbiguousClaims()
    {
        var id = Guid.NewGuid();
        ClaimsPrincipal Principal(params string[] values) => new(new ClaimsIdentity(
            values.Select(value => new Claim("https://devices.example/user_account_id", value)), "test"));
        Assert.False(AccountsEndpoints.NeedsRefresh(Principal(id.ToString()), id, false));
        Assert.True(AccountsEndpoints.NeedsRefresh(Principal(id.ToString()), id, true));
        Assert.True(AccountsEndpoints.NeedsRefresh(Principal(), id, false));
        Assert.True(AccountsEndpoints.NeedsRefresh(Principal(Guid.NewGuid().ToString()), id, false));
        Assert.True(AccountsEndpoints.NeedsRefresh(Principal("invalid"), id, false));
        Assert.True(AccountsEndpoints.NeedsRefresh(Principal(id.ToString(), id.ToString()), id, false));
    }
}
