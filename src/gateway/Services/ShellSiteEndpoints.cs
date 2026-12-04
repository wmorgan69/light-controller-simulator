using System.Text.Json.Serialization;

namespace Devices.Gateway.Services;

/// <summary>Public map tile and attribution configuration for the shell.</summary>
public sealed record MapLayerConfiguration(string TileUrl, string AttributionText, string AttributionUrl, int TileSize, int MaximumLevel);

public sealed record MapConfigurationResponse(
    string TileUrl,
    string AttributionText,
    string AttributionUrl,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Provider = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? TileSize = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? MaximumLevel = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MapLayerConfiguration? Satellite = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] MapLayerConfiguration? Hybrid = null);

public static class ShellSiteEndpoints
{
    private const string DefaultTileUrl = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
    private const string DefaultAttributionText = "\u00a9 OpenStreetMap contributors";
    private const string DefaultAttributionUrl = "https://www.openstreetmap.org/copyright";

    public static WebApplication MapShellSite(this WebApplication app)
    {
        var configuration = CreateMapConfiguration(app.Configuration);

        app.MapGet("/users", (IWebHostEnvironment environment) =>
                Results.File(
                    environment.WebRootFileProvider.GetFileInfo("index.html").CreateReadStream(),
                    "text/html; charset=utf-8"))
            .AllowAnonymous()
            .WithName("UserManagementSite");
        app.MapGet("/map/config", (HttpContext context) =>
            {
                context.Response.Headers.CacheControl = "no-store";
                return TypedResults.Ok(configuration);
            })
            .AllowAnonymous()
            .WithName("MapConfiguration")
            .WithSummary("Get the public map tile URL template.");
        return app;
    }

    private static MapConfigurationResponse CreateMapConfiguration(IConfiguration configuration)
    {
        var apiKey = configuration["MAPTILER_API_KEY"];
        if (!string.IsNullOrWhiteSpace(apiKey))
        {
            if (apiKey.Length is < 8 or > 128 ||
                apiKey.Any(character => !char.IsAsciiLetterOrDigit(character)) ||
                apiKey.Contains("placeholder", StringComparison.OrdinalIgnoreCase) ||
                apiKey.StartsWith("yourapikey", StringComparison.OrdinalIgnoreCase) ||
                apiKey.StartsWith("yourmaptiler", StringComparison.OrdinalIgnoreCase) ||
                apiKey.StartsWith("changeme", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("MAPTILER_API_KEY must contain a valid public MapTiler API key.");

            const string text = "\u00a9 MapTiler";
            const string url = "https://www.maptiler.com/copyright/";
            return new MapConfigurationResponse(
                $"https://api.maptiler.com/maps/streets-v4/256/{{z}}/{{x}}/{{y}}@2x.png?key={apiKey}",
                text, url, "maptiler", 512, 19,
                new MapLayerConfiguration(
                    $"https://api.maptiler.com/maps/satellite-v4/{{z}}/{{x}}/{{y}}.jpg?key={apiKey}",
                    text, url, 512, 20),
                new MapLayerConfiguration(
                    $"https://api.maptiler.com/maps/hybrid-v4/{{z}}/{{x}}/{{y}}@2x.jpg?key={apiKey}",
                    text, url, 1024, 22));
        }

        var tileUrl = configuration["Map:TileUrl"] ?? DefaultTileUrl;
        var expandedUrl = tileUrl.Replace("{z}", "0", StringComparison.Ordinal)
            .Replace("{x}", "0", StringComparison.Ordinal)
            .Replace("{y}", "0", StringComparison.Ordinal);
        if (tileUrl.Any(char.IsWhiteSpace) || tileUrl.Any(char.IsControl) ||
            !tileUrl.Contains("{z}", StringComparison.Ordinal) ||
            !tileUrl.Contains("{x}", StringComparison.Ordinal) ||
            !tileUrl.Contains("{y}", StringComparison.Ordinal) ||
            expandedUrl.Contains('{') || expandedUrl.Contains('}') ||
            !Uri.TryCreate(expandedUrl, UriKind.Absolute, out var uri) ||
            uri.Scheme != Uri.UriSchemeHttps || !string.IsNullOrEmpty(uri.UserInfo) ||
            !string.IsNullOrEmpty(uri.Fragment))
            throw new InvalidOperationException("Map:TileUrl must be an HTTPS tile URL containing {z}, {x}, and {y}, without credentials or a fragment.");

        var configuredText = configuration["Map:AttributionText"];
        var configuredUrl = configuration["Map:AttributionUrl"];
        if ((configuredText is null) != (configuredUrl is null) ||
            (tileUrl != DefaultTileUrl && configuredText is null))
            throw new InvalidOperationException("A custom map tile URL requires both Map:AttributionText and Map:AttributionUrl.");
        var attributionText = (configuredText ?? DefaultAttributionText).Trim();
        var attributionUrl = configuredUrl ?? DefaultAttributionUrl;
        if (attributionText.Length is 0 or > 200 || attributionText.Any(char.IsControl) ||
            attributionUrl.Any(char.IsWhiteSpace) || attributionUrl.Any(char.IsControl) ||
            !Uri.TryCreate(attributionUrl, UriKind.Absolute, out var attributionUri) ||
            attributionUri.Scheme != Uri.UriSchemeHttps || !string.IsNullOrEmpty(attributionUri.UserInfo))
            throw new InvalidOperationException("Map attribution requires a nonblank label and an HTTPS URL without credentials.");

        return new MapConfigurationResponse(tileUrl, attributionText, attributionUrl);
    }
}
