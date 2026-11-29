using Devices.Gateway.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;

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
        Assert.Contains("/dist/app.js", await response.Content.ReadAsStringAsync());
        Assert.Equal(System.Net.HttpStatusCode.NotFound, (await client.GetAsync("/api/accounts/users")).StatusCode);
    }
}
