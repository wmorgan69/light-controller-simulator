using System.Net;
using System.Text.Json;
using System.Text;
using Devices.Accounts.Api.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;

public sealed class IdentityProviderAdminTests
{
    [Fact]
    public async Task PasswordChangeEmailUsesGatewayClientAndConfiguredDatabaseConnection()
    {
        using var handler = new CapturingHandler(HttpStatusCode.OK);
        var admin = CreateAdmin(handler);

        await admin.SendPasswordChangeEmailAsync("invitee@example.invalid", CancellationToken.None);

        Assert.Equal(HttpMethod.Post, handler.Method);
        Assert.Equal("http://test-issuer/dbconnections/change_password", handler.RequestUri?.ToString());
        using var body = JsonDocument.Parse(handler.Body!);
        Assert.Equal("gateway-client", body.RootElement.GetProperty("client_id").GetString());
        Assert.Equal("Username-Password-Authentication",
            body.RootElement.GetProperty("connection").GetString());
        Assert.Equal("invitee@example.invalid", body.RootElement.GetProperty("email").GetString());
        Assert.DoesNotContain("management-secret", handler.Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PasswordChangeEmailProviderFailureIsNotReportedAsSuccess()
    {
        using var handler = new CapturingHandler(HttpStatusCode.ServiceUnavailable);
        var admin = CreateAdmin(handler);

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            admin.SendPasswordChangeEmailAsync("invitee@example.invalid", CancellationToken.None));

        Assert.Contains("HTTP 503", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task InvitationUsesManagementClientForAdminCallsAndConfiguredConnection()
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/users-by-email" => JsonResponse(HttpStatusCode.OK, "[]"),
            "/api/v2/users" => JsonResponse(HttpStatusCode.Created,
                """{"user_id":"auth0|invited","email":"new@example.invalid"}"""),
            _ => new HttpResponseMessage(HttpStatusCode.NotFound)
        });
        var admin = CreateAdmin(handler);

        var accountId = Guid.NewGuid();
        var userId = await admin.EnsureInvitedUserAsync(
            "new@example.invalid", "New User", accountId, CancellationToken.None);

        Assert.Equal("auth0|invited", userId);
        Assert.Equal(3, handler.Requests.Count);
        var tokenRequest = handler.Requests[0];
        using var tokenBody = JsonDocument.Parse(tokenRequest.Body);
        Assert.Equal("management-client", tokenBody.RootElement.GetProperty("client_id").GetString());
        Assert.Equal("management-secret", tokenBody.RootElement.GetProperty("client_secret").GetString());
        Assert.Equal("http://test-issuer/api/v2/", tokenBody.RootElement.GetProperty("audience").GetString());
        Assert.Equal("Bearer management-token", handler.Requests[1].Authorization);
        using var createBody = JsonDocument.Parse(handler.Requests[2].Body);
        Assert.Equal("Username-Password-Authentication", createBody.RootElement.GetProperty("connection").GetString());
        Assert.Equal("new@example.invalid", createBody.RootElement.GetProperty("email").GetString());
        Assert.False(createBody.RootElement.GetProperty("email_verified").GetBoolean());
        Assert.Equal(accountId.ToString("D"),
            createBody.RootElement.GetProperty("app_metadata").GetProperty("user_account_id").GetString());
    }

