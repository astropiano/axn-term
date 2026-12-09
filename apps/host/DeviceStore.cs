using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.IdentityModel.Tokens;

namespace AxnTerm.Host;

/// <summary>
/// The paired-device roster, persisted to <c>devices.json</c>. A refresh
/// token is <c>axnrt_&lt;deviceId&gt;_&lt;secret&gt;</c>; the store keeps only its
/// SHA-256 hash. Rotation is strict OAuth2-style: presenting any token but
/// the current one revokes the device (refresh-token reuse detection).
/// </summary>
public sealed class DeviceStore
{
    public sealed record DeviceEntry(
        string Id, string Name, string RefreshHash, DateTimeOffset CreatedAt, DateTimeOffset LastSeenAt,
        string? PrevRefreshHash = null, DateTimeOffset PrevUntil = default);

    public enum RotateResult { Ok, UnknownDevice, TokenReuse, Superseded }

    /// <summary>
    /// How long the just-rotated-away hash stays "known". Two clients (or
    /// two app windows sharing the keychain) can legitimately present the
    /// same token at once — the loser must retry with the new one, not be
    /// treated as token theft. Only the immediately previous token gets
    /// this grace.
    /// </summary>
    public static readonly TimeSpan RotationGrace = TimeSpan.FromMinutes(1);

    private readonly string _path;
    private readonly Dictionary<string, DeviceEntry> _devices = new();
    private readonly object _gate = new();

    public DeviceStore(string path)
    {
        _path = path;
        try
        {
            if (File.Exists(path))
            {
                foreach (var e in JsonSerializer.Deserialize<List<DeviceEntry>>(File.ReadAllText(path)) ?? [])
                {
                    _devices[e.Id] = e;
                }
            }
        }
        catch
        {
            // A corrupt roster must not serve stale trust — start empty.
            _devices.Clear();
        }
    }

    /// <summary>Mint a device + its first refresh token.</summary>
    public (DeviceEntry Device, string RefreshToken) Issue(string? name)
    {
        lock (_gate)
        {
            var id = $"dev_{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}";
            var refresh = NewRefreshToken(id);
            var entry = new DeviceEntry(id, string.IsNullOrWhiteSpace(name) ? "device" : name.Trim(),
                Hash(refresh), DateTimeOffset.UtcNow, DateTimeOffset.UtcNow);
            _devices[id] = entry;
            Save();
            return (entry, refresh);
        }
    }

    /// <summary>
    /// Exchange the presented refresh token for a new one. A token whose
    /// device exists but whose hash is stale is reuse — the device is
    /// revoked and the caller told why.
    /// </summary>
    public (RotateResult Result, DeviceEntry? Device, string? NewRefreshToken) Rotate(string presented)
    {
        var deviceId = DeviceIdOf(presented);
        lock (_gate)
        {
            if (deviceId is null || !_devices.TryGetValue(deviceId, out var entry))
            {
                return (RotateResult.UnknownDevice, null, null);
            }
            if (Hash(presented) != entry.RefreshHash)
            {
                // Rotation grace: the token just moved on — another client
                // legitimately holds the new one (a second window sharing
                // the keychain). Tell the caller to converge, don't revoke.
                if (entry.PrevRefreshHash == Hash(presented) && entry.PrevUntil > DateTimeOffset.UtcNow)
                {
                    return (RotateResult.Superseded, entry, null);
                }
                _devices.Remove(deviceId);
                Save();
                return (RotateResult.TokenReuse, entry, null);
            }
            var next = NewRefreshToken(deviceId);
            var updated = entry with
            {
                RefreshHash = Hash(next),
                PrevRefreshHash = entry.RefreshHash,
                PrevUntil = DateTimeOffset.UtcNow + RotationGrace,
                LastSeenAt = DateTimeOffset.UtcNow,
            };
            _devices[deviceId] = updated;
            Save();
            return (RotateResult.Ok, updated, next);
        }
    }

    public IReadOnlyList<DeviceEntry> List()
    {
        lock (_gate)
        {
            return _devices.Values.OrderBy(d => d.CreatedAt).ToList();
        }
    }

    public bool Revoke(string id)
    {
        lock (_gate)
        {
            if (!_devices.Remove(id))
            {
                return false;
            }
            Save();
            return true;
        }
    }

    private void Save()
    {
        var tmp = _path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(_devices.Values.ToList()));
        File.Move(tmp, _path, overwrite: true);
    }

    private static string NewRefreshToken(string deviceId) =>
        $"axnrt_{deviceId}_{Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32))}";

    /// <summary>Device id embedded in a refresh token, or null for a malformed token.</summary>
    private static string? DeviceIdOf(string token)
    {
        // axnrt_dev_<8hex>_<secret> — '_' appears in both the device id
        // AND the base64url secret, so parse by the fixed prefix+length.
        const string prefix = "axnrt_dev_";
        const int idLen = 8;
        return token.Length > prefix.Length + idLen && token.StartsWith(prefix, StringComparison.Ordinal)
            ? $"dev_{token[prefix.Length..(prefix.Length + idLen)]}"
            : null;
    }

    private static string Hash(string token) =>
        Base64UrlEncoder.Encode(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
}
