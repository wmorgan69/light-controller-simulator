using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Serialization;
using Devices.Security;

public sealed record AccountIdentityLookupResponse(Guid UserId, string Status);

public interface IAccountsIdentityLookup
{
    Task<Guid?> FindActiveUserIdAsync(HttpContext context, CancellationToken cancellationToken);
}

public sealed class AccountsIdentityLookup(
    IHttpClientFactory httpClientFactory,
    IConfiguration configuration,
    IHostEnvironment environment) : IAccountsIdentityLookup
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly Uri accountsBaseUri = ValidateBaseUri(configuration["Accounts:BaseUrl"], environment.EnvironmentName);

    public async Task<Guid?> FindActiveUserIdAsync(HttpContext context, CancellationToken cancellationToken)
    {
        if (PermissionAuthorization.IsMachineToken(context.User))
            return null;

        var authorization = context.Request.Headers.Authorization.ToString();
        if (!AuthenticationHeaderValue.TryParse(authorization, out var bearer) ||
            !string.Equals(bearer.Scheme, "Bearer", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrWhiteSpace(bearer.Parameter))
            return null;

        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(accountsBaseUri, "/api/accounts/me"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer.Parameter);
        using var response = await httpClientFactory.CreateClient("accounts-identity")
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized)
            return null;
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Accounts identity lookup returned {(int)response.StatusCode}.");

        var identity = await response.Content.ReadFromJsonAsync<AccountIdentityLookupResponse>(
            JsonOptions, cancellationToken);
        if (identity is null || identity.UserId == Guid.Empty ||
            !string.Equals(identity.Status, "active", StringComparison.Ordinal))
            throw new InvalidDataException("Accounts identity lookup returned an invalid active-user response.");
        return identity.UserId;
    }

    public static Uri ValidateBaseUri(string? value, string environmentName)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || !string.IsNullOrEmpty(uri.UserInfo) ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment))
            throw new InvalidOperationException("Accounts:BaseUrl must be an absolute HTTP(S) URL without credentials or query data.");
        if (uri.Scheme != Uri.UriSchemeHttps &&
            !string.Equals(environmentName, "Development", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(environmentName, "Testing", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Accounts:BaseUrl must use HTTPS outside Development and Testing.");
        return uri;
    }
}

public sealed record CreateBuildingRequest
{
    public required string Name { get; init; }
    public double? Latitude { get; init; }
    public double? Longitude { get; init; }
}

public sealed record BuildingListItem(Guid Id, string Name);
public sealed record BuildingCreatedResponse(Guid Id, string Name, double? Latitude, double? Longitude);
