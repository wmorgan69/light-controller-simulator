using Devices.Gateway.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using System.Net;
using System.Net.Http.Json;

public sealed class ShellSiteEndpointsTests
{
    [Fact]
    public async Task UserManagementServesShellWithoutCatchingApiRoutes()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null &&
               !File.Exists(Path.Combine(directory.FullName, "src", "gateway", "wwwroot", "index.html")))
            directory = directory.Parent;
        Assert.NotNull(directory);

        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        using var files = new PhysicalFileProvider(
            Path.Combine(directory.FullName, "src", "gateway", "wwwroot"));
        app.Environment.WebRootFileProvider = files;
        app.MapShellSite();
        await app.StartAsync();
        var addresses = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses;
        using var client = new HttpClient { BaseAddress = new Uri(Assert.Single(addresses)) };

        using var response = await client.GetAsync("/users?source=dashboard");
        Assert.Equal(System.Net.HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        var html = await response.Content.ReadAsStringAsync();
        Assert.Contains("/dist/app.js", html);
        Assert.Contains("strict-origin-when-cross-origin", html);
        Assert.Equal(System.Net.HttpStatusCode.NotFound, (await client.GetAsync("/api/accounts/users")).StatusCode);
    }

    [Theory]
    [InlineData(null, null, null, "https://tile.openstreetmap.org/{z}/{x}/{y}.png", "\u00a9 OpenStreetMap contributors", "https://www.openstreetmap.org/copyright")]
    [InlineData("https://maps.example.test/{z}/{x}/{y}.png", "Example map", "https://maps.example.test/credit", "https://maps.example.test/{z}/{x}/{y}.png", "Example map", "https://maps.example.test/credit")]
    public async Task MapConfigurationReturnsTheValidatedTileTemplate(
        string? configured, string? text, string? url, string expected, string expectedText, string expectedUrl)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Configuration["Map:TileUrl"] = configured;
        builder.Configuration["Map:AttributionText"] = text;
        builder.Configuration["Map:AttributionUrl"] = url;
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var app = builder.Build();
        app.MapShellSite();
        await app.StartAsync();
        var addresses = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses;
        using var client = new HttpClient { BaseAddress = new Uri(Assert.Single(addresses)) };

        using var response = await client.GetAsync("/map/config");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        var configuration = await response.Content.ReadFromJsonAsync<MapConfigurationResponse>();
        Assert.Equal(expected, configuration?.TileUrl);
        Assert.Equal(expectedText, configuration?.AttributionText);
        Assert.Equal(expectedUrl, configuration?.AttributionUrl);
    }

    [Theory]
    [InlineData("")]
    [InlineData(" https://maps.example.test/{z}/{x}/{y}.png")]
    [InlineData("http://maps.example.test/{z}/{x}/{y}.png")]
    [InlineData("https://user:password@maps.example.test/{z}/{x}/{y}.png")]
    [InlineData("https://maps.example.test/{z}/{x}.png")]
    [InlineData("https://maps.example.test/{z}/{x}/{y}.png#fragment")]
    [InlineData("https://maps.example.test/{z}/{x}/{y}/{token}.png")]
    public void InvalidTileConfigurationFailsExplicitly(string configured)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Configuration["Map:TileUrl"] = configured;
        var app = builder.Build();
        Assert.Throws<InvalidOperationException>(() => app.MapShellSite());
    }

    [Theory]
    [InlineData("https://maps.example.test/{z}/{x}/{y}.png", null, null)]
    [InlineData(null, "Example map", null)]
    [InlineData(null, "", "https://maps.example.test/credit")]
    [InlineData(null, "Example map", "javascript:alert(1)")]
    public void InvalidAttributionFailsExplicitly(string? tileUrl, string? text, string? url)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Configuration["Map:TileUrl"] = tileUrl;
        builder.Configuration["Map:AttributionText"] = text;
        builder.Configuration["Map:AttributionUrl"] = url;
        var app = builder.Build();
        Assert.Throws<InvalidOperationException>(() => app.MapShellSite());
    }
}
