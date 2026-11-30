namespace AxnTerm.Gateway;

/// <summary>
/// The last hub hello attempts per account, so a client can ask "what
/// happened to my desktop?" (GET /remote/status) instead of the user
/// reading gateway logs. Keyed only by subjects whose token signature was
/// verified (<see cref="GatewayAuth.SignedSubject"/>), so forged tokens are
/// never recorded. Bounded: at most <see cref="PerAccount"/> attempts per
/// account, at most <c>maxAccounts</c> accounts (least recently written
/// evicted first), nothing older than <c>ttl</c>. In memory: a restart
/// forgets, which is fine for a "why isn't it connecting" view.
/// </summary>
public sealed class RemoteDiagnostics
{
    public const int PerAccount = 20;
    public const int DefaultMaxAccounts = 1000;
    public static readonly TimeSpan DefaultTtl = TimeSpan.FromHours(24);

    private readonly TimeProvider _clock;
    private readonly int _maxAccounts;
    private readonly TimeSpan _ttl;
    private readonly object _gate = new();
    // LRU order: most recently written account first.
    private readonly LinkedList<Account> _lru = new();
    private readonly Dictionary<string, LinkedListNode<Account>> _accounts = new(StringComparer.Ordinal);

    public RemoteDiagnostics(TimeProvider? clock = null, int maxAccounts = DefaultMaxAccounts, TimeSpan? ttl = null)
    {
        _clock = clock ?? TimeProvider.System;
        _maxAccounts = Math.Max(1, maxAccounts);
        _ttl = ttl is { } t && t > TimeSpan.Zero ? t : DefaultTtl;
    }

    public sealed record Attempt(
        DateTimeOffset At,
        string Role,
        string? Session,
        bool Accepted,
        string? Reason);

    private sealed record Account(string Sub, LinkedList<Attempt> Attempts);

    /// <summary>Accounts currently held (expired ones dropped first).</summary>
    public int AccountCount
    {
        get
        {
            lock (_gate)
            {
                Purge(_clock.GetUtcNow());
                return _accounts.Count;
            }
        }
    }

    public void Record(string? sub, string role, string? session, bool accepted, string? reason)
    {
        if (string.IsNullOrEmpty(sub))
        {
            return; // no account to show it to
        }
        var now = _clock.GetUtcNow();
        lock (_gate)
        {
            Purge(now);
            if (_accounts.TryGetValue(sub, out var node))
            {
                _lru.Remove(node);
                _lru.AddFirst(node);
            }
            else
            {
                node = _lru.AddFirst(new Account(sub, new LinkedList<Attempt>()));
                _accounts[sub] = node;
                while (_accounts.Count > _maxAccounts)
                {
                    var oldest = _lru.Last!;
                    _lru.RemoveLast();
                    _accounts.Remove(oldest.Value.Sub);
                }
            }
            var list = node.Value.Attempts;
            list.AddFirst(new Attempt(now, role, session, accepted, reason));
            while (list.Count > PerAccount)
            {
                list.RemoveLast();
            }
        }
    }

    /// <summary>Newest first, expired attempts left out.</summary>
    public IReadOnlyList<Attempt> For(string sub)
    {
        var cutoff = _clock.GetUtcNow() - _ttl;
        lock (_gate)
        {
            return _accounts.TryGetValue(sub, out var node)
                ? [.. node.Value.Attempts.Where(a => a.At > cutoff)]
                : [];
        }
    }

    // Drop accounts whose newest attempt has expired. The LRU tail is the
    // least recently written account, so expired ones collect there.
    private void Purge(DateTimeOffset now)
    {
        var cutoff = now - _ttl;
        while (_lru.Last is { } last && last.Value.Attempts.First!.Value.At <= cutoff)
        {
            _lru.RemoveLast();
            _accounts.Remove(last.Value.Sub);
        }
    }
}
