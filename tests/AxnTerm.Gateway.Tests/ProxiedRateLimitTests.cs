using System.Net;
using System.Threading.RateLimiting;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace AxnTerm.Gateway.Tests;

/// <summary>
/// The /remote rate limit behind the edge proxy, configured the way
/// deploy/compose.prod.yaml does: ForwardedHeaders__KnownProxies = Caddy's
/// fixed address on the edge network.
/// </summary>
public class ProxiedRateLimitTests
{
    private const string Caddy = "172.31.250.11";

    [Fact]
    public void WithoutATrustedProxyEveryClientSharesTheProxysBucket()
    {
        // What production did: no KnownProxies, so every request counts
        // against Caddy's address.
        using var limiter = RemoteRateLimit.Create(2, TimeSpan.FromHours(1));
        var config = Config(null);

        Assert.True(Acquire(limiter, config, Caddy, "203.0.113.1"));
        Assert.True(Acquire(limiter, config, Caddy, "203.0.113.2"));
        Assert.False(Acquire(limiter, config, Caddy, "203.0.113.3"));
    }

    [Fact]
    public void WithCaddyTrustedEachClientHasItsOwnBucket()
    {
        using var limiter = RemoteRateLimit.Create(2, TimeSpan.FromHours(1));
        var config = Config(Caddy);

        Assert.True(Acquire(limiter, config, Caddy, "203.0.113.1"));
        Assert.True(Acquire(limiter, config, Caddy, "203.0.113.1"));
        Assert.False(Acquire(limiter, config, Caddy, "203.0.113.1"));
        // Another client is not affected by the first one's burst.
        Assert.True(Acquire(limiter, config, Caddy, "203.0.113.2"));
        Assert.True(Acquire(limiter, config, Caddy, "2001:db8::7"));
    }

    [Theory]
    // A session host on the sessions network or on a per-user network, a
    // neighbour on the edge network: none of them is the proxy.
    [InlineData("172.20.0.5")]
    [InlineData("10.89.3.2")]
    [InlineData("172.31.250.12")]
    public void ForwardedHeadersFromAnyoneButCaddyAreNotBelieved(string peer)
    {
        using var limiter = RemoteRateLimit.Create(2, TimeSpan.FromHours(1));
        var config = Config(Caddy);

        // The peer rotates X-Forwarded-For to dodge the limit — it stays
        // one bucket, keyed by its real address.
        Assert.True(Acquire(limiter, config, peer, "203.0.113.1"));
        Assert.True(Acquire(limiter, config, peer, "203.0.113.2"));
        Assert.False(Acquire(limiter, config, peer, "203.0.113.3"));
        Assert.Equal(peer, AddressSeen(config, peer, "203.0.113.4"));
    }

    [Fact]
    public void OnlyTheAddressCaddyAppendedCounts()
    {
        // A client-supplied X-Forwarded-For arrives in front of the entry
        // Caddy adds; the gateway takes the last one.
        Assert.Equal("203.0.113.9", AddressSeen(Config(Caddy), Caddy, "198.51.100.1, 203.0.113.9"));
    }

    private static IConfiguration Config(string? knownProxies) =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["ForwardedHeaders:KnownProxies"] = knownProxies })
            .Build();

    private static bool Acquire(PartitionedRateLimiter<HttpContext> limiter, IConfiguration config, string peer, string forwardedFor)
    {
        using var lease = limiter.AttemptAcquire(Through(config, peer, forwardedFor));
        return lease.IsAcquired;
    }

    private static string AddressSeen(IConfiguration config, string peer, string forwardedFor) =>
        Through(config, peer, forwardedFor).Connection.RemoteIpAddress!.ToString();

    /// <summary>A /remote request from <paramref name="peer"/> after the forwarded-headers middleware.</summary>
    private static HttpContext Through(IConfiguration config, string peer, string forwardedFor)
    {
        var context = new DefaultHttpContext();
        context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
        context.Request.Path = "/remote";
        context.Request.Headers["X-Forwarded-For"] = forwardedFor;

        var options = new ForwardedHeadersOptions();
        GatewayHardening.ConfigureForwardedHeaders(options, config);
        var middleware = new ForwardedHeadersMiddleware(
            _ => Task.CompletedTask, NullLoggerFactory.Instance, Options.Create(options));
        middleware.Invoke(context).GetAwaiter().GetResult();
        return context;
    }
}
