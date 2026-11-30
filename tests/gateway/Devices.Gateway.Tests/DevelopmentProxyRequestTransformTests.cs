using Microsoft.AspNetCore.Http;

public sealed class DevelopmentProxyRequestTransformTests
{
    private const string IngressSecret = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")]
    [InlineData("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaag")]
    public void InvalidIngressSecretsAreRejected(string? secret) =>
        Assert.False(DevelopmentProxyRequestTransform.IsValidSecret(secret));

    [Fact]
    public void ForgedHostAndOriginWithoutIngressCredentialAreRejected()
    {
        var context = new DefaultHttpContext();
        context.Request.Host = new HostString("localhost:5080");
        context.Request.Headers.Origin = "http://localhost:5080";
        Assert.False(DevelopmentProxyRequestTransform.HasValidIngressCredential(context.Request, IngressSecret));
        context.Request.Headers["X-Development-Gateway-Ingress"] = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        Assert.False(DevelopmentProxyRequestTransform.HasValidIngressCredential(context.Request, IngressSecret));
        context.Request.Headers["X-Development-Gateway-Ingress"] = new[] { IngressSecret, IngressSecret };
        Assert.False(DevelopmentProxyRequestTransform.HasValidIngressCredential(context.Request, IngressSecret));
        context.Request.Headers["X-Development-Gateway-Ingress"] = IngressSecret;
        Assert.True(DevelopmentProxyRequestTransform.HasValidIngressCredential(context.Request, IngressSecret));
    }

    [Theory]
    [InlineData("Forwarded")]
    [InlineData("X-Forwarded-For")]
    [InlineData("X-Forwarded-Prefix")]
    [InlineData("X-Real-IP")]
    [InlineData("X-Original-Host")]
    public void ForwardingHeadersAreRejectedAtGatewayIngress(string header)
    {
        var context = new DefaultHttpContext();
        context.Request.Headers[header] = "spoofed";
        Assert.True(DevelopmentProxyRequestTransform.HasForwardingHeaders(context.Request));
    }

    [Fact]
    public void ApplyReplacesClientHeadersAndStripsLegacyProxyIdentity()
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "http://simulator-api:8080/api/rooms");
        request.Headers.Host = "attacker.example";
        request.Headers.Add("Authorization", "Bearer client-token");
        request.Headers.Add("X-Development-Proxy-Secret", "client-secret");
        request.Headers.Add("X-Development-Gateway-Ingress", IngressSecret);
        request.Headers.Add("X-Forwarded-For", "127.0.0.1");
        request.Headers.Add("X-Forwarded-Host", "localhost:5080");
        request.Headers.Add("Forwarded", "for=127.0.0.1");
        request.Headers.Add("X-Real-IP", "127.0.0.1");
        request.Headers.Add("X-Original-Host", "localhost:5080");
        DevelopmentProxyRequestTransform.Apply(request, "localhost:5080");

        Assert.Equal("localhost:5080", request.Headers.Host);
        Assert.False(request.Headers.Contains("Authorization"));
        Assert.False(request.Headers.Contains("X-Development-Gateway-Ingress"));
        Assert.False(request.Headers.Contains("Forwarded"));
        Assert.False(request.Headers.Contains("X-Forwarded-For"));
        Assert.False(request.Headers.Contains("X-Forwarded-Host"));
        Assert.False(request.Headers.Contains("X-Real-IP"));
        Assert.False(request.Headers.Contains("X-Original-Host"));
        Assert.False(request.Headers.Contains("X-Development-Proxy-Secret"));
    }

    [Fact]
    public void ApplyDoesNotForwardClientProxyIdentityForReadOnlyService()
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "http://instrumentation-api:8080/api/status");
        request.Headers.Add("X-Development-Proxy-Secret", "client-secret");
        request.Headers.Add("X-Forwarded-Proto", "https");

        DevelopmentProxyRequestTransform.Apply(request, "localhost:5080");

        Assert.Equal("localhost:5080", request.Headers.Host);
        Assert.False(request.Headers.Contains("X-Development-Proxy-Secret"));
        Assert.False(request.Headers.Contains("X-Forwarded-Proto"));
    }
}
