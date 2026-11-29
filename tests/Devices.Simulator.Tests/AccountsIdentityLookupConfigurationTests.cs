using System.Diagnostics;

public sealed class AccountsIdentityLookupConfigurationTests
{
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
}
