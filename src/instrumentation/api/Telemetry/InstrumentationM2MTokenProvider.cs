using System.Net.Http.Json;
using System.Text.Json.Serialization;

public interface IInstrumentationM2MTokenProvider
{
    Task<string> GetTokenAsync(CancellationToken cancellationToken);
}

public sealed class InstrumentationM2MTokenProvider : IInstrumentationM2MTokenProvider
{
    private readonly IHttpClientFactory clients;
    private readonly Uri tokenBaseUri;
    private readonly string clientId;
    private readonly string clientSecret;
    private readonly string audience;
    private readonly TimeProvider clock;
    private readonly SemaphoreSlim tokenLock = new(1, 1);
    private string? token;
    private DateTimeOffset expiresAt;

    public InstrumentationM2MTokenProvider(
        IConfiguration configuration,
        IHttpClientFactory clients,
        IHostEnvironment environment,
        TimeProvider? clock = null)
    {
        this.clients = clients;
        this.clock = clock ?? TimeProvider.System;
        clientId = Required(configuration, "Auth0:InstrumentationClientId");
        clientSecret = Required(configuration, "Auth0:InstrumentationClientSecret");
        audience = Required(configuration, "Security:Audience");

        var testBaseUri = configuration["Auth0:BaseUrl"];
        if (!string.IsNullOrWhiteSpace(testBaseUri) && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("Auth0:BaseUrl may be configured only for the test OIDC issuer.");
        var domain = Required(configuration, "Auth0:Domain");
        tokenBaseUri = string.IsNullOrWhiteSpace(testBaseUri)
            ? new Uri($"https://{domain}/")
            : new Uri(testBaseUri.EndsWith('/') ? testBaseUri : $"{testBaseUri}/");
        if (!tokenBaseUri.IsAbsoluteUri || tokenBaseUri.UserInfo.Length != 0 ||
            (tokenBaseUri.Scheme != Uri.UriSchemeHttps && !environment.IsEnvironment("Testing")))
            throw new InvalidOperationException("The instrumentation token endpoint must use HTTPS outside tests.");
    }

    public async Task<string> GetTokenAsync(CancellationToken cancellationToken)
    {
        if (IsFresh()) return token!;
        await tokenLock.WaitAsync(cancellationToken);
        try
        {
            if (IsFresh()) return token!;

            token = null;
            expiresAt = default;
            using var response = await clients.CreateClient(nameof(InstrumentationM2MTokenProvider))
                .PostAsJsonAsync(new Uri(tokenBaseUri, "oauth/token"), new
                {
                    client_id = clientId,
                    client_secret = clientSecret,
                    audience,
                    scope = "simulator:read",
                    grant_type = "client_credentials"
                }, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new HttpRequestException(
                    $"Instrumentation M2M token request failed with HTTP {(int)response.StatusCode}.");

            var value = await response.Content.ReadFromJsonAsync<TokenResponse>(
                cancellationToken: cancellationToken);
            if (value is null || string.IsNullOrWhiteSpace(value.AccessToken) ||
                value.AccessToken.Any(char.IsWhiteSpace) || value.AccessToken.Length > 65536 ||
                value.ExpiresIn <= 5)
                throw new HttpRequestException("The identity provider returned an invalid instrumentation token response.");

            token = value.AccessToken;
            expiresAt = clock.GetUtcNow().AddSeconds(value.ExpiresIn);
            return token;
        }
        finally
        {
            tokenLock.Release();
        }
    }

    private bool IsFresh() =>
        token is not null && expiresAt > clock.GetUtcNow().AddSeconds(60);

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");

    private sealed record TokenResponse(
        [property: JsonPropertyName("access_token")] string AccessToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn);
}
