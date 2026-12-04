using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Microsoft.IdentityModel.Tokens;

namespace AxnTerm.Host;

/// <summary>
/// One-time pairing keys, in memory. A key redeems exactly once inside its
/// TTL; outstanding keys die with the process, which is fine — they are
/// meant to be minted right before a phone/desktop is in front of the QR.
/// </summary>
public sealed class PairingStore
{
    public static readonly TimeSpan KeyTtl = TimeSpan.FromMinutes(15);

    // key hash → expiry (utc ticks); hashing keeps the raw secret out of
    // memory dumps/logs.
    private readonly ConcurrentDictionary<string, long> _keys = new();
    private long _sweepAfter;

    public (string Key, DateTimeOffset ExpiresAt) Issue()
    {
        var key = $"axnpk_{Base64UrlEncoder.Encode(RandomNumberGenerator.GetBytes(32))}";
        var expires = DateTimeOffset.UtcNow + KeyTtl;
        Sweep();
        _keys[Hash(key)] = expires.UtcTicks;
        return (key, expires);
    }

    /// <summary>Consume the key — true only on first, unexpired redemption.</summary>
    public bool Redeem(string key)
    {
        Sweep();
        return _keys.TryRemove(Hash(key), out var expires) && expires > DateTimeOffset.UtcNow.UtcTicks;
    }

    private void Sweep()
    {
        var now = DateTimeOffset.UtcNow.UtcTicks;
        if (now < _sweepAfter)
        {
            return;
        }
        _sweepAfter = now + TimeSpan.FromMinutes(1).Ticks;
        foreach (var (hash, exp) in _keys)
        {
            if (exp <= now)
            {
                _keys.TryRemove(hash, out _);
            }
        }
    }

    private static string Hash(string key) =>
        Base64UrlEncoder.Encode(SHA256.HashData(Encoding.UTF8.GetBytes(key)));
}
