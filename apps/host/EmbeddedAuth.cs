using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.IdentityModel.Tokens;

namespace AxnTerm.Host;

/// <summary>
/// The embedded token issuer — the host is its own authority. A persisted
/// ECDSA P-256 key signs short-lived access JWTs; the same key backs the
/// pairing link (clients pin the full public key before redeeming) so one
/// identity covers transport pin and token issuer. Keycloak/OIDC stays the
/// alternative on the gateway for hosted deployments; this issuer is the
/// no-scenario default.
///
/// All paired devices share the owner namespace <see cref="OwnerSub"/> —
/// this is a single-owner host, the remote equivalent of logging in as the
/// same account on every device.
/// </summary>
public sealed class EmbeddedAuth
{
    /// <summary>Session-id namespace every paired device shares (`axn/&lt;id&gt;`).</summary>
    public const string OwnerSub = "axn";
    public const string DeviceClaim = "dev";
    public const string GenerationClaim = "gen";
    public static readonly TimeSpan AccessTokenTtl = TimeSpan.FromMinutes(15);

    private readonly ECDsa _key;
    private readonly string _kid;
    private readonly System.IdentityModel.Tokens.Jwt.JwtSecurityTokenHandler _handler = new()
    {
        // Keep claim names verbatim ('dev') — inbound mapping would rename.
        MapInboundClaims = false,
    };
    private readonly TokenValidationParameters _validation;

    /// <summary>Stable host id, self-certifying from the public key.</summary>
    public string HostId { get; }
    /// <summary>Uncompressed X9.63 point (0x04‖X‖Y), base64url — carried in pairing links for full-key pinning.</summary>
    public string PublicKeyBase64Url { get; }
    /// <summary>sha256(public key), base64url — the human-checkable fingerprint.</summary>
    public string Fingerprint { get; }
    /// <summary>SPKI DER of the identity key, base64url — carried in pair links as the TLS pin.</summary>
    public string SpkiBase64Url => Base64UrlEncoder.Encode(_key.ExportSubjectPublicKeyInfo());

