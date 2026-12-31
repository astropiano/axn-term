namespace AxnTerm.Host;

/// <summary>
/// Decides whether an access token still opens this host: a valid signature
/// AND a device that is still on the roster. Live connections register here,
/// so a device leaving the roster (revoked, token reuse, expired) ends them.
/// </summary>
public sealed class DeviceAccess
{
    private readonly EmbeddedAuth _auth;
    private readonly DeviceStore _devices;
    private readonly Dictionary<string, HashSet<DeviceConnection>> _live = new();
    private readonly object _gate = new();

    public DeviceAccess(EmbeddedAuth auth, DeviceStore devices)
    {
        _auth = auth;
        _devices = devices;
        devices.Removed += AbortAll;
    }

    /// <summary>For one request; connections that stay open use <see cref="Admit"/>.</summary>
    public bool Check(string? token) =>
        _auth.ValidateAccessToken(token) is { } claims && _devices.Use(claims);

    /// <summary>
    /// Admits a connection that stays open; null when refused. Dispose the
    /// result when it ends. <paramref name="abort"/> must not block.
    /// </summary>
    public DeviceConnection? Admit(string? token, Action abort)
    {
        if (_auth.ValidateAccessToken(token) is not { } claims)
        {
            return null;
        }
        // Register first, ask the roster second: a revoke in between finds
        // the connection, one before that is seen by the roster check.
        var connection = new DeviceConnection(this, claims.DeviceId, abort);
        lock (_gate)
        {
            if (!_live.TryGetValue(claims.DeviceId, out var open))
            {
                _live[claims.DeviceId] = open = new();
            }
            open.Add(connection);
        }
        var admitted = false;
        try
        {
            admitted = _devices.Use(claims);
            return admitted ? connection : null;
        }
        finally
        {
            if (!admitted)
            {
                connection.Dispose();
            }
        }
    }

    private void AbortAll(string deviceId)
    {
        // Under the lock: a connection that ends right now waits in Dispose,
        // so its (pooled) HttpContext is never aborted after it was handed on.
        lock (_gate)
        {
            if (!_live.TryGetValue(deviceId, out var open))
            {
                return;
            }
            foreach (var connection in open.ToArray())
            {
                connection.Abort();
            }
        }
    }

    internal void Close(DeviceConnection connection)
    {
        lock (_gate)
        {
            if (_live.TryGetValue(connection.DeviceId, out var open) && open.Remove(connection) && open.Count == 0)
            {
                _live.Remove(connection.DeviceId);
            }
        }
    }
}

/// <summary>A live connection of a paired device.</summary>
public sealed class DeviceConnection(DeviceAccess access, string deviceId, Action abort) : IDisposable
{
    public string DeviceId { get; } = deviceId;
    internal void Abort() => abort();
    public void Dispose() => access.Close(this);
}
