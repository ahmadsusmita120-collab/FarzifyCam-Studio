using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace FarzifyCamStudio.Services;

/// <summary>
/// Pure C# Local Root CA + Auto-Updating SAN Server Certificate + Apple iOS .mobileconfig builder.
/// Zero OpenSSL or Python dependencies.
/// </summary>
public sealed class CertService
{
    private readonly string _certDir;
    private readonly string _caCertPath;
    private readonly string _caKeyPath;
    private readonly string _serverPfxPath;
    private readonly string _metaPath;
    private readonly object _lock = new();

    private X509Certificate2? _cachedServerCert;
    private List<string>? _cachedIps;

    public string CaCertPath => _caCertPath;
    public X509Certificate2? CurrentServerCertificate { get { lock (_lock) return _cachedServerCert; } }

    public CertService(string certDir)
    {
        _certDir = certDir;
        Directory.CreateDirectory(_certDir);
        _caCertPath = Path.Combine(_certDir, "farzify-ca.crt");
        _caKeyPath = Path.Combine(_certDir, "farzify-ca.key");
        _serverPfxPath = Path.Combine(_certDir, "server.pfx");
        _metaPath = Path.Combine(_certDir, "cert_meta_cs.json");
    }

    public X509Certificate2 EnsureServerCertificate(IEnumerable<string> lanIps, string hostname = "farzify-studio.local")
    {
        lock (_lock)
        {
            var normalized = lanIps
                .Where(ip => IPAddress.TryParse(ip, out _))
                .Append("127.0.0.1")
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(x => x, StringComparer.OrdinalIgnoreCase)
                .ToList();

            if (_cachedServerCert != null && _cachedIps != null && _cachedIps.SequenceEqual(normalized) &&
                _cachedServerCert.NotAfter.ToUniversalTime() >= DateTime.UtcNow.AddDays(30))
            {
                return _cachedServerCert;
            }

            var (caCert, caKey) = EnsureRootCa();

            bool needRegen = !File.Exists(_serverPfxPath) || !File.Exists(_metaPath);
            if (!needRegen)
            {
                try
                {
                    var meta = JsonSerializer.Deserialize<CertMeta>(File.ReadAllText(_metaPath));
                    if (meta == null || !meta.Ips.SequenceEqual(normalized))
                    {
                        needRegen = true;
                    }
                    else
                    {
                        var existing = new X509Certificate2(
                            _serverPfxPath,
                            (string?)null,
                            X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable | X509KeyStorageFlags.PersistKeySet);
                        if (existing.NotAfter.ToUniversalTime() < DateTime.UtcNow.AddDays(30))
                        {
                            existing.Dispose();
                            needRegen = true;
                        }
                        else
                        {
                            _cachedServerCert = existing;
                            _cachedIps = normalized;
                            caKey.Dispose();
                            caCert.Dispose();
                            return _cachedServerCert;
                        }
                    }
                }
                catch
                {
                    needRegen = true;
                }
            }

            try
            {
                var serverCert = GenerateServerCert(caCert, caKey, normalized, hostname);
                _cachedServerCert = serverCert;
                _cachedIps = normalized;
                return _cachedServerCert;
            }
            finally
            {
                caKey.Dispose();
                caCert.Dispose();
            }
        }
    }

