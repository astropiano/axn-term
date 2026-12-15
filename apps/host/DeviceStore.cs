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
        string? PrevRefreshHash = null, DateTimeOffset PrevUntil = default,
        /// <summary>Stable client-side install id — re-pairing with the
        /// same key rotates THIS entry instead of appending a duplicate.</summary>
        string? Key = null,
        /// <summary>Refresh-token expiry — sliding, extended on rotate.
        /// Past it the credential is dead; the entry moves to history.</summary>
        DateTimeOffset ExpiresAt = default);

    /// <summary>A removed/expired authorization kept for the connections
    /// history — "what connected, and when" — for a bounded time.</summary>
    public sealed record HistoryEntry(
        string Id, string Name, DateTimeOffset CreatedAt, DateTimeOffset LastSeenAt,
        DateTimeOffset RemovedAt, string Reason);

    public enum RotateResult { Ok, UnknownDevice, TokenReuse, Superseded }

    /// <summary>How long an unused refresh token stays valid — sliding,
    /// every successful rotate extends it. 30 days of silence = re-pair.</summary>
    public static readonly TimeSpan RefreshTtl = TimeSpan.FromDays(30);

    /// <summary>History records drop out after this long.</summary>
    public static readonly TimeSpan HistoryRetention = TimeSpan.FromDays(30);

    /// <summary>
    /// How long the just-rotated-away hash stays "known". Two clients (or
    /// two app windows sharing the keychain) can legitimately present the
    /// same token at once — the loser must retry with the new one, not be
    /// treated as token theft. Only the immediately previous token gets
    /// this grace.
    /// </summary>
    public static readonly TimeSpan RotationGrace = TimeSpan.FromMinutes(1);

    private readonly string _path;
    private readonly string _historyPath;
    private readonly Dictionary<string, DeviceEntry> _devices = new();
    private readonly List<HistoryEntry> _history = new();
    private readonly object _gate = new();

    public DeviceStore(string path)
    {
        _path = path;
        _historyPath = path + ".history";
        try
        {
            if (File.Exists(path))
            {
                foreach (var e in JsonSerializer.Deserialize<List<DeviceEntry>>(File.ReadAllText(path)) ?? [])
                {
                    // Pre-expiry rosters carry no ExpiresAt — slide from
                    // lastSeen so an old roster doesn't flush to history.
                    _devices[e.Id] = e.ExpiresAt == default
                        ? e with { ExpiresAt = e.LastSeenAt + RefreshTtl }
                        : e;
                }
            }
            if (File.Exists(_historyPath))
            {
                _history.AddRange(JsonSerializer.Deserialize<List<HistoryEntry>>(
                    File.ReadAllText(_historyPath)) ?? []);
            }
        }
        catch
        {
            // A corrupt roster must not serve stale trust — start empty.
            _devices.Clear();
            _history.Clear();
        }
        Prune();
    }

    /// <summary>Mint a device + its first refresh token. A client that
    /// sends its stable install `key` dedupes onto the same entry —
    /// re-pairing one physical device must not stack roster rows.</summary>
    public (DeviceEntry Device, string RefreshToken) Issue(string? name, string? key = null)
    {
        lock (_gate)
        {
            var now = DateTimeOffset.UtcNow;
            var display = string.IsNullOrWhiteSpace(name) ? "device" : name.Trim();
            string? id = null;
            if (!string.IsNullOrWhiteSpace(key))
            {
                var existing = _devices.Values.FirstOrDefault(d => d.Key == key.Trim());
                if (existing is not null) id = existing.Id;
            }
            id ??= $"dev_{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}";
            var refresh = NewRefreshToken(id);
            _devices.TryGetValue(id, out var old);
            // Re-pairing a keyed device supersedes its current refresh token —
            // keep the rotation grace or any holder of the previous token
            // (a refresh in flight on the phone, a second window) reads as
            // REUSE and gets the whole device revoked.
            var entry = new DeviceEntry(id, display,
                Hash(refresh), old?.CreatedAt ?? now,
                now, PrevRefreshHash: old?.RefreshHash,
                PrevUntil: old is null ? default : now + RotationGrace,
                Key: string.IsNullOrWhiteSpace(key) ? null : key.Trim(),
                ExpiresAt: now + RefreshTtl);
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
            var now = DateTimeOffset.UtcNow;
            if (entry.ExpiresAt != default && entry.ExpiresAt < now)
            {
                // Refresh token dead — the credential is gone for good;
                // the entry belongs in history, not the roster.
                _devices.Remove(deviceId);
                AddHistory(entry, "expired");
                Save();
                return (RotateResult.UnknownDevice, null, null);
            }
            var next = NewRefreshToken(deviceId);
            var updated = entry with
            {
                RefreshHash = Hash(next),
                PrevRefreshHash = entry.RefreshHash,
                PrevUntil = now + RotationGrace,
                LastSeenAt = now,
                ExpiresAt = now + RefreshTtl,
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
            Prune();
            return _devices.Values.OrderByDescending(d => d.LastSeenAt).ToList();
        }
    }

    public IReadOnlyList<HistoryEntry> ListHistory()
    {
        lock (_gate)
        {
            Prune();
            return _history.OrderByDescending(h => h.RemovedAt).ToList();
        }
    }

    public bool Revoke(string id)
    {
        lock (_gate)
        {
            if (!_devices.Remove(id, out var entry))
            {
                return false;
            }
            AddHistory(entry, "revoked");
            Save();
            return true;
        }
    }

    /// <summary>Expired credentials leave the roster for history; history
    /// records age out past the retention window.</summary>
    private void Prune()
    {
        var now = DateTimeOffset.UtcNow;
        foreach (var (id, e) in _devices.ToList())
        {
            if (e.ExpiresAt != default && e.ExpiresAt < now)
            {
                _devices.Remove(id);
                AddHistory(e, "expired");
            }
        }
        _history.RemoveAll(h => now - h.RemovedAt > HistoryRetention);
    }

    private void AddHistory(DeviceEntry e, string reason)
    {
        _history.Add(new HistoryEntry(e.Id, e.Name, e.CreatedAt, e.LastSeenAt,
            DateTimeOffset.UtcNow, reason));
        SaveHistory();
    }

    private void Save()
    {
        var tmp = _path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(_devices.Values.ToList()));
        File.Move(tmp, _path, overwrite: true);
    }

    private void SaveHistory()
    {
        var tmp = _historyPath + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(_history));
        File.Move(tmp, _historyPath, overwrite: true);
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
