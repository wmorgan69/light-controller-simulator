using System.Net;
using System.Net.Http.Headers;
using Devices.Security;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

public sealed class BuildingControlAccessResolverTests
{
    private static readonly Guid BuildingOne = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c516");
    private static readonly Guid BuildingTwo = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c517");
    private static readonly Guid UserOne = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c518");
    private static readonly Guid UserTwo = Guid.Parse("0195b7d0-96d1-7b11-9d8a-7744b0d1c519");

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    [InlineData("Other")]
    public void HttpIsRejectedOutsideDevelopmentAndTesting(string environment)
    {
        using var client = new HttpClient(new QueueHandler());
        var exception = Assert.Throws<InvalidOperationException>(() =>
            CreateConfiguredResolver(client, new HttpContextAccessor(), "http://building-control.test", environment));
        Assert.Contains("HTTPS", exception.Message);
    }

    [Theory]
    [InlineData("Development", "http://building-control.test/base", "http")]
    [InlineData("Testing", "http://building-control.test/base", "http")]
    [InlineData("Production", "https://building-control.test/base", "https")]
    [InlineData("Staging", "https://building-control.test/base", "https")]
    public async Task ValidBaseUrlsForwardBearerUsingConfiguredTransport(
        string environment, string baseUrl, string expectedScheme)
    {
        var handler = new QueueHandler(Ok("""{"role":"viewer"}"""));
        using var client = new HttpClient(handler);
        var context = new HttpContextAccessor();
        var resolver = CreateConfiguredResolver(client, context, baseUrl, environment);
        SetRequest(context, "validated-token");

        Assert.Equal(BuildingRole.Viewer, await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        var request = Assert.Single(handler.Requests);
        var uri = new Uri(request.Uri);
        Assert.Equal(expectedScheme, uri.Scheme);
        Assert.Equal($"/base/api/buildings/{BuildingOne:D}/access", uri.AbsolutePath);
        Assert.Equal("Bearer validated-token", request.Authorization);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData(" ")]
    [InlineData("not-a-url")]
    [InlineData("/relative")]
    [InlineData("ftp://building-control.test")]
    [InlineData("https://user:password@building-control.test")]
    [InlineData("https://building-control.test/?token=secret")]
    [InlineData("https://building-control.test/#fragment")]
    public void MissingOrUnsafeBaseUrlsAreRejected(string? url)
    {
        using var client = new HttpClient(new QueueHandler());
        Assert.Throws<InvalidOperationException>(() =>
            CreateConfiguredResolver(client, new HttpContextAccessor(), url, "Production"));
    }

    [Theory]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void MissingBaseUrlIsNotDefaultedEvenLocally(string environment)
    {
        using var client = new HttpClient(new QueueHandler());
        Assert.Throws<InvalidOperationException>(() =>
            CreateConfiguredResolver(client, new HttpContextAccessor(), null, environment));
    }

    [Fact]
    public async Task PositiveAndNegativeDecisionsAreScopedToUserAndBuildingAndExpireAtThirtySeconds()
    {
        var handler = new QueueHandler(
            Ok("""{"role":"viewer"}"""),
            Ok("""{"role":"editor"}"""),
            new(HttpStatusCode.NotFound),
            Ok("""{"role":"owner"}"""),
            new(HttpStatusCode.NotFound));
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var resolver = CreateResolver(client, context, clock);

        SetRequest(context, "token-one");
        Assert.Equal(BuildingRole.Viewer, await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        SetRequest(context, "ignored-cached-token");
        Assert.Equal(BuildingRole.Viewer, await resolver.GetRoleAsync(BuildingOne, UserOne, default));

        SetRequest(context, "token-one-building-two");
        Assert.Equal(BuildingRole.Editor, await resolver.GetRoleAsync(BuildingTwo, UserOne, default));
        SetRequest(context, "token-two");
        Assert.Null(await resolver.GetRoleAsync(BuildingOne, UserTwo, default));
        Assert.Null(await resolver.GetRoleAsync(BuildingOne, UserTwo, default));
        Assert.Equal(3, handler.Requests.Count);
        Assert.Equal("Bearer token-one", handler.Requests[0].Authorization);
        Assert.Equal("Bearer token-one-building-two", handler.Requests[1].Authorization);
        Assert.Equal("Bearer token-two", handler.Requests[2].Authorization);

        clock.Advance(TimeSpan.FromSeconds(30));
        SetRequest(context, "token-after-expiry");
        Assert.Equal(BuildingRole.Owner, await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        SetRequest(context, "token-two-after-expiry");
        Assert.Null(await resolver.GetRoleAsync(BuildingOne, UserTwo, default));
        Assert.Equal(5, handler.Requests.Count);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OlderConcurrentResponseCannotOverwriteNewerAccessDecision(bool olderWasMember)
    {
        var handler = new OutOfOrderHandler(olderWasMember);
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var resolver = CreateResolver(client, context, clock);
        SetRequest(context, "user-token");

        var older = resolver.GetRoleAsync(BuildingOne, UserOne, default);
        await handler.FirstRequestStarted.Task;
        clock.Advance(TimeSpan.FromSeconds(1));
        var newer = await resolver.GetRoleAsync(BuildingOne, UserOne, default);
        handler.CompleteFirst.SetResult();
        var olderResult = await older;

        var expected = olderWasMember ? (BuildingRole?)null : BuildingRole.Viewer;
        Assert.Equal(expected, newer);
        Assert.Equal(expected, olderResult);
        Assert.Equal(expected, await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.RequestCount);
    }

    [Fact]
    public async Task CacheAgeBeginsBeforeTheLookupNotAfterTheResponse()
    {
        var handler = new OutOfOrderHandler(olderWasMember: true);
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var resolver = CreateResolver(client, context, clock);
        SetRequest(context, "user-token");

        var lookup = resolver.GetRoleAsync(BuildingOne, UserOne, default);
        await handler.FirstRequestStarted.Task;
        clock.Advance(TimeSpan.FromSeconds(29));
        handler.CompleteFirst.SetResult();
        Assert.Equal(BuildingRole.Viewer, await lookup);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Null(await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.RequestCount);
    }

    [Fact]
    public async Task ResponseAlreadyThirtySecondsOldIsNotUsedOrCached()
    {
        var handler = new OutOfOrderHandler(olderWasMember: true);
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var clock = new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var resolver = CreateResolver(client, context, clock);
        SetRequest(context, "user-token");

        var lookup = resolver.GetRoleAsync(BuildingOne, UserOne, default);
        await handler.FirstRequestStarted.Task;
        clock.Advance(TimeSpan.FromSeconds(30));
        handler.CompleteFirst.SetResult();
        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(() => lookup);
        Assert.Null(await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.RequestCount);
    }

    [Fact]
    public async Task NetworkFailuresAreNotCachedAndNeverBecomeAccessGrants()
    {
        var handler = new QueueHandler(
            new(HttpStatusCode.ServiceUnavailable),
            Ok("""{"role":"operator"}"""));
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var resolver = CreateResolver(client, context);
        SetRequest(context, "user-token");

        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(
            () => resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(BuildingRole.Operator,
            await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task TimedOutLookupsAreNotCachedAndLaterSuccessIsRevalidated()
    {
        var handler = new TimeoutThenSuccessHandler();
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var resolver = CreateResolver(client, context);
        SetRequest(context, "user-token");

        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(
            () => resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(BuildingRole.Viewer,
            await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.RequestCount);
    }

    [Theory]
    [InlineData("""{"role":"admin"}""")]
    [InlineData("""{"wrong":"viewer"}""")]
    [InlineData("{")]
    public async Task InvalidAccessResponsesFailClosedAndAreNotCached(string body)
    {
        var handler = new QueueHandler(Ok(body), Ok("""{"role":"viewer"}"""));
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var resolver = CreateResolver(client, context);
        SetRequest(context, "user-token");

        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(
            () => resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(BuildingRole.Viewer,
            await resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task MissingBearerTokenFailsWithoutCallingBuildingControl()
    {
        var handler = new QueueHandler(Ok("""{"role":"viewer"}"""));
        var context = new HttpContextAccessor { HttpContext = new DefaultHttpContext() };
        using var client = new HttpClient(handler);
        var resolver = CreateResolver(client, context);

        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(
            () => resolver.GetRoleAsync(BuildingOne, UserOne, default));
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task OversizedResponsesFailClosed()
    {
        var handler = new QueueHandler(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"role\":\"viewer\",\"padding\":\"" +
                new string('x', 1100) + "\"}")
        });
        var context = new HttpContextAccessor();
        using var client = new HttpClient(handler);
        var resolver = CreateResolver(client, context);
        SetRequest(context, "user-token");

        await Assert.ThrowsAsync<BuildingAccessUnavailableException>(
            () => resolver.GetRoleAsync(BuildingOne, UserOne, default));
    }

    private static BuildingControlAccessResolver CreateResolver(
        HttpClient client,
        IHttpContextAccessor context,
        TimeProvider? clock = null) =>
        CreateConfiguredResolver(client, context, "http://building-control.test", "Testing", clock);

    private static BuildingControlAccessResolver CreateConfiguredResolver(
        HttpClient client,
        IHttpContextAccessor context,
        string? baseUrl,
        string environment,
        TimeProvider? clock = null)
    {
        var resolverClock = clock ?? new TestClock(DateTimeOffset.Parse("2026-01-01T00:00:00Z"));
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?>
            {
                ["Telemetry:SimulatorBaseUrl"] = baseUrl
            }).Build();
        return new(configuration, new TestHttpClientFactory(client), context,
            new TestEnvironment { EnvironmentName = environment }, resolverClock);
    }

    private static void SetRequest(HttpContextAccessor accessor, string token)
    {
        var context = new DefaultHttpContext();
        context.Request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token).ToString();
        accessor.HttpContext = context;
    }

    private static HttpResponseMessage Ok(string json) =>
        new(HttpStatusCode.OK) { Content = new StringContent(json) };

    private sealed class TestHttpClientFactory(HttpClient client) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => client;
    }

    private sealed class TestEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "InstrumentationTests";
        public string ContentRootPath { get; set; } = "";
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class QueueHandler(params HttpResponseMessage[] responses) : HttpMessageHandler
    {
        private readonly Queue<HttpResponseMessage> queue = new(responses);
        public List<CapturedRequest> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            Requests.Add(new(request.RequestUri!.ToString(), request.Headers.Authorization?.ToString()));
            return queue.Count > 0
                ? Task.FromResult(queue.Dequeue())
                : Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError));
        }
    }

    private sealed class TimeoutThenSuccessHandler : HttpMessageHandler
    {
        public int RequestCount { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            RequestCount++;
            return RequestCount == 1
                ? Task.FromException<HttpResponseMessage>(new TaskCanceledException("simulated timeout"))
                : Task.FromResult(Ok("""{"role":"viewer"}"""));
        }
    }

    private sealed class OutOfOrderHandler(bool olderWasMember) : HttpMessageHandler
    {
        private int requestCount;
        public int RequestCount => Volatile.Read(ref requestCount);
        public TaskCompletionSource FirstRequestStarted { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource CompleteFirst { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref requestCount) == 1)
            {
                FirstRequestStarted.SetResult();
                await CompleteFirst.Task.WaitAsync(cancellationToken);
                return olderWasMember ? Ok("""{"role":"viewer"}""") : new(HttpStatusCode.NotFound);
            }

            return olderWasMember ? new(HttpStatusCode.NotFound) : Ok("""{"role":"viewer"}""");
        }
    }

    private sealed record CapturedRequest(string Uri, string? Authorization);

    private sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        private long ticks;
        public override DateTimeOffset GetUtcNow() => now.AddTicks(Interlocked.Read(ref ticks));
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => Interlocked.Read(ref ticks);
        public void Advance(TimeSpan amount) => Interlocked.Add(ref ticks, amount.Ticks);
    }
}
