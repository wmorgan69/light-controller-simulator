using Devices.Gateway.Services;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.DependencyInjection;
using System.Net;

public sealed class SpaSessionAuthenticationTests
{
    [Theory]
    [InlineData("/auth/session-context")]
    [InlineData("/AUTH/SESSION-CONTEXT/")]
    public async Task UnauthenticatedBootstrapReturns401WithoutRedirect(string path)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton<IDataProtectionProvider>(new EphemeralDataProtectionProvider());
        builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options =>
            {
                options.LoginPath = "/login-must-not-be-used";
                options.Events = new BffCookieEvents(new UnusedRefreshService());
            });
        builder.Services.AddAuthorization();
        await using var app = builder.Build();
        app.UseRouting();
        app.UseAuthentication();
        app.UseAuthorization();
        SpaSessionBindingEndpoints.Map(app);
        await app.StartAsync();
        var addresses = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses;
        using var handler = new HttpClientHandler { AllowAutoRedirect = false };
        using var client = new HttpClient(handler) { BaseAddress = new Uri(Assert.Single(addresses)) };
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Accept.ParseAdd("text/html");

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(response.Headers.Location);
    }

    private sealed class UnusedRefreshService : ITokenRefreshService
    {
        public Task<bool> RefreshIfNeededAsync(
            string sessionKey,
            Microsoft.AspNetCore.Authentication.AuthenticationProperties properties,
            CancellationToken cancellationToken) =>
            throw new InvalidOperationException("An anonymous request must not refresh a session.");
    }
}
