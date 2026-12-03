using System.Net;
using Microsoft.AspNetCore.HttpOverrides;

namespace AxnTerm.Gateway;

/// <summary>
/// Security-relevant settings that are not about who the caller is:
/// which proxies may rewrite the request origin, and how strictly the
/// JWT/JWKS plumbing is configured.
/// </summary>
public static class GatewayHardening
{
    /// <summary>Allowed signing algorithms when Authentication:ValidAlgorithms is unset.</summary>
    public static readonly IReadOnlyList<string> DefaultAlgorithms = ["RS256"];

    /// <summary>Clock skew when Authentication:ClockSkewSeconds is unset.</summary>
    public static readonly TimeSpan DefaultClockSkew = TimeSpan.FromSeconds(30);

    /// <summary>
    /// X-Forwarded-For/Proto/Host/Prefix are applied only for requests whose
    /// remote address is in ForwardedHeaders:KnownProxies (IPs) or
    /// ForwardedHeaders:KnownNetworks (CIDRs), comma separated. Nothing is
    /// trusted by default — not even loopback — so a direct client cannot
    /// spoof the origin the discovery document advertises.
    /// </summary>
    public static void ConfigureForwardedHeaders(ForwardedHeadersOptions options, IConfiguration config)
    {
        options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto
            | ForwardedHeaders.XForwardedHost | ForwardedHeaders.XForwardedPrefix;
        options.KnownProxies.Clear();
        options.KnownIPNetworks.Clear();
        foreach (var ip in SplitList(config["ForwardedHeaders:KnownProxies"]))
        {
            options.KnownProxies.Add(IPAddress.Parse(ip));
        }
        foreach (var cidr in SplitList(config["ForwardedHeaders:KnownNetworks"]))
        {
            options.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(cidr));
        }
        // Empty lists would make the middleware trust EVERY peer — with no
        // trusted proxy configured, process no forwarded headers at all.
        if (options.KnownProxies.Count == 0 && options.KnownIPNetworks.Count == 0)
        {
            options.ForwardedHeaders = ForwardedHeaders.None;
        }
    }

    /// <summary>Authentication:RequireHttpsMetadata — true unless explicitly "false".</summary>
    public static bool RequireHttpsMetadata(IConfiguration config) =>
        !string.Equals(config["Authentication:RequireHttpsMetadata"]?.Trim(), "false", StringComparison.OrdinalIgnoreCase);

    /// <summary>Authentication:ValidAlgorithms (comma separated), RS256 by default.</summary>
    public static IReadOnlyList<string> ValidAlgorithms(IConfiguration config)
    {
        var configured = SplitList(config["Authentication:ValidAlgorithms"]).ToList();
        return configured.Count > 0 ? configured : DefaultAlgorithms;
    }

    /// <summary>Authentication:ClockSkewSeconds, 30 s by default (0–300).</summary>
    public static TimeSpan ClockSkew(IConfiguration config)
    {
        var raw = config["Authentication:ClockSkewSeconds"];
        if (string.IsNullOrWhiteSpace(raw))
        {
            return DefaultClockSkew;
        }
        if (!int.TryParse(raw.Trim(), out var seconds) || seconds < 0 || seconds > 300)
        {
            throw new InvalidOperationException("Authentication:ClockSkewSeconds must be an integer between 0 and 300");
        }
        return TimeSpan.FromSeconds(seconds);
    }

    /// <summary>
    /// Gateway:PublicBaseUrl — the absolute http(s) URL clients reach this
    /// gateway at; when set it is advertised verbatim, ignoring the request.
    /// </summary>
    public static string? PublicBaseUrl(IConfiguration config)
    {
        var raw = config["Gateway:PublicBaseUrl"]?.Trim();
        if (string.IsNullOrEmpty(raw))
        {
            return null;
        }
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri) || (uri.Scheme != "http" && uri.Scheme != "https"))
        {
            throw new InvalidOperationException("Gateway:PublicBaseUrl must be an absolute http(s) URL");
        }
        return raw.TrimEnd('/');
    }

    private static IEnumerable<string> SplitList(string? value) =>
        (value ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}
