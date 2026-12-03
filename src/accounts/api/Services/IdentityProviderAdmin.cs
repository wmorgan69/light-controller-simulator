using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Devices.Accounts.Api.Models;
using Microsoft.Extensions.Hosting;

namespace Devices.Accounts.Api.Services;

public interface IIdentityProviderAdmin
{
    Task<string> EnsureInvitedUserAsync(
        string email,
        string name,
        Guid accountId,
        CancellationToken cancellationToken);

    Task<bool> EnsureAccountIdAsync(string userId, Guid accountId, CancellationToken cancellationToken);
    Task SendPasswordChangeEmailAsync(string email, CancellationToken cancellationToken);
    Task BlockUserAsync(string userId, bool blocked, CancellationToken cancellationToken);
    Task RevokeRefreshTokensAsync(string userId, CancellationToken cancellationToken);
    Task<Auth0UserProfile> GetUserAsync(string userId, CancellationToken cancellationToken);
    Task AssignAdminRoleAsync(string userId, CancellationToken cancellationToken);
    Task AssignBuildingCreatorRoleAsync(string userId, CancellationToken cancellationToken);
    Task<IReadOnlyList<string>> GetAdminUserIdsAsync(CancellationToken cancellationToken);
}

public sealed class IdentityProviderAdmin : IIdentityProviderAdmin
{
    private readonly IHttpClientFactory clients;
    private readonly string domain;
    private readonly Uri baseUri;
    private readonly string gatewayClientId;
    private readonly string managementClientId;
    private readonly string clientSecret;
    private readonly string managementAudience;
    private readonly string databaseConnection;
    private readonly string apiAudience;
    private readonly string adminRoleId;
    private readonly string buildingCreatorRoleId;
    private readonly SemaphoreSlim tokenLock = new(1, 1);
    private string? managementToken;
    private DateTimeOffset managementTokenExpiresAt;

