using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;

public interface IAccountInvitationClient
{
    Task ProvisionAsync(string email, CancellationToken cancellationToken);
}

public sealed class AccountInvitationClient(
    IHttpClientFactory clients,
    IConfiguration configuration,
    IHostEnvironment environment) : IAccountInvitationClient
{
    private readonly Uri accountsBaseUri = AccountsIdentityLookup.ValidateBaseUri(
        configuration["Accounts:BaseUrl"], environment.EnvironmentName);
    private readonly Uri tokenBaseUri = TokenBaseUri(configuration, environment);
    private readonly string clientId = Required(configuration, "Auth0:BuildingInvitationClientId");
    private readonly string clientSecret = Required(configuration, "Auth0:BuildingInvitationClientSecret");
    private readonly string audience = Required(configuration, "Security:Audience");
    private readonly SemaphoreSlim tokenLock = new(1, 1);
    private string? token;
    private DateTimeOffset expiresAt;

    public async Task ProvisionAsync(string email, CancellationToken cancellationToken)
    {
        var accessToken = await GetTokenAsync(cancellationToken);
        using var request = new HttpRequestMessage(HttpMethod.Post,
            new Uri(accountsBaseUri, "/internal/accounts/invitations"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        request.Content = JsonContent.Create(new { email });
        using var response = await clients.CreateClient(nameof(AccountInvitationClient))
            .SendAsync(request, cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Account invitation provisioning returned HTTP {(int)response.StatusCode}.");
    }

    private async Task<string> GetTokenAsync(CancellationToken cancellationToken)
    {
        await tokenLock.WaitAsync(cancellationToken);
        try
        {
            if (token is not null && expiresAt > DateTimeOffset.UtcNow.AddMinutes(1))
                return token;
            token = null;
            expiresAt = default;
            using var response = await clients.CreateClient(nameof(AccountInvitationClient))
                .PostAsJsonAsync(new Uri(tokenBaseUri, "oauth/token"), new
                {
                    client_id = clientId,
                    client_secret = clientSecret,
                    audience,
                    scope = "accounts:invite",
                    grant_type = "client_credentials"
                }, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new HttpRequestException($"Invitation token request returned HTTP {(int)response.StatusCode}.");
            var value = await response.Content.ReadFromJsonAsync<TokenResponse>(cancellationToken: cancellationToken);
            if (value is null || string.IsNullOrWhiteSpace(value.AccessToken) ||
                value.AccessToken.Any(char.IsWhiteSpace) || value.AccessToken.Length > 65536 ||
                value.ExpiresIn <= 5)
                throw new HttpRequestException("The identity provider returned an invalid invitation token.");
            token = value.AccessToken;
            expiresAt = DateTimeOffset.UtcNow.AddSeconds(value.ExpiresIn);
            return token;
        }
        finally
        {
            tokenLock.Release();
        }
    }

    private static Uri TokenBaseUri(IConfiguration configuration, IHostEnvironment environment)
    {
        var testUrl = configuration["Auth0:BaseUrl"];
        if (!string.IsNullOrWhiteSpace(testUrl) && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("Auth0:BaseUrl may be configured only for the test issuer.");
        var value = string.IsNullOrWhiteSpace(testUrl)
            ? $"https://{Required(configuration, "Auth0:Domain")}/"
            : testUrl;
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            !string.IsNullOrEmpty(uri.UserInfo) || !string.IsNullOrEmpty(uri.Query) ||
            !string.IsNullOrEmpty(uri.Fragment) ||
            (uri.Scheme != Uri.UriSchemeHttps && !(environment.IsEnvironment("Testing") && uri.Scheme == Uri.UriSchemeHttp)))
            throw new InvalidOperationException("The invitation token endpoint must use HTTPS outside tests.");
        return new Uri(uri.AbsoluteUri.TrimEnd('/') + "/", UriKind.Absolute);
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");

    private sealed record TokenResponse(
        [property: JsonPropertyName("access_token")] string AccessToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);
}
