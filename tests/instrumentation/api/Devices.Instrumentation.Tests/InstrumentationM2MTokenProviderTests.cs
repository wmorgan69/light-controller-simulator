using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

public sealed class InstrumentationM2MTokenProviderTests
{
    [Fact]
    public async Task TokenAcquisitionIsSingleFlightCachedAndRestrictedToPollingPermission()
    {
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var calls = 0;
        using var http = new HttpClient(new Handler(async request =>
        {
            Interlocked.Increment(ref calls);
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("http://issuer.test/oauth/token", request.RequestUri!.ToString());
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync());
            Assert.Equal("instrumentation-client", body.RootElement.GetProperty("client_id").GetString());
            Assert.Equal("instrumentation-secret", body.RootElement.GetProperty("client_secret").GetString());
            Assert.Equal("https://devices-api.test", body.RootElement.GetProperty("audience").GetString());
            Assert.Equal("simulator:read", body.RootElement.GetProperty("scope").GetString());
            Assert.Equal("client_credentials", body.RootElement.GetProperty("grant_type").GetString());
            return JsonResponse(HttpStatusCode.OK, """{"access_token":"token-one","expires_in":120}""");
        }));
        var provider = CreateProvider(http, clock);

        var tokens = await Task.WhenAll(Enumerable.Range(0, 12)
            .Select(_ => provider.GetTokenAsync(CancellationToken.None)));
        Assert.All(tokens, token => Assert.Equal("token-one", token));
        Assert.Equal(1, calls);
        Assert.Equal("token-one", await provider.GetTokenAsync(CancellationToken.None));
        Assert.Equal(1, calls);

        clock.Advance(TimeSpan.FromSeconds(61));
        Assert.Equal("token-one", await provider.GetTokenAsync(CancellationToken.None));
        Assert.Equal(2, calls);
    }

    [Fact]
    public async Task RefreshFailureDoesNotReturnTheNearExpiryCachedTokenAndCanRecover()
    {
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var calls = 0;
        using var http = new HttpClient(new Handler(_ =>
        {
            calls++;
            return Task.FromResult(calls switch
            {
                1 => JsonResponse(HttpStatusCode.OK, """{"access_token":"token-one","expires_in":120}"""),
                2 => JsonResponse(HttpStatusCode.ServiceUnavailable, "identity provider unavailable"),
                _ => JsonResponse(HttpStatusCode.OK, """{"access_token":"token-two","expires_in":120}""")
            });
        }));
        var provider = CreateProvider(http, clock);

        Assert.Equal("token-one", await provider.GetTokenAsync(CancellationToken.None));
        clock.Advance(TimeSpan.FromSeconds(61));
        var failure = await Assert.ThrowsAsync<HttpRequestException>(
            () => provider.GetTokenAsync(CancellationToken.None));
        Assert.Contains("HTTP 503", failure.Message);
        Assert.DoesNotContain("instrumentation-secret", failure.ToString());
        Assert.Equal("token-two", await provider.GetTokenAsync(CancellationToken.None));
        Assert.Equal(3, calls);
    }

    [Fact]
    public void MissingCredentialsOrProductionHttpIssuerFailClosed()
    {
        using var http = new HttpClient(new Handler(_ =>
            Task.FromResult(JsonResponse(HttpStatusCode.OK, """{"access_token":"token","expires_in":600}"""))));
        var missing = new ConfigurationBuilder().Build();
        Assert.Throws<InvalidOperationException>(() =>
            new InstrumentationM2MTokenProvider(missing, new ClientFactory(http), new TestEnvironment()));

        var unsafeIssuer = Configuration(new Dictionary<string, string?>
        {
            ["Auth0:BaseUrl"] = "http://issuer.test/"
        });
        Assert.Throws<InvalidOperationException>(() =>
            new InstrumentationM2MTokenProvider(unsafeIssuer, new ClientFactory(http), new TestEnvironment("Production")));
    }

    private static InstrumentationM2MTokenProvider CreateProvider(HttpClient http, TestClock clock) =>
        new(Configuration(), new ClientFactory(http), new TestEnvironment(), clock);

    private static IConfiguration Configuration(IReadOnlyDictionary<string, string?>? extra = null)
    {
        var settings = new Dictionary<string, string?>
        {
            ["Auth0:Domain"] = "issuer.test",
            ["Auth0:BaseUrl"] = "http://issuer.test/",
            ["Auth0:InstrumentationClientId"] = "instrumentation-client",
            ["Auth0:InstrumentationClientSecret"] = "instrumentation-secret",
            ["Security:Audience"] = "https://devices-api.test"
        };
        if (extra is not null)
            foreach (var item in extra)
                settings[item.Key] = item.Value;
        return new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body) };

    private sealed class Handler(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken) => send(request);
    }

    private sealed class ClientFactory(HttpClient client) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => client;
    }

    private sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset current = now;
        public override DateTimeOffset GetUtcNow() => current;
        public void Advance(TimeSpan amount) => current += amount;
    }

    private sealed class TestEnvironment(string name = "Testing") : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = name;
        public string ApplicationName { get; set; } = "InstrumentationM2MTokenProviderTests";
        public string ContentRootPath { get; set; } = Environment.CurrentDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