    public IdentityProviderAdmin(
        IConfiguration configuration,
        IHttpClientFactory clients,
        IHostEnvironment environment)
    {
        this.clients = clients;
        domain = Required(configuration, "Auth0:Domain");
        gatewayClientId = Required(configuration, "Auth0:ClientId");
        managementClientId = Required(configuration, "Auth0:ManagementClientId");
        clientSecret = Required(configuration, "Auth0:ManagementClientSecret");
        managementAudience = Required(configuration, "Auth0:ManagementAudience");
        databaseConnection = Required(configuration, "Auth0:DatabaseConnection");
        apiAudience = Required(configuration, "Security:Audience");
        adminRoleId = Required(configuration, "Auth0:AdminRoleId");
        buildingCreatorRoleId = Required(configuration, "Auth0:BuildingCreatorRoleId");
        if (string.Equals(adminRoleId, buildingCreatorRoleId, StringComparison.Ordinal))
            throw new InvalidOperationException(
                "Auth0:BuildingCreatorRoleId must be different from Auth0:AdminRoleId.");
        if (domain.Contains("://", StringComparison.Ordinal) ||
            domain.Contains('/', StringComparison.Ordinal) ||
            domain.Contains('@', StringComparison.Ordinal))
            throw new InvalidOperationException("Auth0:Domain must be a tenant host name without a scheme or path.");
        var testBaseUri = configuration["Auth0:BaseUrl"];
        if (!string.IsNullOrWhiteSpace(testBaseUri) && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException("Auth0:BaseUrl may be configured only for the test OIDC issuer.");
        baseUri = string.IsNullOrWhiteSpace(testBaseUri)
            ? new Uri($"https://{domain}/")
            : new Uri(testBaseUri.EndsWith('/') ? testBaseUri : $"{testBaseUri}/");
    }

    public async Task<string> EnsureInvitedUserAsync(
        string email,
        string name,
        Guid accountId,
        CancellationToken cancellationToken)
    {
        var users = await ManagementAsync(
            HttpMethod.Get,
            $"/api/v2/users-by-email?email={Uri.EscapeDataString(email)}",
            null,
            cancellationToken);

        foreach (var user in users.EnumerateArray())
        {
            if (!HasDatabaseIdentity(user))
                continue;
            var userId = user.GetProperty("user_id").GetString();
            if (!string.IsNullOrWhiteSpace(userId))
            {
                if (!user.TryGetProperty("app_metadata", out var metadata) ||
                    metadata.ValueKind != JsonValueKind.Object ||
                    !metadata.TryGetProperty("user_account_id", out var accountIdValue) ||
                    accountIdValue.ValueKind != JsonValueKind.String ||
                    !Guid.TryParse(accountIdValue.GetString(), out var existingAccountId) ||
                    existingAccountId != accountId)
                    throw new IdentityProviderException("An existing provider identity cannot be linked automatically.");
                await SetInvitationMetadataAsync(userId, cancellationToken);
                return userId;
            }
        }

        var randomPassword = Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));
        var created = await ManagementAsync(
            HttpMethod.Post,
            "/api/v2/users",
            new
            {
                connection = databaseConnection,
                email,
                name,
                password = randomPassword,
                email_verified = false,
                app_metadata = new { needsInvitation = true, user_account_id = accountId.ToString("D") }
            },
            cancellationToken);
        var createdId = created.GetProperty("user_id").GetString();
        if (string.IsNullOrWhiteSpace(createdId))
            throw new IdentityProviderException("Auth0 did not return a user identifier.");
        return createdId;
    }

    public async Task<bool> EnsureAccountIdAsync(
        string userId, Guid accountId, CancellationToken cancellationToken)
    {
        var existing = await ManagementAsync(
            HttpMethod.Get, $"/api/v2/users/{Uri.EscapeDataString(userId)}", null, cancellationToken);
        if (existing.TryGetProperty("app_metadata", out var metadata) &&
            metadata.ValueKind == JsonValueKind.Object &&
            metadata.TryGetProperty("user_account_id", out var value) &&
            value.ValueKind == JsonValueKind.String &&
            Guid.TryParse(value.GetString(), out var actual) && actual == accountId)
            return false;

        _ = await ManagementAsync(
            HttpMethod.Patch, $"/api/v2/users/{Uri.EscapeDataString(userId)}",
            new { app_metadata = new { user_account_id = accountId.ToString("D") } }, cancellationToken);
        return true;
    }

    public async Task SendPasswordChangeEmailAsync(string email, CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "dbconnections/change_password"))
        {
            Content = JsonContent.Create(new
            {
                client_id = gatewayClientId,
                connection = databaseConnection,
                email
            })
        };
        using var response = await SendProviderRequestAsync(
            () => clients.CreateClient(nameof(IdentityProviderAdmin)).SendAsync(request, cancellationToken),
            "Auth0 password-change email request",
            cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new IdentityProviderException(
                $"Auth0 password-change email request failed with HTTP {(int)response.StatusCode}.");
    }

    public async Task BlockUserAsync(string userId, bool blocked, CancellationToken cancellationToken)
    {
        _ = await ManagementAsync(
            HttpMethod.Patch,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}",
            new { blocked },
            cancellationToken);
    }

    public async Task RevokeRefreshTokensAsync(string userId, CancellationToken cancellationToken)
    {
        _ = await ManagementAsync(
            HttpMethod.Post,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}/revoke-refresh-tokens",
            new { },
            cancellationToken);
    }

    public async Task<Auth0UserProfile> GetUserAsync(
        string userId,
        CancellationToken cancellationToken)
    {
        var user = await ManagementAsync(
            HttpMethod.Get,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}",
            null,
            cancellationToken);
        var id = user.GetProperty("user_id").GetString()
            ?? throw new IdentityProviderException("Auth0 returned a user without an identifier.");
        var email = user.TryGetProperty("email", out var emailValue) ? emailValue.GetString() : null;
        var name = user.TryGetProperty("name", out var nameValue) ? nameValue.GetString() : null;
        var verified = user.TryGetProperty("email_verified", out var verifiedValue) &&
            verifiedValue.ValueKind == JsonValueKind.True;
        if (string.IsNullOrWhiteSpace(email) || string.IsNullOrWhiteSpace(name) || !verified)
            throw new IdentityProviderException("The selected Auth0 administrator must have a verified email and name.");
        return new(id, name, email, verified);
    }

    public async Task AssignAdminRoleAsync(string userId, CancellationToken cancellationToken)
    {
        _ = await ManagementAsync(
            HttpMethod.Post,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}/roles",
            new { roles = new[] { adminRoleId } },
            cancellationToken);
    }

    public async Task AssignBuildingCreatorRoleAsync(string userId, CancellationToken cancellationToken)
    {
        var permissions = await ManagementAsync(
            HttpMethod.Get,
            $"/api/v2/roles/{Uri.EscapeDataString(buildingCreatorRoleId)}/permissions?per_page=100&page=0",
            null,
            cancellationToken);
        if (permissions.ValueKind != JsonValueKind.Array || permissions.GetArrayLength() != 1 ||
            !IsBuildingCreatorPermission(permissions[0]))
            throw new IdentityProviderException(
                "The configured building creator role must grant only buildings:create on the configured API.");

        _ = await ManagementAsync(
            HttpMethod.Post,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}/roles",
            new { roles = new[] { buildingCreatorRoleId } },
            cancellationToken);
    }

    public async Task<IReadOnlyList<string>> GetAdminUserIdsAsync(CancellationToken cancellationToken)
    {
        var results = new List<string>();
        for (var page = 0; page < 20; page++)
        {
            var users = await ManagementAsync(
                HttpMethod.Get,
                $"/api/v2/roles/{Uri.EscapeDataString(adminRoleId)}/users?per_page=100&page={page}",
                null,
                cancellationToken);
            var pageUsers = users.EnumerateArray()
                .Select(user => user.TryGetProperty("user_id", out var id) ? id.GetString() : null)
                .Where(id => !string.IsNullOrWhiteSpace(id))
                .Select(id => id!)
                .ToArray();
            results.AddRange(pageUsers);
            if (pageUsers.Length < 100)
                return results;
        }

        throw new IdentityProviderException("Auth0 returned too many administrator role assignments.");
    }

    private bool IsBuildingCreatorPermission(JsonElement permission) =>
        permission.ValueKind == JsonValueKind.Object &&
        permission.TryGetProperty("resource_server_identifier", out var resourceServer) &&
        resourceServer.ValueKind == JsonValueKind.String &&
        string.Equals(resourceServer.GetString(), apiAudience, StringComparison.Ordinal) &&
        permission.TryGetProperty("permission_name", out var permissionName) &&
        permissionName.ValueKind == JsonValueKind.String &&
        string.Equals(permissionName.GetString(), "buildings:create", StringComparison.Ordinal);

    private async Task SetInvitationMetadataAsync(string userId, CancellationToken cancellationToken)
    {
        var existing = await ManagementAsync(
            HttpMethod.Get,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}",
            null,
            cancellationToken);
        var metadata = existing.TryGetProperty("app_metadata", out var appMetadata) &&
            appMetadata.ValueKind == JsonValueKind.Object
                ? JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(appMetadata.GetRawText()) ?? []
                : [];
        metadata["needsInvitation"] = JsonSerializer.SerializeToElement(true);
        _ = await ManagementAsync(
            HttpMethod.Patch,
            $"/api/v2/users/{Uri.EscapeDataString(userId)}",
            new { app_metadata = metadata },
            cancellationToken);
    }

    private bool HasDatabaseIdentity(JsonElement user) =>
        user.TryGetProperty("identities", out var identities) &&
        identities.ValueKind == JsonValueKind.Array &&
        identities.EnumerateArray().Any(identity =>
            identity.TryGetProperty("connection", out var connection) &&
            string.Equals(connection.GetString(), databaseConnection, StringComparison.Ordinal));

    private async Task<JsonElement> ManagementAsync(
        HttpMethod method,
        string path,
        object? body,
        CancellationToken cancellationToken)
    {
        var token = await GetManagementTokenAsync(cancellationToken);
        using var request = new HttpRequestMessage(method, new Uri(baseUri, path.TrimStart('/')));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (body is not null)
            request.Content = JsonContent.Create(body);
        using var response = await SendProviderRequestAsync(
            () => clients.CreateClient(nameof(IdentityProviderAdmin)).SendAsync(request, cancellationToken),
            "Auth0 Management API request",
            cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new IdentityProviderException($"Auth0 Management API failed with HTTP {(int)response.StatusCode}.");
        if (response.StatusCode == HttpStatusCode.NoContent ||
            response.Content.Headers.ContentLength == 0)
            return JsonDocument.Parse("{}").RootElement.Clone();
        try
        {
            using var document = await JsonDocument.ParseAsync(
                await response.Content.ReadAsStreamAsync(cancellationToken), cancellationToken: cancellationToken);
            return document.RootElement.Clone();
        }
        catch (JsonException exception)
        {
            throw new IdentityProviderException("Auth0 Management API returned an invalid JSON response.", exception);
        }
    }

    private async Task<string> GetManagementTokenAsync(CancellationToken cancellationToken)
    {
        if (managementToken is not null && managementTokenExpiresAt > DateTimeOffset.UtcNow.AddMinutes(1))
            return managementToken;

        await tokenLock.WaitAsync(cancellationToken);
        try
        {
            if (managementToken is not null && managementTokenExpiresAt > DateTimeOffset.UtcNow.AddMinutes(1))
                return managementToken;

            using var response = await SendProviderRequestAsync(
                () => clients.CreateClient(nameof(IdentityProviderAdmin)).PostAsJsonAsync(
                new Uri(baseUri, "oauth/token"),
                new
                {
                    client_id = managementClientId,
                    client_secret = clientSecret,
                    audience = managementAudience,
                    grant_type = "client_credentials"
                }, cancellationToken),
                "Auth0 Management API token request",
                cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new IdentityProviderException(
                    $"Auth0 Management API token request failed with HTTP {(int)response.StatusCode}.");
            var token = await response.Content.ReadFromJsonAsync<ManagementTokenResponse>(
                cancellationToken: cancellationToken);
            if (token is null || string.IsNullOrWhiteSpace(token.AccessToken) || token.ExpiresIn <= 0)
                throw new IdentityProviderException("Auth0 returned an invalid Management API token response.");
            managementToken = token.AccessToken;
            managementTokenExpiresAt = DateTimeOffset.UtcNow.AddSeconds(token.ExpiresIn);
            return managementToken;
        }
        finally
        {
            tokenLock.Release();
        }
    }

    private static async Task<HttpResponseMessage> SendProviderRequestAsync(
        Func<Task<HttpResponseMessage>> send,
        string operation,
        CancellationToken cancellationToken)
    {
        try
        {
            return await send();
        }
        catch (HttpRequestException exception)
        {
            throw new IdentityProviderException($"{operation} failed.", exception);
        }
        catch (OperationCanceledException exception) when (!cancellationToken.IsCancellationRequested)
        {
            throw new IdentityProviderException($"{operation} timed out.", exception);
        }
    }

    private static string Required(IConfiguration configuration, string key) =>
        !string.IsNullOrWhiteSpace(configuration[key])
            ? configuration[key]!
            : throw new InvalidOperationException($"{key} must be configured.");

    private sealed record ManagementTokenResponse(
        [property: System.Text.Json.Serialization.JsonPropertyName("access_token")] string AccessToken,
        [property: System.Text.Json.Serialization.JsonPropertyName("expires_in")] int ExpiresIn);
}

public sealed class IdentityProviderException(string message, Exception? innerException = null)
    : Exception(message, innerException);
