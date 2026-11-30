using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using Devices.Accounts.Api.Persistence;
using Microsoft.Extensions.Hosting;

namespace Devices.Accounts.Api.Services;

public sealed class RevocationWorkerHealth
{
    private int pendingFailures = 1;
    public bool IsHealthy => Volatile.Read(ref pendingFailures) == 0;
    public void SetPendingFailure() => Interlocked.Exchange(ref pendingFailures, 1);
    public void ClearFailures() => Interlocked.Exchange(ref pendingFailures, 0);
}

public sealed class GatewaySessionRevoker : IAsyncDisposable
{
    private readonly IHttpClientFactory clients;
    private readonly string domain;
    private readonly Uri baseUri;
    private readonly string clientId;
    private readonly string clientSecret;
    private readonly string audience;
    private readonly Uri gatewayBase;
    private readonly SemaphoreSlim tokenLock = new(1, 1);
    private string? token;
    private DateTimeOffset expiresAt;

    public GatewaySessionRevoker(
        IConfiguration configuration,
        IHttpClientFactory clients,
        IHostEnvironment environment)
    {
        this.clients = clients;
        domain = Required(configuration, "Auth0:Domain");
        clientId = Required(configuration, "Auth0:SessionRevocationClientId");
        clientSecret = Required(configuration, "Auth0:SessionRevocationClientSecret");
        audience = Required(configuration, "Security:Audience");
        gatewayBase = new Uri(Required(configuration, "Gateway:InternalBaseUrl"));
        var testBaseUri = configuration["Auth0:BaseUrl"];
        if (!string.IsNullOrWhiteSpace(testBaseUri) && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("Auth0:BaseUrl may be configured only for the test OIDC issuer.");
        baseUri = string.IsNullOrWhiteSpace(testBaseUri)
            ? new Uri($"https://{domain}/")
            : new Uri(testBaseUri.EndsWith('/') ? testBaseUri : $"{testBaseUri}/");
    }

    public async Task RevokeUserAsync(Guid userId, CancellationToken cancellationToken)
    {
        var accessToken = await GetTokenAsync(cancellationToken);
        using var request = new HttpRequestMessage(
            HttpMethod.Delete,
            new Uri(gatewayBase, $"/internal/sessions/users/{userId}"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        using var response = await clients.CreateClient(nameof(GatewaySessionRevoker))
            .SendAsync(request, cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Gateway session revocation failed with HTTP {(int)response.StatusCode}.");
    }

    private async Task<string> GetTokenAsync(CancellationToken cancellationToken)
    {
        if (token is not null && expiresAt > DateTimeOffset.UtcNow.AddMinutes(1))
            return token;
        await tokenLock.WaitAsync(cancellationToken);
        try
        {
            if (token is not null && expiresAt > DateTimeOffset.UtcNow.AddMinutes(1))
                return token;
            using var response = await clients.CreateClient(nameof(GatewaySessionRevoker))
                .PostAsJsonAsync(new Uri(baseUri, "oauth/token"), new
                {
                    client_id = clientId,
                    client_secret = clientSecret,
                    audience,
                    grant_type = "client_credentials"
                }, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new HttpRequestException($"Auth0 session-revocation token request failed with HTTP {(int)response.StatusCode}.");
            var value = await response.Content.ReadFromJsonAsync<TokenResponse>(cancellationToken: cancellationToken);
            if (value is null || string.IsNullOrWhiteSpace(value.AccessToken) || value.ExpiresIn <= 0)
                throw new HttpRequestException("Auth0 returned an invalid session-revocation token response.");
            token = value.AccessToken;
            expiresAt = DateTimeOffset.UtcNow.AddSeconds(value.ExpiresIn);
            return token;
        }
        finally
        {
            tokenLock.Release();
        }
    }

    public ValueTask DisposeAsync()
    {
        tokenLock.Dispose();
        return ValueTask.CompletedTask;
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");

    private sealed record TokenResponse(
        [property: JsonPropertyName("access_token")] string AccessToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);
}

public sealed class SessionRevocationWorker(
    AccountsStore accounts,
    IIdentityProviderAdmin identityProvider,
    GatewaySessionRevoker gateway,
    IConfiguration configuration,
    RevocationWorkerHealth health,
    ILogger<SessionRevocationWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var issuer = configuration["Security:Authority"]
            ?? throw new InvalidOperationException("Security:Authority must be configured.");
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        do
        {
            var failed = false;
            IReadOnlyList<AccountsStore.PendingRevocation> pending;
            try
            {
                pending = await accounts.GetPendingRevocationsAsync(100, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                logger.LogError("Could not read the session revocation queue ({ErrorType}).",
                    exception.GetType().Name);
                health.SetPendingFailure();
                continue;
            }

            foreach (var item in pending)
            {
                try
                {
                    await accounts.UnderRevocationLockAsync(item.UserAccountId, async ct =>
                    {
                        if (!await accounts.IsRevocationPendingForDisabledAccountAsync(
                                item.Id, item.UserAccountId, ct))
                            return false;

                        try
                        {
                            var userId = await accounts.FindAuth0SubjectAsync(
                                item.UserAccountId, issuer, ct);
                            if (userId is null)
                                throw new InvalidOperationException("The disabled account has no Auth0 identity.");
                            await identityProvider.BlockUserAsync(userId, true, ct);
                            await identityProvider.RevokeRefreshTokensAsync(userId, ct);
                            await gateway.RevokeUserAsync(item.UserAccountId, ct);
                            await accounts.CompleteRevocationAsync(item.Id, ct);
                            return true;
                        }
                        catch (OperationCanceledException) when (ct.IsCancellationRequested)
                        {
                            throw;
                        }
                        catch (Exception exception)
                        {
                            failed = true;
                            await accounts.FailRevocationAsync(
                                item.Id, exception.GetType().Name, ct);
                            logger.LogWarning("Session revocation attempt failed for an account ({ErrorType}).",
                                exception.GetType().Name);
                            return false;
                        }
                    }, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception exception)
                {
                    failed = true;
                    logger.LogWarning("Session revocation attempt failed for an account ({ErrorType}).",
                        exception.GetType().Name);
                }
            }

            if (failed)
                health.SetPendingFailure();
            else
            {
                try
                {
                    if (await accounts.CountPendingRevocationsAsync(stoppingToken) == 0)
                        health.ClearFailures();
                    else
                        health.SetPendingFailure();
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception exception)
                {
                    logger.LogError("Could not verify the session revocation queue ({ErrorType}).",
                        exception.GetType().Name);
                    health.SetPendingFailure();
                }
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

}

public sealed class AuditRetentionWorker(
    AccountsStore accounts,
    ILogger<AuditRetentionWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(24));
        do
        {
            try
            {
                var deleted = await accounts.DeleteExpiredAuditRowsAsync(stoppingToken);
                if (deleted > 0)
                    logger.LogInformation("Removed {Count} expired account audit records.", deleted);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                logger.LogError("Account audit retention failed ({ErrorType}).", exception.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
