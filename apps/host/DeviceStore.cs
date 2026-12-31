using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.IdentityModel.Tokens;

namespace AxnTerm.Host;

/// <summary>
/// The paired-device roster, persisted to <c>devices.json</c>. A refresh
/// token is <c>axnrt_&lt;deviceId&gt;_&lt;secret&gt;</c>; the store keeps only its
/// SHA-256 hash. Rotation is OAuth2-style: presenting a token whose successor
/// is in use revokes the device (refresh-token reuse detection). While the
/// successor was never used, its answer may have been lost on the way — the
/// old token then gets the same successor again.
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
        DateTimeOffset ExpiresAt = default,
        /// <summary>Counts the refresh tokens of this device; access tokens
        /// carry it, which tells which refresh token arrived.</summary>
        int Generation = 0,
        /// <summary>An access token of this generation was presented — the
        /// client has the current refresh token, the one before is spent.</summary>
        bool Used = false);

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
    private readonly byte[] _rotationSecret;

    /// <summary>A device left the roster, for whatever reason. Raised while
    /// the store is locked, before anything is written: a full disk must not
    /// keep a revoked device connected.</summary>
    public event Action<string>? Removed;

    /// <param name="rotationSecret">Keyed input of the token rotation, stable across restarts.</param>
    public DeviceStore(string path, byte[] rotationSecret)
    {
        _rotationSecret = rotationSecret;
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
                ExpiresAt: now + RefreshTtl,
                Generation: (old?.Generation ?? 0) + 1);
            _devices[id] = entry;
            Save();
            return (entry, refresh);
        }
    }

    /// <summary>
    /// Exchange the presented refresh token for its successor. A token that
    /// is neither the current one nor the one before an unused one is reuse —
    /// the device is revoked and the caller told why.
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
            var now = DateTimeOffset.UtcNow;
            // Derived, not random: a repeated exchange must return the token
            // the first one did, or two windows would each get their own and
            // the loser's would read as reuse.
            var next = NextRefreshToken(deviceId, presented);
            var current = Hash(presented) == entry.RefreshHash;
            if (!current && (entry.Used || Hash(next) != entry.RefreshHash))
            {
                // Rotation grace: the token just moved on — another client
                // legitimately holds the new one (a second window sharing
                // the keychain). Tell the caller to converge, don't revoke.
                if (entry.PrevRefreshHash == Hash(presented) && entry.PrevUntil > now)
                {
                    return (RotateResult.Superseded, entry, null);
                }
                Remove(entry, "revoked");
                return (RotateResult.TokenReuse, entry, null);
            }
            if (entry.ExpiresAt != default && entry.ExpiresAt < now)
            {
                // Refresh token dead — the credential is gone for good;
                // the entry belongs in history, not the roster.
                Remove(entry, "expired");
                return (RotateResult.UnknownDevice, null, null);
            }
            var updated = entry with { LastSeenAt = now, ExpiresAt = now + RefreshTtl };
            if (current)
            {
                updated = updated with
                {
                    RefreshHash = Hash(next),
                    PrevRefreshHash = entry.RefreshHash,
                    PrevUntil = now + RotationGrace,
                    Generation = entry.Generation + 1,
                    Used = false,
                };
            }
            _devices[deviceId] = updated;
            Save();
            return (RotateResult.Ok, updated, next);
        }
    }

    /// <summary>
    /// A valid access token is being used: false when its device is no longer
    /// paired. The first use per generation is written down, so a restart
    /// does not make the previous refresh token exchangeable again.
    /// </summary>
    public bool Use(AccessClaims claims)
    {
        lock (_gate)
        {
            if (!_devices.TryGetValue(claims.DeviceId, out var entry))
            {
                return false;
            }
            if (!entry.Used && claims.Generation == entry.Generation)
            {
                _devices[entry.Id] = entry with { Used = true };
                Save();
            }
            return true;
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
            if (!_devices.TryGetValue(id, out var entry))
            {
                return false;
            }
            Remove(entry, "revoked");
            return true;
        }
    }

    /// <summary>Expired credentials leave the roster for history; history
    /// records age out past the retention window.</summary>
    private void Prune()
    {
        var now = DateTimeOffset.UtcNow;
        foreach (var e in _devices.Values.ToList())
        {
            if (e.ExpiresAt != default && e.ExpiresAt < now)
            {
                Remove(e, "expired");
            }
        }
        _history.RemoveAll(h => now - h.RemovedAt > HistoryRetention);
    }

    private void Remove(DeviceEntry e, string reason)
    {
        _devices.Remove(e.Id);
        Removed?.Invoke(e.Id);
        // Roster first: failing in between loses a history row, not a revoke.
        Save();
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

    private string NextRefreshToken(string deviceId, string token) =>
        $"axnrt_{deviceId}_{Base64UrlEncoder.Encode(HMACSHA256.HashData(_rotationSecret, Encoding.UTF8.GetBytes(token)))}";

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
