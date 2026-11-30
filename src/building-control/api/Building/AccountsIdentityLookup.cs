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

    public static bool IsDependencyFailure(Exception exception, CancellationToken requestCancellation) =>
        exception is HttpRequestException or InvalidDataException or JsonException ||
        exception is OperationCanceledException && !requestCancellation.IsCancellationRequested;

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
        var client = httpClientFactory.CreateClient("accounts-identity");
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized)
            return null;
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException($"Accounts identity lookup returned {(int)response.StatusCode}.");

        using var bodyTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        bodyTimeout.CancelAfter(client.Timeout);
        var identity = await response.Content.ReadFromJsonAsync<AccountIdentityLookupResponse>(
            JsonOptions, bodyTimeout.Token);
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

public sealed record UpdateBuildingDetailsRequest(string? Name, double? Latitude, double? Longitude, string? DetailsRevision);
public sealed record ReconcileBuildingDetailsRequest(string? DetailsRevision);

public static class BuildingDetailsValidation
{
    public static bool TryParseRevision(string? value, out long revision)
    {
        revision = 0;
        return !string.IsNullOrEmpty(value) &&
            value.All(character => character is >= '0' and <= '9') &&
            long.TryParse(value, System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out revision) && revision > 0;
    }

    public static bool IsValid(string? name, double? latitude, double? longitude) =>
        !string.IsNullOrWhiteSpace(name) && name.Length <= 200 && !name.Contains('\0') &&
        (latitude is null) == (longitude is null) &&
        (latitude is not { } lat || double.IsFinite(lat) && lat is >= -90 and <= 90) &&
        (longitude is not { } lon || double.IsFinite(lon) && lon is >= -180 and <= 180);
}

public sealed record BuildingListItem(Guid Id, string Name);
public sealed record BuildingCreatedResponse(Guid Id, string Name, double? Latitude, double? Longitude, string DetailsRevision);
