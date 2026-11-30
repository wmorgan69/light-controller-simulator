using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Devices.Contracts;

public sealed class MqttTlsCertificateTests
{
    private static readonly DateTimeOffset VerificationTime = new(2025, 1, 1, 0, 0, 0, TimeSpan.Zero);

    [Theory]
    [InlineData(false, false, false, true)]
    [InlineData(true, false, false, false)]
    [InlineData(false, true, false, false)]
    [InlineData(false, false, true, false)]
    public void ValidatesCertificateLifetimePurposeAndCaLifetime(
        bool expiredLeaf, bool clientOnly, bool expiredCa, bool expected)
    {
        using var caKey = RSA.Create(2048);
        var caRequest = new CertificateRequest("CN=Test CA", caKey, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        caRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        caRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true));
        using var ca = caRequest.CreateSelfSigned(
            VerificationTime.AddYears(-3), VerificationTime.AddYears(expiredCa ? -1 : 3));

        using var leafKey = RSA.Create(2048);
        var leafRequest = new CertificateRequest("CN=mqtt", leafKey, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        leafRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        leafRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
        leafRequest.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid(clientOnly ? "1.3.6.1.5.5.7.3.2" : "1.3.6.1.5.5.7.3.1") }, true));
        using var leaf = leafRequest.Create(ca.SubjectName,
            X509SignatureGenerator.CreateForRSA(caKey, RSASignaturePadding.Pkcs1),
            VerificationTime.AddYears(-2), VerificationTime.AddYears(expiredLeaf ? -1 : 1),
            RandomNumberGenerator.GetBytes(16));

        var caFile = Path.GetFullPath($"mqtt-test-ca-{Guid.NewGuid():N}.pem");
        try
        {
            File.WriteAllText(caFile, ca.ExportCertificatePem());
            var policy = MqttTls.CreateChainPolicy(caFile);
            policy.VerificationTime = VerificationTime.UtcDateTime;
            Assert.Equal(expected, MqttTls.Validate(leaf, SslPolicyErrors.None, policy));
        }
        finally
        {
            File.Delete(caFile);
        }
    }
}
