using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Encodings.Web;
using Devices.Accounts.Api.Endpoints;
using Devices.Accounts.Api.Models;
using Devices.Accounts.Api.Persistence;
using Devices.Accounts.Api.Services;
using Devices.Security;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

public sealed class InternalInvitationEndpointTests
{
    [Fact]
    public async Task EndpointRequiresMachinePermissionValidatesInputAndReportsProviderFailures()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["Security:Authority"] = "https://issuer.example/";
        builder.Configuration["Security:Audience"] = "https://audience.example/";
        builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
        builder.Services.AddAuthentication(options =>
        {
            options.DefaultAuthenticateScheme = "test";
            options.DefaultChallengeScheme = "test";
            options.DefaultForbidScheme = "test";
        }).AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>("test", _ => { });
        builder.Services.AddValidation();
        var service = new StubAccountsService();
        builder.Services.AddSingleton<IAccountsService>(service);
        builder.Services.AddSingleton<AccountsStore>(_ => throw new NotSupportedException());
        builder.Services.AddSingleton<IIdentityProviderAdmin>(_ => throw new NotSupportedException());
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapAccountsEndpoints();
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        using var client = new HttpClient { BaseAddress = new Uri(address) };

        async Task<HttpStatusCode> Post(string? token, string? email)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "/internal/accounts/invitations")
            {
                Content = JsonContent.Create(new { email })
            };
            if (token is not null)
                request.Headers.Add("X-Test-Identity", token);
            using var response = await client.SendAsync(request);
            if (response.StatusCode == HttpStatusCode.NoContent)
                Assert.Empty(await response.Content.ReadAsStringAsync());
            return response.StatusCode;
        }

        Assert.Equal(HttpStatusCode.Unauthorized, await Post(null, "test@example.invalid"));
        Assert.Equal(HttpStatusCode.Forbidden, await Post("user-invite", "test@example.invalid"));
        Assert.Equal(HttpStatusCode.Forbidden, await Post("instrumentation", "test@example.invalid"));
        Assert.Equal(HttpStatusCode.Forbidden, await Post("accounts", "test@example.invalid"));
        Assert.Equal(HttpStatusCode.BadRequest, await Post("building", "invalid"));
        Assert.Equal(HttpStatusCode.BadRequest, await Post("building", " test@example.invalid "));
        Assert.Equal(HttpStatusCode.BadRequest, await Post("building", null));
        Assert.Equal(HttpStatusCode.BadRequest, await Post("building", ""));
        Assert.Equal(HttpStatusCode.BadRequest, await Post("building", new string('a', 321) + "@example.invalid"));
        Assert.Equal(0, service.Calls);
        Assert.Equal(HttpStatusCode.NoContent, await Post("building", "test@example.invalid"));
        Assert.Equal("test@example.invalid", service.Email);
        service.Failure = new IdentityProviderException("provider error");
        Assert.Equal(HttpStatusCode.BadGateway, await Post("building", "test@example.invalid"));
        service.Failure = new HttpRequestException("provider unreachable");
        Assert.Equal(HttpStatusCode.BadGateway, await Post("building", "test@example.invalid"));
        service.Failure = new TaskCanceledException("provider timeout");
        Assert.Equal(HttpStatusCode.BadGateway, await Post("building", "test@example.invalid"));

        service.InvitationFailure = new IdentityProviderException(
            "Auth0 Management API returned an invalid JSON response.");
        using var inviteRequest = new HttpRequestMessage(HttpMethod.Post, "/api/accounts/users/invitations")
        {
            Content = JsonContent.Create(new
            {
                name = "Invited User",
                email = "invite@example.invalid",
                canCreateBuildings = true
            })
        };
        inviteRequest.Headers.Add("X-Test-Identity", "admin");
        using var inviteResponse = await client.SendAsync(inviteRequest);
        Assert.Equal(HttpStatusCode.BadGateway, inviteResponse.StatusCode);
        Assert.DoesNotContain("invalid JSON response",
            await inviteResponse.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ResendRequiresAdminAndMfaAndMapsResultsWithoutLeakingProviderErrors()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration["Security:Authority"] = "https://issuer.example/";
        builder.Configuration["Security:Audience"] = "https://audience.example/";
        builder.Services.AddDevicesJwtSecurity(builder.Configuration, builder.Environment);
        builder.Services.AddAuthentication(options =>
        {
            options.DefaultAuthenticateScheme = "test";
            options.DefaultChallengeScheme = "test";
            options.DefaultForbidScheme = "test";
        }).AddScheme<AuthenticationSchemeOptions, TestAuthenticationHandler>("test", _ => { });
        builder.Services.AddValidation();
        var service = new StubAccountsService();
        builder.Services.AddSingleton<IAccountsService>(service);
        builder.Services.AddSingleton<AccountsStore>(_ => throw new NotSupportedException());
        builder.Services.AddSingleton<IIdentityProviderAdmin>(_ => throw new NotSupportedException());
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapAccountsEndpoints();
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.Single();
        using var client = new HttpClient { BaseAddress = new Uri(address) };

        async Task<(HttpStatusCode Status, string Body)> Post(string? identity)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post,
                $"/api/accounts/users/{Guid.NewGuid():D}/resend-invitation");
            if (identity is not null)
                request.Headers.Add("X-Test-Identity", identity);
            using var response = await client.SendAsync(request);
            return (response.StatusCode, await response.Content.ReadAsStringAsync());
        }

        Assert.Equal(HttpStatusCode.Unauthorized, (await Post(null)).Status);
        Assert.Equal(HttpStatusCode.Forbidden, (await Post("user-invite")).Status);
        Assert.Equal(HttpStatusCode.Forbidden, (await Post("admin-no-mfa")).Status);
        Assert.Equal(0, service.ResendCalls);
        Assert.Equal(HttpStatusCode.Accepted, (await Post("admin")).Status);
        foreach (var (result, status, type) in new[]
        {
            (InvitationResendResult.NotFound, HttpStatusCode.NotFound, ""),
            (InvitationResendResult.Incomplete, HttpStatusCode.Conflict, AccountsEndpoints.IncompleteInvitationProblem),
            (InvitationResendResult.NotPending, HttpStatusCode.Conflict, AccountsEndpoints.InvitationNotPendingProblem),
            (InvitationResendResult.RateLimited, HttpStatusCode.TooManyRequests, AccountsEndpoints.InvitationResendRateLimitedProblem)
        })
        {
            service.ResendResult = result;
            var response = await Post("admin");
            Assert.Equal(status, response.Status);
            if (type.Length > 0)
                Assert.Contains(type, response.Body, StringComparison.Ordinal);
            if (result == InvitationResendResult.Incomplete)
                Assert.Contains("original invitation form", response.Body, StringComparison.Ordinal);
        }
        foreach (var failure in new Exception[]
                 {
                     new IdentityProviderException("sensitive provider payload"),
                     new HttpRequestException("sensitive provider payload"),
                     new TaskCanceledException("sensitive provider payload")
                 })
        {
            service.ResendFailure = failure;
            var response = await Post("admin");
            Assert.Equal(HttpStatusCode.BadGateway, response.Status);
            Assert.DoesNotContain("sensitive provider payload", response.Body, StringComparison.Ordinal);
        }
    }

    private sealed class TestAuthenticationHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger,
        UrlEncoder encoder) : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            var token = Request.Headers["X-Test-Identity"].ToString();
            if (token.Length == 0)
                return Task.FromResult(AuthenticateResult.NoResult());
            var claims = new List<Claim>
            {
                new("sub", token == "user-invite" ? "auth0|user" : token + "@clients"),
                new("permissions", token switch
                {
                    "building" or "user-invite" => "accounts:invite",
                    "admin" or "admin-no-mfa" => "accounts:admin",
                    "instrumentation" => "simulator:read",
                    _ => "sessions:revoke"
                })
            };
            if (token == "admin")
                claims.Add(new Claim("amr", "mfa"));
            var principal = new ClaimsPrincipal(new ClaimsIdentity(claims, Scheme.Name));
            return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(principal, Scheme.Name)));
        }
    }

    private sealed class StubAccountsService : IAccountsService
    {
        public int Calls { get; private set; }
        public string? Email { get; private set; }
        public Exception? Failure { get; set; }
        public Exception? InvitationFailure { get; set; }
        public int ResendCalls { get; private set; }
        public InvitationResendResult ResendResult { get; set; } = InvitationResendResult.Requested;
        public Exception? ResendFailure { get; set; }
        public Task<InvitationResendResult> ResendInvitationAsync(Guid userId, ClaimsPrincipal actor,
            string correlationId, CancellationToken cancellationToken)
        {
            ResendCalls++;
            return ResendFailure is null
                ? Task.FromResult(ResendResult)
                : Task.FromException<InvitationResendResult>(ResendFailure);
        }
        public Task ProvisionInvitationAsync(string email, ClaimsPrincipal actor, string correlationId, CancellationToken cancellationToken)
        {
            Calls++;
            Email = email;
            return Failure is not null ? Task.FromException(Failure) : Task.CompletedTask;
        }

        public Task<AccountInvitationResponse> InviteAsync(CreateAccountInvitationRequest request, ClaimsPrincipal actor,
            string correlationId, CancellationToken cancellationToken) =>
            InvitationFailure is not null
                ? Task.FromException<AccountInvitationResponse>(InvitationFailure)
                : throw new NotSupportedException();
        public Task<bool> SetDisabledAsync(Guid userId, bool disabled, ClaimsPrincipal actor,
            string correlationId, CancellationToken cancellationToken) => throw new NotSupportedException();
        public Task BootstrapAdminAsync(string auth0UserId, CancellationToken cancellationToken) => throw new NotSupportedException();
    }
}
