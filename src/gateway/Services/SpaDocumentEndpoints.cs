using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Headers;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.FileProviders;

namespace Devices.Gateway.Services;

public static class SpaDocumentEndpoints
{
    private static readonly string[] DocumentMethods = [HttpMethods.Get, HttpMethods.Head];

    public static WebApplication MapSpaDocuments(this WebApplication app)
    {
        app.MapGet("/", ServeShellAsync)
            .AllowAnonymous();

        app.MapMethods("/people", DocumentMethods, ServeShellAsync)
            .AllowAnonymous();

        app.MapMethods("/building-control/{**sitePath}", DocumentMethods, ServeSiteDocumentAsync)
            .AllowAnonymous();
        app.MapMethods("/instrumentation/{**sitePath}", DocumentMethods, ServeSiteDocumentAsync)
            .AllowAnonymous();

        app.MapFallback("/{**path}", ServeUnknownDocumentAsync)
            .AllowAnonymous();

        return app;
    }

    private static async Task ServeSiteDocumentAsync(HttpContext context, string? sitePath)
    {
        if (string.IsNullOrEmpty(sitePath))
        {
            await WriteShellAsync(context, StatusCodes.Status200OK);
            return;
        }

        var siteResourcePath = new PathString($"/{sitePath}");
        if (!IsAssetPath(siteResourcePath) &&
            IsDocumentNavigation(context.Request))
        {
            await WriteShellAsync(context, StatusCodes.Status404NotFound);
            return;
        }

        context.Response.StatusCode = StatusCodes.Status404NotFound;
    }

    private static async Task ServeUnknownDocumentAsync(HttpContext context)
    {
        var path = context.Request.Path;
        if (IsReservedPath(path) || !IsDocumentNavigation(context.Request))
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        await WriteShellAsync(context, StatusCodes.Status404NotFound);
    }

    private static bool IsDocumentNavigation(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method))
            return false;
        var extension = Path.GetExtension(request.Path.Value ?? string.Empty);
        if (extension.Length > 0 &&
            !string.Equals(extension, ".html", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(extension, ".htm", StringComparison.OrdinalIgnoreCase))
            return false;

        var accepts = request.GetTypedHeaders().Accept;
        return accepts?.Any(value =>
            string.Equals(value.MediaType.Value, "text/html", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(value.MediaType.Value, "application/xhtml+xml", StringComparison.OrdinalIgnoreCase)) == true;
    }

    private static bool IsReservedPath(PathString path) =>
        path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/auth", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/internal", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/map", StringComparison.OrdinalIgnoreCase) ||
        IsAssetPath(path);

    private static bool IsAssetPath(PathString path) =>
        path.StartsWithSegments("/dist", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/assets", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/static", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/images", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/fonts", StringComparison.OrdinalIgnoreCase) ||
        path.StartsWithSegments("/icons", StringComparison.OrdinalIgnoreCase);

    private static Task ServeShellAsync(HttpContext context) =>
        WriteShellAsync(context, StatusCodes.Status200OK);

    private static async Task WriteShellAsync(HttpContext context, int statusCode)
    {
        var environment = context.RequestServices.GetRequiredService<IWebHostEnvironment>();
        IFileInfo shell = environment.WebRootFileProvider.GetFileInfo("index.html");
        if (!shell.Exists || shell.IsDirectory)
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "text/html; charset=utf-8";
        context.Response.ContentLength = shell.Length;
        context.Response.Headers.CacheControl = "no-store";
        if (HttpMethods.IsHead(context.Request.Method))
            return;

        await using var stream = shell.CreateReadStream();
        await stream.CopyToAsync(context.Response.Body, context.RequestAborted);
    }
}
