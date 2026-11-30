using System.Diagnostics;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

public sealed class AccountsIdentityLookupConfigurationTests
{
    [Fact]
    public async Task ValidResponseBodyReturnsActiveUser()
    {
        var userId = Guid.NewGuid();
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes($$"""{"userId":"{{userId}}","status":"active"}"""));
        using var http = CreateHttpClient(stream, TimeSpan.FromSeconds(10));

        Assert.Equal(userId, await CreateLookup(http).FindActiveUserIdAsync(CreateContext(), CancellationToken.None));
    }

    [Fact]
    public async Task StalledResponseBodyTimesOutAsDependencyFailure()
    {
        using var requestCancellation = new CancellationTokenSource();
        using var http = CreateHttpClient(new StalledStream(), TimeSpan.FromMilliseconds(100));
        var lookup = CreateLookup(http);

        try
        {
            var exception = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                lookup.FindActiveUserIdAsync(CreateContext(), requestCancellation.Token)
                    .WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.True(AccountsIdentityLookup.IsDependencyFailure(exception, requestCancellation.Token));
        }
        finally
        {
            requestCancellation.Cancel();
        }
    }

    [Fact]
    public async Task RequestCancellationDuringBodyReadIsNotDependencyFailure()
    {
        using var requestCancellation = new CancellationTokenSource();
        var stream = new StalledStream();
        using var http = CreateHttpClient(stream, TimeSpan.FromSeconds(10));
        var lookup = CreateLookup(http);
        var pending = lookup.FindActiveUserIdAsync(CreateContext(), requestCancellation.Token);

        await stream.ReadStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        requestCancellation.Cancel();

        var exception = await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        Assert.False(AccountsIdentityLookup.IsDependencyFailure(exception, requestCancellation.Token));
    }

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public void IdentityTimeoutIsDependencyFailureOnlyWhenRequestIsActive(bool cancelRequest, bool expected)
    {
        using var request = new CancellationTokenSource();
        if (cancelRequest) request.Cancel();
        var exception = new TaskCanceledException("Upstream timeout", new TimeoutException());

        Assert.Equal(expected, AccountsIdentityLookup.IsDependencyFailure(exception, request.Token));
    }

    [Fact]
    public void IdentityFailureClassifierKeepsExistingFailuresAndDoesNotMaskOtherErrors()
    {
        Assert.True(AccountsIdentityLookup.IsDependencyFailure(new HttpRequestException(), CancellationToken.None));
        Assert.True(AccountsIdentityLookup.IsDependencyFailure(new InvalidDataException(), CancellationToken.None));
        Assert.True(AccountsIdentityLookup.IsDependencyFailure(new System.Text.Json.JsonException(), CancellationToken.None));
        Assert.False(AccountsIdentityLookup.IsDependencyFailure(new InvalidOperationException(), CancellationToken.None));
    }

    [Fact]
    public async Task ProductionHostRejectsHttpBeforeStarting()
    {
        var start = new ProcessStartInfo("dotnet")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.ArgumentList.Add(typeof(AccountsIdentityLookup).Assembly.Location);
        start.Environment["ASPNETCORE_ENVIRONMENT"] = "Production";
        start.Environment["DOTNET_ENVIRONMENT"] = "Production";
        start.Environment["Accounts__BaseUrl"] = "http://accounts-api:8080";
        using var process = Process.Start(start)!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        try
        {
            var stdout = process.StandardOutput.ReadToEndAsync();
            var stderr = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync(timeout.Token);
            Assert.NotEqual(0, process.ExitCode);
            Assert.Contains("Accounts:BaseUrl must use HTTPS", (await stdout) + (await stderr));
        }
        finally
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Staging")]
    [InlineData("Other")]
    public void HttpIsRejectedOutsideExplicitLocalEnvironments(string environment)
    {
        var exception = Assert.Throws<InvalidOperationException>(() =>
            AccountsIdentityLookup.ValidateBaseUri("http://accounts-api:8080", environment));
        Assert.Contains("HTTPS", exception.Message);
    }

    [Theory]
    [InlineData("Development")]
    [InlineData("Testing")]
    public void HttpIsAllowedInLocalEnvironments(string environment) =>
        Assert.Equal("http", AccountsIdentityLookup.ValidateBaseUri("http://accounts-api:8080", environment).Scheme);

    [Theory]
    [InlineData("Production")]
    [InlineData("Development")]
    public void HttpsIsAllowed(string environment) =>
        Assert.Equal("https", AccountsIdentityLookup.ValidateBaseUri("https://accounts.example", environment).Scheme);

    [Theory]
    [InlineData("https://user:password@accounts.example")]
    [InlineData("https://accounts.example/?token=secret")]
    [InlineData("https://accounts.example/#fragment")]
    [InlineData("ftp://accounts.example")]
    [InlineData("not-a-url")]
    public void UnsafeOrInvalidUrlsAreRejected(string url) =>
        Assert.Throws<InvalidOperationException>(() => AccountsIdentityLookup.ValidateBaseUri(url, "Production"));

    private static AccountsIdentityLookup CreateLookup(HttpClient http) =>
        new(new Factory(http), new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?> { ["Accounts:BaseUrl"] = "http://accounts.test/" }).Build(),
            new TestEnvironment());

    private static DefaultHttpContext CreateContext()
    {
        var context = new DefaultHttpContext();
        context.Request.Headers.Authorization = "Bearer test-token";
        return context;
    }

    private static HttpClient CreateHttpClient(Stream stream, TimeSpan timeout) =>
        new(new Handler(stream)) { Timeout = timeout };

    private sealed class Handler(Stream stream) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(stream) });
    }

    private sealed class Factory(HttpClient http) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => http;
    }

    private sealed class TestEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = nameof(AccountsIdentityLookupConfigurationTests);
        public string ContentRootPath { get; set; } = Environment.CurrentDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }

    private sealed class StalledStream : Stream
    {
        public TaskCompletionSource ReadStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            ReadStarted.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }
    }
}