    /// <summary>
    /// A self-signed server certificate over the SAME identity key — pinned
    /// clients match the leaf's SubjectPublicKeyInfo against the pair
    /// link's `p`, so the TOFU decision covers transport with no CA or OS
    /// trust store involved.
    /// </summary>
    public X509Certificate2 CreateTlsCertificate()
    {
        var req = new CertificateRequest("CN=axn-term.host", _key, HashAlgorithmName.SHA256);
        req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        req.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
        req.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, true)); // serverAuth
        var notBefore = DateTimeOffset.UtcNow.AddDays(-1);
        // Kestrel wants an exportable private-key association — round-trip
        // through a PFX so it holds on every platform/runtime.
        var pfx = req.CreateSelfSigned(notBefore, notBefore.AddYears(10)).Export(X509ContentType.Pfx);
        return X509CertificateLoader.LoadPkcs12(pfx, null);
    }

    private EmbeddedAuth(ECDsa key)
    {
        _key = key;
        var p = key.ExportParameters(includePrivateParameters: false);
        var uncompressed = new byte[1 + p.Q.X!.Length + p.Q.Y!.Length];
        uncompressed[0] = 0x04;
        p.Q.X.CopyTo(uncompressed, 1);
        p.Q.Y.CopyTo(uncompressed, 1 + p.Q.X.Length);
        PublicKeyBase64Url = Base64UrlEncoder.Encode(uncompressed);
        Fingerprint = Base64UrlEncoder.Encode(SHA256.HashData(uncompressed));
        _kid = Fingerprint[..16];
        HostId = $"axn-{_kid}";
        _validation = new TokenValidationParameters
        {
            ValidIssuer = HostId,
            ValidAudience = HostId,
            IssuerSigningKey = new ECDsaSecurityKey(key) { KeyId = _kid },
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
            ValidateIssuerSigningKey = true,
            ValidAlgorithms = [SecurityAlgorithms.EcdsaSha256],
            ClockSkew = TimeSpan.FromSeconds(30),
            NameClaimType = "sub",
        };
    }

    /// <summary>
    /// Loads the persisted private JWK from <paramref name="hostDir"/> or
    /// creates one. Stored as JSON EC parameters, mode 0600 — platform
    /// keychain/DPAPI storage is a later hardening step.
    /// </summary>
    public static EmbeddedAuth LoadOrCreate(string hostDir, ILogger? logger = null)
    {
        var path = Path.Combine(hostDir, "signing-key.json");
        if (File.Exists(path))
        {
            try
            {
                var json = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
                var key = ECDsa.Create(new ECParameters
                {
                    Curve = ECCurve.NamedCurves.nistP256,
                    D = Base64UrlEncoder.DecodeBytes((string)json["d"]!),
                    Q = new ECPoint
                    {
                        X = Base64UrlEncoder.DecodeBytes((string)json["x"]!),
                        Y = Base64UrlEncoder.DecodeBytes((string)json["y"]!),
                    },
                });
                return new EmbeddedAuth(key);
            }
            catch (Exception e)
            {
                throw new InvalidOperationException($"unreadable host signing key at {path}: {e.Message}");
            }
        }

        Directory.CreateDirectory(hostDir);
        var fresh = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var p = fresh.ExportParameters(includePrivateParameters: true);
        File.WriteAllText(path, JsonSerializer.Serialize(new JsonObject
        {
            ["kty"] = "EC",
            ["crv"] = "P-256",
            ["d"] = Base64UrlEncoder.Encode(p.D!),
            ["x"] = Base64UrlEncoder.Encode(p.Q.X!),
            ["y"] = Base64UrlEncoder.Encode(p.Q.Y!),
        }));
        RestrictToOwner(path);
        logger?.LogInformation("minted host signing key at {Path}", path);
        return new EmbeddedAuth(fresh);
    }

    /// <summary>
    /// The local admin credential — full authority over pairing and the
    /// device roster. Lives next to the signing key, mode 0600; the desktop
    /// UI reads it from disk (same machine, same user).
    /// </summary>
    public static string LoadOrCreateAdminToken(string hostDir, ILogger? logger = null)
    {
        var path = Path.Combine(hostDir, "admin-token");
        if (File.Exists(path))
        {
            var existing = File.ReadAllText(path).Trim();
            if (existing.Length > 0)
            {
                return existing;
            }
        }
        Directory.CreateDirectory(hostDir);
        var token = $"axnadm_{Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32))}";
        File.WriteAllText(path, token);
        RestrictToOwner(path);
        logger?.LogInformation("minted host admin token at {Path}", path);
        return token;
    }

    /// <summary>0600 where the OS supports it; ACLs are the Windows story (later hardening).</summary>
    private static void RestrictToOwner(string path)
    {
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
    }

    /// <summary>A secret for another purpose, derived from the identity key — nothing extra to store.</summary>
    public byte[] DeriveSecret(string purpose) => HKDF.DeriveKey(
        HashAlgorithmName.SHA256, _key.ExportParameters(includePrivateParameters: true).D!, 32,
        info: Encoding.UTF8.GetBytes(purpose));

    /// <summary>Short-lived access JWT for a paired device: iss=aud=host, sub=owner, dev=device,
    /// gen=the refresh token it was issued with (<see cref="DeviceStore.DeviceEntry.Generation"/>).</summary>
    public string MintAccessToken(string deviceId, int generation)
    {
        var creds = new SigningCredentials(
            new ECDsaSecurityKey(_key) { KeyId = _kid }, SecurityAlgorithms.EcdsaSha256);
        return _handler.CreateEncodedJwt(new SecurityTokenDescriptor
        {
            Issuer = HostId,
            Audience = HostId,
            Expires = DateTime.UtcNow + AccessTokenTtl,
            SigningCredentials = creds,
            Claims = new Dictionary<string, object>
            {
                ["sub"] = OwnerSub,
                [DeviceClaim] = deviceId,
                [GenerationClaim] = generation,
            },
        });
    }

    /// <summary>What a valid access token says; null when the token fails any check.
    /// Says nothing about the roster — see <see cref="DeviceAccess"/>.</summary>
    public AccessClaims? ValidateAccessToken(string? token)
    {
        if (string.IsNullOrEmpty(token))
        {
            return null;
        }
        try
        {
            var principal = _handler.ValidateToken(token, _validation, out _);
            var dev = principal.FindFirst(DeviceClaim)?.Value;
            // Tokens minted before the claim existed carry no generation.
            var generation = int.TryParse(principal.FindFirst(GenerationClaim)?.Value, out var g) ? g : (int?)null;
            return string.IsNullOrEmpty(dev) ? null : new AccessClaims(dev, generation);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>Public JWKS document — clients never need the private half.</summary>
    public JsonObject JwksDocument()
    {
        var p = _key.ExportParameters(includePrivateParameters: false);
        return new JsonObject
        {
            ["keys"] = new JsonArray
            {
                new JsonObject
                {
                    ["kty"] = "EC",
                    ["crv"] = "P-256",
                    ["x"] = Base64UrlEncoder.Encode(p.Q.X!),
                    ["y"] = Base64UrlEncoder.Encode(p.Q.Y!),
                    ["kid"] = _kid,
                    ["use"] = "sig",
                    ["alg"] = "ES256",
                },
            },
        };
    }
}

/// <summary>The device an access token was issued to, and with which refresh token.</summary>
public readonly record struct AccessClaims(string DeviceId, int? Generation);