    [Fact]
    public async Task BuildingCreatorAssignmentUsesOnlyTheConfiguredCreatorRole()
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/roles/role-building-creator/permissions" => JsonResponse(HttpStatusCode.OK,
                """[{"resource_server_identifier":"https://devices-api.test","permission_name":"buildings:create"}]"""),
            _ => new HttpResponseMessage(HttpStatusCode.NoContent)
        });
        var admin = CreateAdmin(handler);

        await admin.AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None);

        Assert.Contains(handler.Requests, request =>
            request.Method == HttpMethod.Get &&
            request.RequestUri.AbsolutePath == "/api/v2/roles/role-building-creator/permissions");
        var assignment = Assert.Single(handler.Requests,
            request => request.RequestUri.AbsolutePath.EndsWith("/roles", StringComparison.Ordinal));
        Assert.EndsWith("/api/v2/users/auth0%7Cinvited/roles", assignment.RequestUri.AbsolutePath,
            StringComparison.OrdinalIgnoreCase);
        Assert.Equal("Bearer management-token", assignment.Authorization);
        using var body = JsonDocument.Parse(assignment.Body);
        Assert.Equal("role-building-creator",
            Assert.Single(body.RootElement.GetProperty("roles").EnumerateArray()).GetString());
    }

    [Fact]
    public async Task BuildingCreatorRoleWithAdditionalPermissionsIsNotAssigned()
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/roles/role-building-creator/permissions" => JsonResponse(HttpStatusCode.OK,
                """[{"resource_server_identifier":"https://devices-api.test","permission_name":"buildings:create"},{"resource_server_identifier":"https://devices-api.test","permission_name":"accounts:admin"}]"""),
            _ => new HttpResponseMessage(HttpStatusCode.NoContent)
        });

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("only buildings:create", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(handler.Requests,
            request => request.Method == HttpMethod.Post &&
                request.RequestUri.AbsolutePath.EndsWith("/roles", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("https://devices-api.test", "accounts:admin")]
    [InlineData("https://other-api.test", "buildings:create")]
    public async Task BuildingCreatorRoleWithUnexpectedPermissionIsNotAssigned(
        string resourceServer,
        string permissionName)
    {
        var permission = JsonSerializer.Serialize(new[]
        {
            new { resource_server_identifier = resourceServer, permission_name = permissionName }
        });
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/roles/role-building-creator/permissions" => JsonResponse(HttpStatusCode.OK, permission),
            _ => new HttpResponseMessage(HttpStatusCode.NoContent)
        });

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("only buildings:create", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(handler.Requests,
            request => request.Method == HttpMethod.Post &&
                request.RequestUri.AbsolutePath.EndsWith("/roles", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("""[{"resource_server_identifier":123,"permission_name":"buildings:create"}]""")]
    [InlineData("""[{"resource_server_identifier":"https://devices-api.test","permission_name":123}]""")]
    public async Task BuildingCreatorPermissionWithNonStringFieldsIsRejected(string permissions)
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/roles/role-building-creator/permissions" => JsonResponse(HttpStatusCode.OK, permissions),
            _ => new HttpResponseMessage(HttpStatusCode.NoContent)
        });

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("only buildings:create", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(handler.Requests,
            request => request.Method == HttpMethod.Post &&
                request.RequestUri.AbsolutePath.EndsWith("/roles", StringComparison.Ordinal));
    }

    [Fact]
    public async Task BuildingCreatorPermissionInvalidJsonIsNormalized()
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK,
                """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/roles/role-building-creator/permissions" => JsonResponse(HttpStatusCode.OK, "["),
            _ => new HttpResponseMessage(HttpStatusCode.NoContent)
        });

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("invalid JSON response", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(handler.Requests,
            request => request.Method == HttpMethod.Post &&
                request.RequestUri.AbsolutePath.EndsWith("/roles", StringComparison.Ordinal));
    }

    [Fact]
    public async Task BuildingCreatorPermissionLookupTransportFailureIsNormalized()
    {
        using var handler = new RoutingHandler(request =>
            request.RequestUri!.AbsolutePath == "/oauth/token"
                ? JsonResponse(HttpStatusCode.OK,
                    """{"access_token":"management-token","expires_in":600}""")
                : throw new HttpRequestException("sensitive transport details"));

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("Management API request failed", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("sensitive transport details", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BuildingCreatorPermissionLookupTimeoutIsNormalized()
    {
        using var handler = new RoutingHandler(request =>
            request.RequestUri!.AbsolutePath == "/oauth/token"
                ? JsonResponse(HttpStatusCode.OK,
                    """{"access_token":"management-token","expires_in":600}""")
                : throw new TaskCanceledException("sensitive timeout details"));

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            CreateAdmin(handler).AssignBuildingCreatorRoleAsync("auth0|invited", CancellationToken.None));

        Assert.Contains("Management API request timed out", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("sensitive timeout details", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void BuildingCreatorRoleCannotBeConfiguredAsTheAdministratorRole()
    {
        using var handler = new CapturingHandler(HttpStatusCode.OK);

        var error = Assert.Throws<InvalidOperationException>(() => CreateAdmin(handler, "role-admin"));

        Assert.Contains("must be different", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ManagementProviderFailureDoesNotExposeResponseBody()
    {
        using var handler = new RoutingHandler(_ =>
            JsonResponse(HttpStatusCode.Unauthorized, """{"error":"sensitive-provider-response"}"""));
        var admin = CreateAdmin(handler);

        var error = await Assert.ThrowsAsync<IdentityProviderException>(() =>
            admin.EnsureInvitedUserAsync(
                "new@example.invalid", "New User", Guid.NewGuid(), CancellationToken.None));

        Assert.Contains("HTTP 401", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("sensitive-provider-response", error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("wrong")]
    public async Task MissingOrWrongAccountMetadataIsRepairedWithoutReplacingOtherMetadata(string? value)
    {
        var metadata = value is null ? "{}" : """{"user_account_id":"wrong","other":"keep"}""";
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK, """{"access_token":"management-token","expires_in":600}"""),
            _ when request.Method == HttpMethod.Get => JsonResponse(HttpStatusCode.OK, $$"""{"app_metadata":{{metadata}}}"""),
            _ => JsonResponse(HttpStatusCode.OK, "{}")
        });
        var id = Guid.NewGuid();

        Assert.True(await CreateAdmin(handler).EnsureAccountIdAsync("auth0|user", id, CancellationToken.None));

        var patch = handler.Requests.Single(request => request.Method == HttpMethod.Patch);
        using var body = JsonDocument.Parse(patch.Body);
        var updated = body.RootElement.GetProperty("app_metadata");
        Assert.Equal(id.ToString("D"), updated.GetProperty("user_account_id").GetString());
        Assert.Single(updated.EnumerateObject());
    }

    [Fact]
    public async Task MatchingAccountMetadataDoesNotWrite()
    {
        var id = Guid.NewGuid();
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK, """{"access_token":"management-token","expires_in":600}"""),
            _ => JsonResponse(HttpStatusCode.OK,
                JsonSerializer.Serialize(new { app_metadata = new { user_account_id = id.ToString("D") } }))
        });
        Assert.False(await CreateAdmin(handler).EnsureAccountIdAsync("auth0|user", id, CancellationToken.None));
        Assert.DoesNotContain(handler.Requests, request => request.Method == HttpMethod.Patch);
    }

    [Fact]
    public async Task ExistingInvitationRetainsOtherMetadataBeforeLinking()
    {
        var id = Guid.NewGuid();
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK, """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/users-by-email" => JsonResponse(HttpStatusCode.OK,
                JsonSerializer.Serialize(new[] { new
                {
                    user_id = "auth0|existing",
                    identities = new[] { new { connection = "Username-Password-Authentication" } },
                    app_metadata = new { user_account_id = id.ToString("D") }
                } })),
            _ when request.Method == HttpMethod.Get => JsonResponse(HttpStatusCode.OK,
                """{"app_metadata":{"other":"keep"}}"""),
            _ => JsonResponse(HttpStatusCode.OK, "{}")
        });
        var result = await CreateAdmin(handler).EnsureInvitedUserAsync(
            "existing@example.invalid", "Existing", id, CancellationToken.None);
        Assert.Equal("auth0|existing", result);
        using var body = JsonDocument.Parse(handler.Requests.Single(request => request.Method == HttpMethod.Patch).Body);
        var metadata = body.RootElement.GetProperty("app_metadata");
        Assert.True(metadata.GetProperty("needsInvitation").GetBoolean());
        Assert.Equal("keep", metadata.GetProperty("other").GetString());
        Assert.False(metadata.TryGetProperty("user_account_id", out _));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("00000000-0000-7000-8000-000000000001")]
    public async Task EmailMatchWithoutMatchingAccountMetadataCannotBeLinked(string? accountId)
    {
        using var handler = new RoutingHandler(request => request.RequestUri!.AbsolutePath switch
        {
            "/oauth/token" => JsonResponse(HttpStatusCode.OK, """{"access_token":"management-token","expires_in":600}"""),
            "/api/v2/users-by-email" => JsonResponse(HttpStatusCode.OK,
                JsonSerializer.Serialize(new[] { new
                {
                    user_id = "auth0|existing",
                    identities = new[] { new { connection = "Username-Password-Authentication" } },
                    app_metadata = new { user_account_id = accountId }
                } })),
            _ => JsonResponse(HttpStatusCode.OK, "{}")
        });

        await Assert.ThrowsAsync<IdentityProviderException>(() => CreateAdmin(handler)
            .EnsureInvitedUserAsync("existing@example.invalid", "Existing", Guid.NewGuid(), CancellationToken.None));
        Assert.DoesNotContain(handler.Requests, request => request.Method == HttpMethod.Patch);
    }

    private static IdentityProviderAdmin CreateAdmin(
        HttpMessageHandler handler,
        string buildingCreatorRoleId = "role-building-creator")
    {
        var configuration = new ConfigurationManager();
        configuration["Auth0:Domain"] = "test-issuer";
        configuration["Auth0:BaseUrl"] = "http://test-issuer/";
        configuration["Auth0:ClientId"] = "gateway-client";
        configuration["Auth0:ManagementClientId"] = "management-client";
        configuration["Auth0:ManagementClientSecret"] = "management-secret";
        configuration["Auth0:ManagementAudience"] = "http://test-issuer/api/v2/";
        configuration["Auth0:DatabaseConnection"] = "Username-Password-Authentication";
        configuration["Security:Audience"] = "https://devices-api.test";
        configuration["Auth0:AdminRoleId"] = "role-admin";
        configuration["Auth0:BuildingCreatorRoleId"] = buildingCreatorRoleId;
        return new IdentityProviderAdmin(
            configuration,
            new SingleHandlerFactory(handler),
            new TestHostEnvironment());
    }

    private sealed class CapturingHandler(HttpStatusCode statusCode) : HttpMessageHandler
    {
        public HttpMethod? Method { get; private set; }
        public Uri? RequestUri { get; private set; }
        public string? Body { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            Method = request.Method;
            RequestUri = request.RequestUri;
            Body = await request.Content!.ReadAsStringAsync(cancellationToken);
            return new HttpResponseMessage(statusCode);
        }
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string body) =>
        new(status)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json")
        };

    private sealed class RoutingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<RequestSnapshot> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            var body = request.Content is null
                ? ""
                : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add(new RequestSnapshot(
                request.Method,
                request.RequestUri!,
                request.Headers.Authorization?.ToString(),
                body));
            return respond(request);
        }
    }

    private sealed record RequestSnapshot(HttpMethod Method, Uri RequestUri, string? Authorization, string Body);

    private sealed class SingleHandlerFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class TestHostEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = "Testing";
        public string ApplicationName { get; set; } = "IdentityProviderAdminTests";
        public string ContentRootPath { get; set; } = AppContext.BaseDirectory;
        public IFileProvider ContentRootFileProvider { get; set; } = new NullFileProvider();
    }
}
