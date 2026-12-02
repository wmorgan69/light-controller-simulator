using System.Security.Claims;
using System.Text.Json;
using Devices.Gateway.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;

public sealed class SpaSessionBindingTests
{
    private static readonly IServiceProvider ResultServices = new ServiceCollection()
        .AddLogging()
        .AddProblemDetails()
        .AddRouting()
        .BuildServiceProvider();

    [Theory]
    [InlineData("/auth/logout")]
    [InlineData("/AUTH/LOGOUT")]
    [InlineData("/AUTH/LOGOUT/")]
    [InlineData("/auth/logout///")]
    public void LogoutBindingCoversCaseInsensitiveTrailingSlashVariants(string path)
    {
        var requestPath = new PathString(path);
        Assert.True(SpaSessionBinding.IsLogoutPath(requestPath));
        Assert.True(SpaSessionBinding.IsProtectedRequestPath(requestPath));
    }

    [Theory]
    [InlineData("/auth/logout/other")]
    [InlineData("/auth/logout-old")]
    public void LogoutBindingDoesNotMatchNeighboringPaths(string path)
    {
        var requestPath = new PathString(path);
        Assert.False(SpaSessionBinding.IsLogoutPath(requestPath));
        Assert.False(SpaSessionBinding.IsProtectedRequestPath(requestPath));
    }

    [Theory]
    [InlineData("/api")]
    [InlineData("/API/accounts/me")]
    public void ProtectedRequestSelectionIncludesApiPaths(string path)
    {
        Assert.True(SpaSessionBinding.IsProtectedRequestPath(new PathString(path)));
    }

