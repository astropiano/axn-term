using System.Net;
using System.Threading.RateLimiting;

namespace AxnTerm.Gateway;

/// <summary>
/// Origins allowed to call the gateway from a browser: CORS and WebSocket
/// upgrades (/remote, /ws, /cloud, /ramphastos, /tasks). Configured with
/// <c>Cors:AllowedOrigins</c> (comma-separated). Patterns are
/// <c>scheme://host[:port]</c>; the host may start with <c>*.</c> and the
/// port may be <c>*</c> (any port, including none). <c>*</c> alone allows
/// every origin (the old behaviour). Requests without an Origin header
/// (native/desktop clients, curl) and same-origin requests are always
/// allowed: Origin is a browser control, not authentication.
/// </summary>
public sealed class OriginPolicy
{
    /// <summary>
    /// Used when <c>Cors:AllowedOrigins</c> is unset: the desktop webview
    /// (Tauri: tauri://localhost on macOS/Linux, http(s)://tauri.localhost
    /// on Windows), the mobile app (Capacitor: https://localhost, iOS
    /// capacitor://localhost) and local dev servers on any port. Real
    /// deployments add their public/LAN web origins.
    /// </summary>
    public static readonly string[] Defaults =
    [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "capacitor://localhost",
        "http://localhost:*",
        "https://localhost:*",
        "http://127.0.0.1:*",
        "https://127.0.0.1:*",
        "http://*.localhost:*",
        "https://*.localhost:*",
    ];

    /// <summary>Paths whose WebSocket upgrades are origin-checked.</summary>
    public static readonly string[] WebSocketPaths = ["/remote", "/ws", "/cloud", "/ramphastos", "/tasks"];

    private readonly List<Pattern> _patterns = [];

    private readonly record struct Pattern(string Scheme, string Host, bool WildcardHost, int? Port, bool AnyPort);

    public bool AllowAny { get; }

    public OriginPolicy(IEnumerable<string> patterns)
    {
        foreach (var raw in patterns)
        {
            var p = raw.Trim().TrimEnd('/');
            if (p.Length == 0)
            {
                continue;
            }
            if (p == "*")
            {
                AllowAny = true;
                continue;
            }
            var sep = p.IndexOf("://", StringComparison.Ordinal);
            if (sep <= 0)
            {
                throw new InvalidOperationException($"Cors:AllowedOrigins: '{raw}' is not scheme://host[:port]");
            }
            var scheme = p[..sep].ToLowerInvariant();
            var host = p[(sep + 3)..].ToLowerInvariant();
            int? port = null;
            var anyPort = false;
            var colon = host.LastIndexOf(':');
            if (colon > 0 && !host.EndsWith(']'))
            {
                var portText = host[(colon + 1)..];
                host = host[..colon];
                if (portText == "*")
                {
                    anyPort = true;
                }
                else if (int.TryParse(portText, out var n))
                {
                    port = n;
                }
                else
                {
                    throw new InvalidOperationException($"Cors:AllowedOrigins: bad port in '{raw}'");
                }
            }
            var wildcard = host.StartsWith("*.", StringComparison.Ordinal);
            _patterns.Add(new Pattern(scheme, wildcard ? host[1..] : host, wildcard, port, anyPort));
        }
    }

    /// <summary>Unset/blank = <see cref="Defaults"/>.</summary>
    public static OriginPolicy FromConfig(string? value) =>
        string.IsNullOrWhiteSpace(value)
            ? new OriginPolicy(Defaults)
            : new OriginPolicy(value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

    public bool IsAllowed(string? origin)
    {
        if (AllowAny)
        {
            return true;
        }
        if (string.IsNullOrEmpty(origin) || !Uri.TryCreate(origin, UriKind.Absolute, out var uri))
        {
            return false; // includes the opaque "null" origin
        }
        var scheme = uri.Scheme.ToLowerInvariant();
        var host = uri.Host.ToLowerInvariant();
        foreach (var p in _patterns)
        {
            if (p.Scheme != scheme)
            {
                continue;
            }
            var hostOk = p.WildcardHost
                ? host.Length > p.Host.Length && host.EndsWith(p.Host, StringComparison.Ordinal)
                : host == p.Host;
            if (!hostOk)
            {
                continue;
            }
            if (p.AnyPort || (p.Port is { } port ? uri.Port == port : uri.IsDefaultPort || uri.Port == -1))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// No Origin header (native clients) or same origin as the request's
    /// Host: allowed. Otherwise the configured list decides.
    /// </summary>
    public bool IsAllowedRequest(HttpRequest request)
    {
        var origin = request.Headers.Origin.ToString();
        if (string.IsNullOrEmpty(origin))
        {
            return true;
        }
        if (Uri.TryCreate(origin, UriKind.Absolute, out var uri) && request.Host.HasValue
            && string.Equals(uri.Authority, request.Host.Value, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return IsAllowed(origin);
    }

    /// <summary>A WebSocket handshake (HTTP/1.1 Upgrade or HTTP/2 extended CONNECT).</summary>
    public static bool IsWebSocketUpgrade(HttpRequest request) =>
        HttpMethods.IsConnect(request.Method)
        || request.Headers.Upgrade.Any(v => v is not null && v.Contains("websocket", StringComparison.OrdinalIgnoreCase));

    public static bool IsWebSocketPath(PathString path) =>
        WebSocketPaths.Any(p => path.StartsWithSegments(p, StringComparison.OrdinalIgnoreCase));
}

/// <summary>Per-IP rate limit for the unauthenticated /remote surface.</summary>
public static class RemoteRateLimit
{
    public const int DefaultPermitsPerMinute = 120;

    /// <summary>
    /// Fixed-window limiter keyed by client IP for requests under /remote
    /// (hub upgrades and /remote/* lookups) and the unauthenticated pairing
    /// endpoints (/pair, /token) — the trust ceremony. Other paths are not
    /// limited.
    /// <paramref name="permitsPerWindow"/> &lt;= 0 disables it. Behind a
    /// reverse proxy the IP is the client's only when forwarded headers are
    /// honoured.
    /// </summary>
    public static PartitionedRateLimiter<HttpContext> Create(int permitsPerWindow, TimeSpan window) =>
        PartitionedRateLimiter.Create<HttpContext, string>(context =>
        {
            var path = context.Request.Path;
            var limited = path.StartsWithSegments("/remote", StringComparison.OrdinalIgnoreCase)
                || path.StartsWithSegments("/pair", StringComparison.OrdinalIgnoreCase)
                || path.StartsWithSegments("/token", StringComparison.OrdinalIgnoreCase);
            if (permitsPerWindow <= 0 || !limited)
            {
                return RateLimitPartition.GetNoLimiter("unlimited");
            }
            var ip = context.Connection.RemoteIpAddress ?? IPAddress.None;
            if (ip.IsIPv4MappedToIPv6)
            {
                ip = ip.MapToIPv4();
            }
            return RateLimitPartition.GetFixedWindowLimiter(ip.ToString(), _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = permitsPerWindow,
                Window = window,
                QueueLimit = 0,
            });
        });
}
