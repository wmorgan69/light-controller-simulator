using System.Security.Cryptography.X509Certificates;
using System.Security.Cryptography;
using System.Net.Security;
using System.Security.Authentication;

namespace Devices.Contracts;

public static class MqttTls
{
    public static X509ChainPolicy CreateChainPolicy(string? caPath)
    {
        if (string.IsNullOrWhiteSpace(caPath))
            throw new InvalidOperationException("Mqtt:CaCertificatePath is required for MQTT TLS.");

        var ca = X509CertificateLoader.LoadCertificateFromFile(caPath);
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.NoCheck
        };
        policy.CustomTrustStore.Add(ca);
        policy.ApplicationPolicy.Add(new Oid("1.3.6.1.5.5.7.3.1"));
        return policy;
    }

    public static bool Validate(X509Certificate? certificate, SslPolicyErrors errors, X509ChainPolicy policy, X509Chain? presentedChain = null)
    {
        if (certificate is null || (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != SslPolicyErrors.None)
            return false;
        using var remote = new X509Certificate2(certificate);
        using var chain = new X509Chain { ChainPolicy = policy };
        if (presentedChain is not null)
            foreach (var element in presentedChain.ChainElements)
                chain.ChainPolicy.ExtraStore.Add(element.Certificate);
        return chain.Build(remote);
    }

    public static bool IsAuthenticationFailure(Exception exception)
    {
        for (Exception? current = exception; current is not null; current = current.InnerException)
            if (current is AuthenticationException) return true;
        return false;
    }
}