    private (X509Certificate2 cert, RSA key) EnsureRootCa()
    {
        if (File.Exists(_caCertPath) && File.Exists(_caKeyPath))
        {
            try
            {
                var certPem = File.ReadAllText(_caCertPath);
                var keyPem = File.ReadAllText(_caKeyPath);
                var rsa = RSA.Create();
                rsa.ImportFromPem(keyPem);
                var cert = X509Certificate2.CreateFromPem(certPem);
                return (cert, rsa);
            }
            catch
            {
                // Regenerate cleanly if corrupted
            }
        }

        var caKey = RSA.Create(2048);
        var req = new CertificateRequest(
            "CN=Farzify Cam Studio Local Root CA, O=Farzify Cam Studio, C=US",
            caKey,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);

        req.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, true, 0, true));
        req.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.KeyCertSign | X509KeyUsageFlags.CrlSign | X509KeyUsageFlags.DigitalSignature,
            true));
        req.CertificateExtensions.Add(new X509SubjectKeyIdentifierExtension(req.PublicKey, false));

        var now = DateTimeOffset.UtcNow;
        var caCert = req.CreateSelfSigned(now.AddDays(-1), now.AddDays(3650));

        File.WriteAllText(_caCertPath, caCert.ExportCertificatePem(), Encoding.ASCII);
        File.WriteAllText(_caKeyPath, caKey.ExportRSAPrivateKeyPem(), Encoding.ASCII);

        return (caCert, caKey);
    }

    private X509Certificate2 GenerateServerCert(X509Certificate2 caCert, RSA caKey, List<string> ips, string hostname)
    {
        using var serverKey = RSA.Create(2048);
        var primaryCn = ips.FirstOrDefault(ip => ip != "127.0.0.1") ?? "localhost";

        var req = new CertificateRequest(
            $"CN={primaryCn}, O=Farzify Cam Studio",
            serverKey,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);

        req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        req.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment,
            true));
        req.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, // Server Authentication
            false));

        var san = new SubjectAlternativeNameBuilder();
        san.AddDnsName("localhost");
        san.AddDnsName(hostname);
        foreach (var ip in ips)
        {
            if (IPAddress.TryParse(ip, out var parsed))
                san.AddIpAddress(parsed);
        }
        req.CertificateExtensions.Add(san.Build());

        X509Certificate2? ownedCaWithKey = null;
        var caWithKey = caCert.HasPrivateKey
            ? caCert
            : (ownedCaWithKey = caCert.CopyWithPrivateKey(caKey));
        try
        {
            var serial = new byte[16];
            RandomNumberGenerator.Fill(serial);
            serial[0] &= 0x7F; // positive serial number

            var now = DateTimeOffset.UtcNow;
            // Apple iOS caps leaf cert validity at <= 825 days; 390 days is universally accepted
            using var signedPublic = req.Create(caWithKey, now.AddDays(-1), now.AddDays(390), serial);
            using var withPrivate = signedPublic.CopyWithPrivateKey(serverKey);

            var pfxBytes = withPrivate.Export(X509ContentType.Pfx, (string?)null);
            File.WriteAllBytes(_serverPfxPath, pfxBytes);
            File.WriteAllText(_metaPath, JsonSerializer.Serialize(new CertMeta { Ips = ips, Hostname = hostname }));

            // Re-import with UserKeySet + PersistKeySet for Windows Schannel/Kestrel stability
            return new X509Certificate2(
                pfxBytes,
                (string?)null,
                X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable | X509KeyStorageFlags.PersistKeySet);
        }
        finally
        {
            ownedCaWithKey?.Dispose();
        }
    }

    public byte[] BuildIosMobileConfig()
    {
        lock (_lock)
        {
            var (caCert, caKey) = EnsureRootCa();
            try
            {
                var der = caCert.Export(X509ContentType.Cert);
                var b64 = Convert.ToBase64String(der, Base64FormattingOptions.InsertLineBreaks);
                var plist = $"""
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>PayloadContent</key>
    <array>
        <dict>
            <key>PayloadCertificateFileName</key>
            <string>FarzifyCam-RootCA.cer</string>
            <key>PayloadContent</key>
            <data>
{b64}
            </data>
            <key>PayloadDescription</key>
            <string>Allows Farzify Cam PWA to connect over local Wi-Fi HTTPS without browser warnings.</string>
            <key>PayloadDisplayName</key>
            <string>Farzify Cam Studio Local Root CA</string>
            <key>PayloadIdentifier</key>
            <string>com.farzify.camstudio.rootca</string>
            <key>PayloadType</key>
            <string>com.apple.security.root</string>
            <key>PayloadUUID</key>
            <string>8C1F4A20-3E7A-4F6B-A8D1-9C2E11F0A402</string>
            <key>PayloadVersion</key>
            <integer>1</integer>
        </dict>
    </array>
    <key>PayloadDescription</key>
    <string>Local LAN HTTPS certificate profile for Farzify Cam Studio (iPhone &amp; Android 4K Wireless Camera).</string>
    <key>PayloadDisplayName</key>
    <string>Farzify Cam Studio (Local Wi-Fi HTTPS)</string>
    <key>PayloadIdentifier</key>
    <string>com.farzify.camstudio.profile</string>
    <key>PayloadOrganization</key>
    <string>Farzify Studio</string>
    <key>PayloadRemovalDisallowed</key>
    <false/>
    <key>PayloadType</key>
    <string>Configuration</string>
    <key>PayloadUUID</key>
    <string>5A9D0E12-7B44-4A1E-9C30-88E0F41B7201</string>
    <key>PayloadVersion</key>
    <integer>1</integer>
</dict>
</plist>
""";
                return Encoding.UTF8.GetBytes(plist);
            }
            finally
            {
                caKey.Dispose();
                caCert.Dispose();
            }
        }
    }

    private sealed class CertMeta
    {
        public List<string> Ips { get; set; } = new();
        public string Hostname { get; set; } = "";
    }
}
