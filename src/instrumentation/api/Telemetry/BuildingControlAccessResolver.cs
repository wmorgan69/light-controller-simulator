using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Devices.Security;
using Microsoft.Extensions.Hosting;

public sealed class BuildingControlAccessResolver : IBuildingAccessResolver
{
    private static readonly TimeSpan CacheLifetime = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan AccessTimeout = TimeSpan.FromSeconds(2);
    private const int MaximumCacheEntries = 4096;
    private const int MaximumResponseBytes = 1024;
    private const string ClientName = "building-control-access";

    private readonly IHttpClientFactory clients;
    private readonly Uri baseUri;
    private readonly TimeProvider clock;
    private readonly object cacheLock = new();
    private readonly Dictionary<CacheKey, CacheEntry> cache = new();
    private long nextLookupId;

    public BuildingControlAccessResolver(
        IConfiguration configuration,
        IHttpClientFactory clients,
        IHttpContextAccessor contextAccessor,
        IHostEnvironment environment,
        TimeProvider? clock = null)
    {
        this.clients = clients;
        this.contextAccessor = contextAccessor;
        this.clock = clock ?? TimeProvider.System;
        var value = configuration["Telemetry:SimulatorBaseUrl"];
        if (!Uri.TryCreate(value, UriKind.Absolute, out var parsedBaseUri) ||
            parsedBaseUri.Scheme is not ("http" or "https") ||
            !string.IsNullOrEmpty(parsedBaseUri.UserInfo) ||
            !string.IsNullOrEmpty(parsedBaseUri.Query) ||
            !string.IsNullOrEmpty(parsedBaseUri.Fragment))
            throw new InvalidOperationException(
                "Telemetry:SimulatorBaseUrl must be an absolute HTTP(S) URL without credentials, query data, or a fragment.");
        if (parsedBaseUri.Scheme != Uri.UriSchemeHttps &&
            !environment.IsDevelopment() && !environment.IsEnvironment("Testing"))
            throw new InvalidOperationException(
                "Telemetry:SimulatorBaseUrl must use HTTPS outside Development and Testing.");
        baseUri = parsedBaseUri.AbsoluteUri.EndsWith("/", StringComparison.Ordinal)
            ? parsedBaseUri
            : new Uri(parsedBaseUri.AbsoluteUri + "/", UriKind.Absolute);
    }

    private readonly IHttpContextAccessor contextAccessor;

    public async Task<BuildingRole?> GetRoleAsync(
        Guid buildingId,
        Guid userAccountId,
        CancellationToken cancellationToken)
    {
        if (buildingId == Guid.Empty || userAccountId == Guid.Empty)
            throw new ArgumentException("Building and user account IDs are required.");

        var key = new CacheKey(userAccountId, buildingId);
        long lookupStarted;
        long lookupId;
        lock (cacheLock)
        {
            lookupStarted = clock.GetTimestamp();
            if (cache.TryGetValue(key, out var cached))
            {
                if (IsFresh(cached, lookupStarted)) return cached.Role;
                cache.Remove(key);
            }
            lookupId = ++nextLookupId;
        }

        BuildingRole? role;
        using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
        {
            timeout.CancelAfter(AccessTimeout);
            try
            {
                role = await FetchRoleAsync(buildingId, timeout.Token);
            }
            catch (OperationCanceledException exception) when (!cancellationToken.IsCancellationRequested)
            {
                throw new BuildingAccessUnavailableException(
                    "The Building Control access lookup timed out.", exception);
            }
        }
        lock (cacheLock)
        {
            var now = clock.GetTimestamp();
            if (cache.TryGetValue(key, out var current) &&
                current.LookupId > lookupId && IsFresh(current, now))
                return current.Role;
            if (clock.GetElapsedTime(lookupStarted, now) >= CacheLifetime)
                throw new BuildingAccessUnavailableException("The access lookup result expired before it could be used.");

            foreach (var expired in cache.Where(pair => !IsFresh(pair.Value, now))
                         .Select(pair => pair.Key).ToArray())
                cache.Remove(expired);
            if (cache.Count >= MaximumCacheEntries && !cache.ContainsKey(key))
            {
                var oldest = cache.MinBy(pair => pair.Value.LookupId).Key;
                cache.Remove(oldest);
            }
            cache[key] = new(role, lookupStarted, lookupId);
        }

        return role;
    }

    private bool IsFresh(CacheEntry entry, long now) =>
        clock.GetElapsedTime(entry.LookupStarted, now) < CacheLifetime;

    private async Task<BuildingRole?> FetchRoleAsync(Guid buildingId, CancellationToken cancellationToken)
    {
        var authorization = contextAccessor.HttpContext?.Request.Headers.Authorization.ToString();
        if (!AuthenticationHeaderValue.TryParse(authorization, out var bearer) ||
            !string.Equals(bearer.Scheme, "Bearer", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrWhiteSpace(bearer.Parameter))
            throw new BuildingAccessUnavailableException("A validated user bearer token is required.");

        using var request = new HttpRequestMessage(
            HttpMethod.Get, new Uri(baseUri, $"api/buildings/{buildingId:D}/access"));
        request.Headers.Authorization = bearer;
        using var response = await clients.CreateClient(ClientName)
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        if (response.StatusCode != HttpStatusCode.OK)
            throw new BuildingAccessUnavailableException(
                $"Building Control access lookup returned HTTP {(int)response.StatusCode}.");

        var bytes = await ReadBoundedAsync(response, cancellationToken);
        try
        {
            using var document = JsonDocument.Parse(bytes);
            if (!document.RootElement.TryGetProperty("role", out var roleElement) ||
                roleElement.ValueKind != JsonValueKind.String ||
                !TryParseRole(roleElement.GetString(), out var role))
                throw new InvalidDataException("Building Control returned an invalid access role.");
            return role;
        }
        catch (JsonException exception)
        {
            throw new BuildingAccessUnavailableException(
                "Building Control returned an invalid access response.", exception);
        }
        catch (InvalidDataException exception)
        {
            throw new BuildingAccessUnavailableException(
                "Building Control returned an invalid access response.", exception);
        }
    }

    private static async Task<byte[]> ReadBoundedAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken)
    {
        if (response.Content.Headers.ContentLength is > MaximumResponseBytes)
            throw new BuildingAccessUnavailableException("The access response exceeded its size limit.");

        await using var source = await response.Content.ReadAsStreamAsync(cancellationToken);
        using var output = new MemoryStream();
        var buffer = new byte[256];
        while (true)
        {
            var read = await source.ReadAsync(buffer.AsMemory(0,
                Math.Min(buffer.Length, MaximumResponseBytes + 1 - (int)output.Length)), cancellationToken);
            if (read == 0) break;
            output.Write(buffer, 0, read);
            if (output.Length > MaximumResponseBytes)
                throw new BuildingAccessUnavailableException("The access response exceeded its size limit.");
        }
        return output.ToArray();
    }

    private static bool TryParseRole(string? value, out BuildingRole role)
    {
        role = value switch
        {
            "viewer" => BuildingRole.Viewer,
            "operator" => BuildingRole.Operator,
            "editor" => BuildingRole.Editor,
            "owner" => BuildingRole.Owner,
            _ => (BuildingRole)(-1)
        };
        return Enum.IsDefined(role);
    }

    private sealed record CacheKey(Guid UserAccountId, Guid BuildingId);
    private sealed record CacheEntry(BuildingRole? Role, long LookupStarted, long LookupId);
}
