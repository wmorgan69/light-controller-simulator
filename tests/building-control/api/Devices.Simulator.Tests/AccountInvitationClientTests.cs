using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

public sealed class AccountInvitationClientTests
{
    [Fact]
    public async Task UsesDedicatedPermissionAndReusesTokenForProvisioning()
    {
        var tokenCalls = 0;
        var accountCalls = 0;
        using var http = new HttpClient(new Handler(async request =>
        {
            if (request.RequestUri!.Host == "issuer.test")
            {
                tokenCalls++;
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync());
                Assert.Equal("accounts:invite", body.RootElement.GetProperty("scope").GetString());
                Assert.Equal("invitation-client", body.RootElement.GetProperty("client_id").GetString());
                return Response(HttpStatusCode.OK, """{"access_token":"test-token","expires_in":120}""");
            }
            accountCalls++;
            Assert.Equal("/internal/accounts/invitations", request.RequestUri.AbsolutePath);
            Assert.Equal("Bearer", request.Headers.Authorization?.Scheme);
            Assert.Equal("test-token", request.Headers.Authorization?.Parameter);
            using var payload = JsonDocument.Parse(await request.Content!.ReadAsStringAsync());
            Assert.Equal("person@example.test", payload.RootElement.GetProperty("email").GetString());
            return Response(HttpStatusCode.NoContent, "");
        }));
        var client = Create(http);
        await client.ProvisionAsync("person@example.test", CancellationToken.None);
        await client.ProvisionAsync("person@example.test", CancellationToken.None);
        Assert.Equal(1, tokenCalls);
        Assert.Equal(2, accountCalls);
    }

    [Fact]
    public async Task ProviderAndAccountFailuresAreExplicitAndDoNotIncludePayloads()
    {
        using var http = new HttpClient(new Handler(request =>
            Task.FromResult(request.RequestUri!.Host == "issuer.test"
                ? Response(HttpStatusCode.OK, """{"access_token":"test-token","expires_in":120}""")
                : Response(HttpStatusCode.ServiceUnavailable, "sensitive response"))));
        var exception = await Assert.ThrowsAsync<HttpRequestException>(
            () => Create(http).ProvisionAsync("person@example.test", CancellationToken.None));
        Assert.Contains("503", exception.Message);
        Assert.DoesNotContain("person@example.test", exception.ToString());
        Assert.DoesNotContain("sensitive response", exception.ToString());
    }

    [Fact]
    public void MissingCredentialsOrUnsafeProductionUrlsFailClosed()
    {
        using var http = new HttpClient(new Handler(_ => Task.FromResult(Response(HttpStatusCode.NoContent, ""))));
        Assert.Throws<InvalidOperationException>(() =>
            new AccountInvitationClient(new Factory(http), new ConfigurationBuilder().Build(), new TestEnvironment()));
        Assert.Throws<InvalidOperationException>(() =>
            new AccountInvitationClient(new Factory(http), Configuration(), new TestEnvironment("Production")));
    }

    private static AccountInvitationClient Create(HttpClient http) =>
        new(new Factory(http), Configuration(), new TestEnvironment());

    private static IConfiguration Configuration() => new ConfigurationBuilder().AddInMemoryCollection(
        new Dictionary<string, string?>
        {
            ["Accounts:BaseUrl"] = "http://accounts.test/",
            ["Auth0:BaseUrl"] = "http://issuer.test/",
            ["Auth0:BuildingInvitationClientId"] = "invitation-client",
            ["Auth0:BuildingInvitationClientSecret"] = "invitation-secret",
            ["Security:Audience"] = "https://devices-api.test"
        }).Build();

    private static HttpResponseMessage Response(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body) };

    private sealed class Handler(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            send(request);
    }

    private sealed class Factory(HttpClient http) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => http;
    }

    private sealed class TestEnvironment(string name = "Testing") : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = nameof(AccountInvitationClientTests);
        public string ContentRootPath { get; set; } = Environment.CurrentDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
