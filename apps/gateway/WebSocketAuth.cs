using System.Net.WebSockets;
using Microsoft.AspNetCore.Http.Features;

namespace AxnTerm.Gateway;

/// <summary>
/// Bearer token transport for WebSocket upgrades. Browsers cannot set
/// request headers on a WebSocket, so clients send the token as a
/// subprotocol: <c>Sec-WebSocket-Protocol: axn.v1, bearer.&lt;jwt&gt;</c>.
/// The gateway reads it during the upgrade and accepts the socket with
/// <c>axn.v1</c> only — the token is never echoed back. The old
/// <c>?access_token=</c> query parameter is still accepted for one release
/// (deprecated: URLs end up in access logs).
/// </summary>
public static class WebSocketAuth
{
    /// <summary>The only subprotocol the gateway ever negotiates.</summary>
    public const string Subprotocol = "axn.v1";

    /// <summary>Prefix of the subprotocol entry carrying the bearer token.</summary>
    public const string BearerPrefix = "bearer.";

    /// <summary>Deprecated query parameter (removed after one release).</summary>
    public const string QueryParameter = "access_token";

    private const string DeprecationLoggedKey = "AxnTerm.Gateway.WebSocketAuth.QueryTokenWarned";

    public enum TokenSource
    {
        None,
        Header,
        Subprotocol,
        Query,
    }

    /// <summary>
    /// The bearer token of a request and where it came from: the
    /// Authorization header first, then the <c>bearer.</c> subprotocol,
    /// then the deprecated query parameter.
    /// </summary>
    public static (string? Token, TokenSource Source) Resolve(HttpRequest request)
    {
        var header = request.Headers.Authorization.FirstOrDefault();
        if (header?.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) == true)
        {
            var bearer = header["Bearer ".Length..].Trim();
            if (bearer.Length > 0)
            {
                return (bearer, TokenSource.Header);
            }
        }

        var fromProtocol = TokenFromSubprotocols(RequestedSubprotocols(request.Headers));
        if (!string.IsNullOrEmpty(fromProtocol))
        {
            return (fromProtocol, TokenSource.Subprotocol);
        }

        var fromQuery = request.Query[QueryParameter].FirstOrDefault();
        if (!string.IsNullOrEmpty(fromQuery))
        {
            return (fromQuery, TokenSource.Query);
        }

        return (null, TokenSource.None);
    }

    /// <summary>
    /// <see cref="Resolve"/> plus the deprecation warning for the query path,
    /// logged at most once per request (connection). The log line carries
    /// the path only — never the query string or the token.
    /// </summary>
    public static string? ResolveAndWarn(HttpContext context, ILogger? logger)
    {
        var (token, source) = Resolve(context.Request);
        if (source == TokenSource.Query && logger is not null
            && context.Items.TryAdd(DeprecationLoggedKey, true))
        {
            logger.LogWarning(
                "Deprecated: {Path} sent its bearer token as ?access_token= (it lands in access logs). "
                + "Send it as the Sec-WebSocket-Protocol entry 'bearer.<token>' alongside '{Subprotocol}' instead; "
                + "query support will be removed in the next release.",
                context.Request.Path.Value, Subprotocol);
        }
        return token;
    }

    /// <summary>The comma-separated <c>Sec-WebSocket-Protocol</c> values of a request.</summary>
    public static IReadOnlyList<string> RequestedSubprotocols(IHeaderDictionary headers) =>
        headers.SecWebSocketProtocol
            .SelectMany(v => (v ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .ToArray();

    /// <summary>The token from a <c>bearer.&lt;token&gt;</c> subprotocol entry, if any.</summary>
    public static string? TokenFromSubprotocols(IEnumerable<string> requested)
    {
        foreach (var protocol in requested)
        {
            if (protocol.StartsWith(BearerPrefix, StringComparison.Ordinal) && protocol.Length > BearerPrefix.Length)
            {
                return protocol[BearerPrefix.Length..];
            }
        }
        return null;
    }

    /// <summary>
    /// The subprotocol to accept with: <c>axn.v1</c> when the client offered
    /// it, otherwise none. Never a <c>bearer.</c> entry.
    /// </summary>
    public static string? SelectSubprotocol(IEnumerable<string> requested) =>
        requested.Any(p => string.Equals(p, Subprotocol, StringComparison.Ordinal)) ? Subprotocol : null;

    /// <summary>
    /// Middleware (after <c>UseWebSockets</c>): every WebSocket accept on
    /// this request — the session-host proxies and the SignalR /remote hub,
    /// which picks no subprotocol on its own — answers with
    /// <see cref="Subprotocol"/> when the client offered it. A browser that
    /// offered subprotocols rejects a handshake that selects none.
    /// </summary>
    public static Task NegotiateSubprotocol(HttpContext context, Func<Task> next)
    {
        var feature = context.Features.Get<IHttpWebSocketFeature>();
        if (feature is { IsWebSocketRequest: true })
        {
            var selected = SelectSubprotocol(RequestedSubprotocols(context.Request.Headers));
            context.Features.Set<IHttpWebSocketFeature>(new SubprotocolFeature(feature, selected));
        }
        return next();
    }

    private sealed class SubprotocolFeature(IHttpWebSocketFeature inner, string? selected) : IHttpWebSocketFeature
    {
        public bool IsWebSocketRequest => inner.IsWebSocketRequest;

        public Task<WebSocket> AcceptAsync(WebSocketAcceptContext context)
        {
            // The accept context can be a pooled/shared instance that
            // outlives the request (SignalR's no-subprotocol path reuses a
            // static default) — a stale selection must be overwritten, not
            // trusted. The gateway negotiates exactly one subprotocol:
            // axn.v1 when offered, none otherwise; a bearer entry is never
            // echoed.
            context.SubProtocol = selected;
            return inner.AcceptAsync(context);
        }
    }
}
