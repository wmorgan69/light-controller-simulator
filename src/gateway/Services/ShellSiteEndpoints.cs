namespace Devices.Gateway.Services;

/// <summary>Public map tile and attribution configuration for the shell.</summary>
public sealed record MapConfigurationResponse(string TileUrl, string AttributionText, string AttributionUrl);

public static class ShellSiteEndpoints
{
    private const string DefaultTileUrl = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
    private const string DefaultAttributionText = "\u00a9 OpenStreetMap contributors";
    private const string DefaultAttributionUrl = "https://www.openstreetmap.org/copyright";

    public static WebApplication MapShellSite(this WebApplication app)
    {
        var tileUrl = app.Configuration["Map:TileUrl"] ?? DefaultTileUrl;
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

        var configuredText = app.Configuration["Map:AttributionText"];
        var configuredUrl = app.Configuration["Map:AttributionUrl"];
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

        app.MapGet("/users", (IWebHostEnvironment environment) =>
                Results.File(
                    environment.WebRootFileProvider.GetFileInfo("index.html").CreateReadStream(),
                    "text/html; charset=utf-8"))
            .AllowAnonymous()
            .WithName("UserManagementSite");
        app.MapGet("/map/config", (HttpContext context) =>
            {
                context.Response.Headers.CacheControl = "no-store";
                return TypedResults.Ok(new MapConfigurationResponse(tileUrl, attributionText, attributionUrl));
            })
            .AllowAnonymous()
            .WithName("MapConfiguration")
            .WithSummary("Get the public map tile URL template.");
        return app;
    }
}
