using Devices.Gateway.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Primitives;
using System.Net;
using System.Text;

public sealed class SpaDocumentEndpointsTests
{
    [Theory]
    [InlineData("/")]
    [InlineData("/users")]
    [InlineData("/people")]
    [InlineData("/people/")]
    [InlineData("/building-control")]
    [InlineData("/building-control/")]
    [InlineData("/instrumentation")]
    [InlineData("/instrumentation/")]
    public async Task SupportedDocumentRoutesServeTheGatewayShell(string path)
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);

        using var response = await GetDocumentAsync(client, path);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("/dist/app.js", await response.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData("/unknown/page")]
    [InlineData("/unknown/page.html")]
    [InlineData("/unknown/page.HTM")]
    [InlineData("/people/unknown")]
    [InlineData("/building-control/unknown/page")]
    [InlineData("/building-control/unknown/page.html")]
    [InlineData("/instrumentation/unknown/page")]
    public async Task UnknownDocumentRoutesServeNotFoundShellWithHttp404(string path)
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);

        using var response = await GetDocumentAsync(client, path);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("id=\"root\"",
            await response.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData("/dist/missing.js")]
    [InlineData("/dist/missing")]
    [InlineData("/dist/missing.html")]
    [InlineData("/building-control/dist/missing")]
    [InlineData("/building-control/dist/missing.html")]
    [InlineData("/instrumentation/missing.css")]
    [InlineData("/api/missing")]
    [InlineData("/api/missing.html")]
    [InlineData("/auth/missing")]
    [InlineData("/internal/missing")]
    [InlineData("/map/missing")]
    public async Task MissingAssetsAndApiOrAuthPathsAreNeverRewrittenToTheShell(string path)
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);

        using var response = await GetDocumentAsync(client, path);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Null(response.Content.Headers.ContentType);
        Assert.Equal(string.Empty, await response.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task NonDocumentRequestsDoNotReceiveTheShell()
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);
        using var request = new HttpRequestMessage(HttpMethod.Get, "/unknown/page");
        request.Headers.Accept.ParseAdd("application/json");

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Null(response.Content.Headers.ContentType);
        Assert.Equal(string.Empty, await response.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData("/people")]
    [InlineData("/people/")]
    public async Task PeopleAccessDocumentSupportsHeadWithoutCachingAccountState(string path)
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);
        using var request = new HttpRequestMessage(HttpMethod.Head, path);

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.True(response.Content.Headers.ContentLength > 0);
        Assert.Equal(string.Empty, await response.Content.ReadAsStringAsync());
    }

    [Theory]
    [InlineData("/building-control/dist/microsite.js")]
    [InlineData("/instrumentation/dist/microsite.js")]
    public async Task SiteAssetsRemainServedBeforeEndpointRouting(string path)
    {
        await using var app = await StartApplicationAsync();
        using var client = CreateClient(app);

        using var response = await client.GetAsync(path);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/javascript", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal("export const contractVersion = 1;", await response.Content.ReadAsStringAsync());
    }

    private static async Task<WebApplication> StartApplicationAsync()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null &&
               !File.Exists(Path.Combine(directory.FullName, "src", "gateway", "wwwroot", "index.html")))
            directory = directory.Parent;
        Assert.NotNull(directory);

        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var app = builder.Build();
        app.Environment.WebRootFileProvider = new PhysicalFileProvider(
            Path.Combine(directory.FullName, "src", "gateway", "wwwroot"));
        app.UseDefaultFiles();
        app.UseStaticFiles();
        app.UseStaticFiles(new StaticFileOptions
        {
            FileProvider = new SiteFileProvider(),
            RequestPath = "/building-control"
        });
        app.UseStaticFiles(new StaticFileOptions
        {
            FileProvider = new SiteFileProvider(),
            RequestPath = "/instrumentation"
        });
        app.UseRouting();
        app.MapShellSite();
        app.MapSpaDocuments();
        await app.StartAsync();
        return app;
    }

    private static HttpClient CreateClient(WebApplication app)
    {
        var addresses = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses;
        return new HttpClient { BaseAddress = new Uri(Assert.Single(addresses)) };
    }

    private static async Task<HttpResponseMessage> GetDocumentAsync(HttpClient client, string path)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Accept.ParseAdd("text/html");
        return await client.SendAsync(request);
    }

    private sealed class SiteFileProvider : IFileProvider
    {
        public IFileInfo GetFileInfo(string subpath) => subpath.TrimStart('/') switch
        {
            "index.html" => new SiteFile("index.html", "<html>Standalone site entry, not the gateway shell</html>"),
            "dist/microsite.js" => new SiteFile("microsite.js", "export const contractVersion = 1;"),
            _ => new NotFoundFileInfo(subpath)
        };

        public IDirectoryContents GetDirectoryContents(string subpath) => NotFoundDirectoryContents.Singleton;
        public IChangeToken Watch(string filter) => NullChangeToken.Singleton;
    }

    private sealed class SiteFile(string name, string content) : IFileInfo
    {
        private readonly byte[] bytes = Encoding.UTF8.GetBytes(content);
        public bool Exists => true;
        public long Length => bytes.Length;
        public string? PhysicalPath => null;
        public string Name => name;
        public DateTimeOffset LastModified => DateTimeOffset.UnixEpoch;
        public bool IsDirectory => false;
        public Stream CreateReadStream() => new MemoryStream(bytes, writable: false);
    }
}
