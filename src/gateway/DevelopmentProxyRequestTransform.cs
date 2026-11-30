using System.Security.Cryptography;
using System.Text;

public static class DevelopmentProxyRequestTransform
{
    private const string IngressHeader = "X-Development-Gateway-Ingress";
    private static readonly string[] UntrustedHeaders =
    [
        "Authorization",
        "Forwarded",
        IngressHeader,
        "X-Development-Proxy-Secret",
        "X-Real-IP",
        "X-Original-Host"
    ];

    public static bool IsValidSecret(string? value) =>
        value is { Length: 64 } &&
        value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    public static bool HasValidIngressCredential(HttpRequest request, string secret)
    {
        var credentials = request.Headers[IngressHeader];
        return credentials.Count == 1 && credentials[0] is { } value &&
            IsValidSecret(value) &&
            CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(value), Encoding.ASCII.GetBytes(secret));
    }

    public static bool HasForwardingHeaders(HttpRequest request) =>
        request.Headers.Keys.Any(header =>
            header.Equals("Forwarded", StringComparison.OrdinalIgnoreCase) ||
            header.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase) ||
            header.Equals("X-Real-IP", StringComparison.OrdinalIgnoreCase) ||
            header.Equals("X-Original-Host", StringComparison.OrdinalIgnoreCase));

    public static void Apply(HttpRequestMessage request, string publicHost)
    {
        foreach (var header in request.Headers.Select(pair => pair.Key)
                     .Concat(request.Content?.Headers.Select(pair => pair.Key) ?? [])
                     .Where(IsUntrustedHeader)
                     .ToArray())
        {
            request.Headers.Remove(header);
            request.Content?.Headers.Remove(header);
        }

        foreach (var header in request.Headers.Select(pair => pair.Key)
                     .Where(header => header.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase))
                     .ToArray())
            request.Headers.Remove(header);

        request.Headers.Host = publicHost;
    }

    private static bool IsUntrustedHeader(string header) =>
        UntrustedHeaders.Contains(header, StringComparer.OrdinalIgnoreCase) ||
        header.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase);
}
