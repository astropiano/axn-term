namespace AxnTerm.Gateway;

/// <summary>One open proxied connection to a user's session host.</summary>
public sealed record OpenConnection(
    long Id,
    string UserId,
    string Endpoint,
    DateTimeOffset OpenedAt,
    string? Subject = null,
    string? Username = null,
    string? ClientIp = null);

/// <summary>
/// Who is connected to their session host right now: every proxied
/// WebSocket (/ws, /cloud, /ramphastos, /tasks) per user, and when a user
/// last had one. The audit trail reads durations from it, the idle reaper
/// decides from it which containers nobody is using.
///
/// In memory only — a gateway restart starts empty, so a user the registry
/// has never seen counts as active at <see cref="StartedAt"/>, not as idle
/// since forever. A user keeps one small entry (the time of their last
/// connection) after disconnecting; that is bounded by the number of
/// accounts.
/// </summary>
public sealed class ConnectionRegistry
{
    private readonly TimeProvider _time;
    private readonly object _lock = new();
    private readonly Dictionary<string, UserEntry> _users = new(StringComparer.Ordinal);
    private long _nextId;

    public ConnectionRegistry(TimeProvider time)
    {
        _time = time;
        StartedAt = time.GetUtcNow();
    }

    /// <summary>When this gateway process started tracking connections.</summary>
    public DateTimeOffset StartedAt { get; }

    /// <summary>
    /// Registers a connection. Call it BEFORE ensuring the session host:
    /// the reaper re-checks the count under the user's spawn lock, so a
    /// connection that is still waiting for its container already protects it.
    /// </summary>
    public OpenConnection Open(
        string userId, string endpoint, string? subject = null, string? username = null, string? clientIp = null)
    {
        lock (_lock)
        {
            var connection = new OpenConnection(
                ++_nextId, userId, endpoint, _time.GetUtcNow(), subject, username, clientIp);
            if (!_users.TryGetValue(userId, out var entry))
            {
                entry = new UserEntry();
                _users[userId] = entry;
            }
            entry.Open[connection.Id] = connection;
            return connection;
        }
    }

    /// <summary>
    /// Unregisters a connection and returns how long it was open; null when
    /// it was already closed (closing twice is harmless).
    /// </summary>
    public TimeSpan? Close(OpenConnection connection)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(connection.UserId, out var entry) || !entry.Open.Remove(connection.Id))
            {
                return null;
            }
            var now = _time.GetUtcNow();
            entry.LastClosedAt = now;
            return now - connection.OpenedAt;
        }
    }

    /// <summary>Open connections of one user.</summary>
    public int Count(string userId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var entry) ? entry.Open.Count : 0;
        }
    }

    /// <summary>
    /// The last moment the user had a connection: now while one is open,
    /// else when the last one closed, else <see cref="StartedAt"/>.
    /// </summary>
    public DateTimeOffset LastActivity(string userId)
    {
        lock (_lock)
        {
            return LastActivityLocked(userId, _time.GetUtcNow());
        }
    }

    /// <summary>
    /// How long the user has had no connection at all; null while at least
    /// one is open.
    /// </summary>
    public TimeSpan? IdleFor(string userId)
    {
        lock (_lock)
        {
            if (_users.TryGetValue(userId, out var entry) && entry.Open.Count > 0)
            {
                return null;
            }
            var now = _time.GetUtcNow();
            return now - LastActivityLocked(userId, now);
        }
    }

    /// <summary>Open connections, of one user or of everyone, oldest first.</summary>
    public IReadOnlyList<OpenConnection> Connections(string? userId = null)
    {
        lock (_lock)
        {
            var entries = userId is null
                ? _users.Values
                : _users.TryGetValue(userId, out var entry) ? [entry] : Enumerable.Empty<UserEntry>();
            return entries.SelectMany(e => e.Open.Values).OrderBy(c => c.Id).ToArray();
        }
    }

    private DateTimeOffset LastActivityLocked(string userId, DateTimeOffset now)
    {
        if (!_users.TryGetValue(userId, out var entry))
        {
            return StartedAt;
        }
        return entry.Open.Count > 0 ? now : entry.LastClosedAt ?? StartedAt;
    }

    private sealed class UserEntry
    {
        public Dictionary<long, OpenConnection> Open { get; } = new();
        public DateTimeOffset? LastClosedAt { get; set; }
    }
}
