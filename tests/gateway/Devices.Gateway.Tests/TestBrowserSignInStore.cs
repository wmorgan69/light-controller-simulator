using System.Security.Claims;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication;

internal sealed class TestBrowserSignInStore(bool atCapacity = false) : IBrowserSignInStore
{
    public Task BeginAsync(string browser, string generation, AuthenticationTicket request, CancellationToken cancellationToken) =>
        atCapacity ? Task.FromException(new BrowserFlowCapacityException()) : Task.CompletedTask;
    public Task<bool> StageAsync(string browser, string generation, AuthenticationTicket ticket, CancellationToken cancellationToken) =>
        Task.FromResult(true);
    public Task<AuthenticationTicket?> ConsumeAsync(string browser, string generation, string? requestId,
        ClaimsPrincipal current, CancellationToken cancellationToken) =>
        Task.FromResult<AuthenticationTicket?>(null);
    public Task<string?> FindGenerationAsync(string browser, string requestId, ClaimsPrincipal current, CancellationToken cancellationToken) =>
        Task.FromResult<string?>(null);
    public Task FailAsync(string browser, string generation, CancellationToken cancellationToken) => Task.CompletedTask;
    public Task<bool> IsCurrentAsync(string browser, string key, CancellationToken cancellationToken) => Task.FromResult(true);
    public Task RevokeFailedRefreshAsync(string browser, string key, Guid family, CancellationToken cancellationToken) =>
        Task.CompletedTask;
    public Task<bool> LogoutAsync(string browser, ClaimsPrincipal current, CancellationToken cancellationToken) => Task.FromResult(true);
}