    [Fact]
    public void ExpectedSessionIsCreatedOnceAndRemainsStableForTheTicket()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("sub", "auth0|user")], "cookie"));

        Assert.True(SpaSessionBinding.EnsureExpectedSession(principal));
        Assert.True(SpaSessionBinding.TryGetExpectedSession(principal, out var first));
        Assert.Equal(43, first.Length);

        Assert.True(SpaSessionBinding.EnsureExpectedSession(principal));
        Assert.True(SpaSessionBinding.TryGetExpectedSession(principal, out var second));
        Assert.Equal(first, second);
    }

    [Fact]
    public void RejectsMalformedOrDuplicatedTicketBindingClaims()
    {
        var malformed = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(SpaSessionBinding.ClaimType, new string('x', 43))], "cookie"));
        var duplicated = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim(SpaSessionBinding.ClaimType, CreateBinding()),
            new Claim(SpaSessionBinding.ClaimType, CreateBinding())
        ], "cookie"));

        Assert.False(SpaSessionBinding.EnsureExpectedSession(malformed));
        Assert.False(SpaSessionBinding.EnsureExpectedSession(duplicated));
    }

    [Fact]
    public void AllowsProtectedRequestWhenExpectedSessionMatches()
    {
        var expected = CreateBinding();
        var context = CreateRequestContext(expected, expected);

        Assert.Null(SpaSessionBinding.ValidateProtectedRequest(context));
    }

    [Fact]
    public void AllowsLegacyClientWithoutExpectedSessionHeader()
    {
        var context = CreateRequestContext(CreateBinding(), supplied: null);

        Assert.Null(SpaSessionBinding.ValidateProtectedRequest(context));
    }

    [Theory]
    [InlineData("invalid", StatusCodes.Status400BadRequest, "expected_session_required")]
    public async Task RejectsMissingOrMalformedExpectedSession(
        string? supplied,
        int expectedStatus,
        string expectedCode)
    {
        var context = CreateRequestContext(CreateBinding(), supplied);

        var result = SpaSessionBinding.ValidateProtectedRequest(context);
        Assert.NotNull(result);
        await result.ExecuteAsync(context);

        Assert.Equal(expectedStatus, context.Response.StatusCode);
        Assert.Equal(expectedCode, await ReadCodeAsync(context));
    }

    [Fact]
    public async Task RejectsInvalidBase64UrlExpectedSession()
    {
        var context = CreateRequestContext(CreateBinding(), new string('!', 43));

        var result = SpaSessionBinding.ValidateProtectedRequest(context);
        Assert.NotNull(result);
        await result.ExecuteAsync(context);

        Assert.Equal(StatusCodes.Status400BadRequest, context.Response.StatusCode);
        Assert.Equal("expected_session_required", await ReadCodeAsync(context));
    }

    [Fact]
    public async Task DistinguishesSessionMismatchBeforeRequestHandling()
    {
        var context = CreateRequestContext(CreateBinding(), CreateBinding());

        var result = SpaSessionBinding.ValidateProtectedRequest(context);
        Assert.NotNull(result);
        await result.ExecuteAsync(context);

        Assert.Equal(StatusCodes.Status409Conflict, context.Response.StatusCode);
        Assert.Equal("session_context_mismatch", await ReadCodeAsync(context));
    }

    [Fact]
    public async Task RejectsMultipleExpectedSessionHeaderValues()
    {
        var binding = CreateBinding();
        var context = CreateRequestContext(binding, binding);
        context.Request.Headers[SpaSessionBinding.HeaderName] = new[] { binding, binding };

        var result = SpaSessionBinding.ValidateProtectedRequest(context);
        Assert.NotNull(result);
        await result.ExecuteAsync(context);

        Assert.Equal(StatusCodes.Status400BadRequest, context.Response.StatusCode);
        Assert.Equal("expected_session_required", await ReadCodeAsync(context));
    }

    [Fact]
    public async Task SessionContextBootstrapReturnsAccountAndNoStoreBinding()
    {
        var accountId = Guid.NewGuid();
        var expected = CreateBinding();
        var context = new DefaultHttpContext
        {
            RequestServices = ResultServices,
            Response = { Body = new MemoryStream() },
            User = CreatePrincipal(expected, accountId)
        };

        var result = SpaSessionBindingEndpoints.GetSessionContext(context);
        await result.ExecuteAsync(context);

        Assert.Equal("no-store", context.Response.Headers.CacheControl);
        context.Response.Body.Position = 0;
        using var document = await JsonDocument.ParseAsync(context.Response.Body);
        Assert.Equal(accountId, document.RootElement.GetProperty("accountId").GetGuid());
        Assert.Equal(expected, document.RootElement.GetProperty("expectedSession").GetString());
    }

    [Fact]
    public void SessionContextBootstrapRejectsMissingIdentityOrBinding()
    {
        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity())
        };

        Assert.IsType<Microsoft.AspNetCore.Http.HttpResults.UnauthorizedHttpResult>(
            SpaSessionBindingEndpoints.GetSessionContext(context));
    }

    private static DefaultHttpContext CreateRequestContext(string expected, string? supplied)
    {
        var context = new DefaultHttpContext
        {
            RequestServices = ResultServices,
            Response = { Body = new MemoryStream() },
            User = CreatePrincipal(expected, Guid.NewGuid())
        };
        if (supplied is not null)
            context.Request.Headers[SpaSessionBinding.HeaderName] = supplied;
        return context;
    }

    private static ClaimsPrincipal CreatePrincipal(string expected, Guid accountId) =>
        new(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, "auth0|user"),
            new Claim("user_account_id", accountId.ToString()),
            new Claim(SpaSessionBinding.ClaimType, expected)
        ], "cookie"));

    private static string CreateBinding() =>
        WebEncoders.Base64UrlEncode(Guid.NewGuid().ToByteArray().Concat(Guid.NewGuid().ToByteArray()).ToArray());

    private static async Task<string?> ReadCodeAsync(HttpContext context)
    {
        context.Response.Body.Position = 0;
        using var document = await JsonDocument.ParseAsync(context.Response.Body);
        return document.RootElement.GetProperty("code").GetString();
    }
}
