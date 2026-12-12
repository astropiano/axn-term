using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Text;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.IdentityModel.Tokens;

namespace AxnTerm.Gateway.Tests;

/// <summary>Issue #102: bounded diagnostics, per-IP limit, origin checks.</summary>
public class RemoteLimitsTests
{
    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    [Fact]
    public void DiagnosticsCapEvictsLeastRecentlyWrittenAccount()
    {
        var diagnostics = new RemoteDiagnostics(maxAccounts: 3);
        diagnostics.Record("a", "Authority", null, false, "x");
        diagnostics.Record("b", "Authority", null, false, "x");
        diagnostics.Record("c", "Authority", null, false, "x");
        diagnostics.Record("a", "Authority", null, true, null); // a is fresh again
        diagnostics.Record("d", "Authority", null, false, "x"); // evicts b

        Assert.Equal(3, diagnostics.AccountCount);
        Assert.Empty(diagnostics.For("b"));
        Assert.Equal(2, diagnostics.For("a").Count);
        Assert.Single(diagnostics.For("d"));

        for (var i = 0; i < 10_000; i++)
        {
            diagnostics.Record($"flood-{i}", "Authority", null, false, "x");
        }
        Assert.Equal(3, diagnostics.AccountCount);
    }

    [Fact]
    public void DiagnosticsExpireAfterTtl()
    {
        var clock = new ManualClock(DateTimeOffset.UnixEpoch);
        var diagnostics = new RemoteDiagnostics(clock, ttl: TimeSpan.FromHours(1));
        diagnostics.Record("a", "Authority", null, false, "old");
        clock.Now += TimeSpan.FromMinutes(40);
        diagnostics.Record("a", "Authority", null, true, null);
        diagnostics.Record("b", "Authority", null, false, "x");
        clock.Now += TimeSpan.FromMinutes(30);

        var a = diagnostics.For("a");
        Assert.Single(a);
        Assert.True(a[0].Accepted);

        clock.Now += TimeSpan.FromHours(1);
        Assert.Empty(diagnostics.For("a"));
        Assert.Equal(0, diagnostics.AccountCount);
    }

    [Fact]
    public void OnlySignedSubjectsAreAttributed()
    {
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes("limits-test-signing-key-0123456789abcd"));
        var forged = new SymmetricSecurityKey(Encoding.UTF8.GetBytes("attacker-signing-key-0123456789abcdefgh"));
        var handler = new JwtSecurityTokenHandler { MapInboundClaims = false };
        string Token(SecurityKey k, string iss) => handler.WriteToken(new JwtSecurityToken(
            issuer: iss,
            claims: [new Claim("sub", "victim")],
            notBefore: DateTime.UtcNow.AddHours(-2),
            expires: DateTime.UtcNow.AddHours(-1),
            signingCredentials: new SigningCredentials(k, SecurityAlgorithms.HmacSha256)));
        var parms = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuers = ["https://kc/realms/a"],
            ValidateAudience = false,
            ValidateLifetime = true,
            IssuerSigningKey = key,
        };

        // Expired, wrong issuer, but really ours: explained to its owner.
        Assert.Equal("victim", GatewayAuth.SignedSubject(handler, Token(key, "https://old/realms/a"), parms));
        // Forged: never attributed to the subject it names.
        Assert.Null(GatewayAuth.SignedSubject(handler, Token(forged, "https://kc/realms/a"), parms));
        Assert.Null(GatewayAuth.SignedSubject(handler, "garbage", parms));
        Assert.Null(GatewayAuth.SignedSubject(handler, null, parms));
    }

    private static HttpContext Request(string path, string ip)
    {
        var context = new DefaultHttpContext();
        context.Request.Path = path;
        context.Connection.RemoteIpAddress = IPAddress.Parse(ip);
        return context;
    }

    [Fact]
    public void RateLimitIsPerIpAndOnlyOnRemote()
    {
        using var limiter = RemoteRateLimit.Create(3, TimeSpan.FromHours(1));
        for (var i = 0; i < 3; i++)
        {
            using var ok = limiter.AttemptAcquire(Request("/remote", "10.0.0.1"));
            Assert.True(ok.IsAcquired);
        }
        using (var denied = limiter.AttemptAcquire(Request("/remote/status", "10.0.0.1")))
        {
            Assert.False(denied.IsAcquired);
        }
        using (var other = limiter.AttemptAcquire(Request("/remote", "10.0.0.2")))
        {
            Assert.True(other.IsAcquired);
        }
        for (var i = 0; i < 10; i++)
        {
            using var ws = limiter.AttemptAcquire(Request("/ws", "10.0.0.1"));
            Assert.True(ws.IsAcquired);
        }
        for (var i = 0; i < 3; i++)
        {
            using var pair = limiter.AttemptAcquire(Request("/pair", "10.0.0.3"));
            Assert.True(pair.IsAcquired);
        }
        using (var denied = limiter.AttemptAcquire(Request("/token", "10.0.0.3")))
        {
            Assert.False(denied.IsAcquired);
        }

        using var off = RemoteRateLimit.Create(0, TimeSpan.FromHours(1));
        for (var i = 0; i < 10; i++)
        {
            using var lease = off.AttemptAcquire(Request("/remote", "10.0.0.1"));
            Assert.True(lease.IsAcquired);
        }
    }

    [Theory]
    [InlineData("tauri://localhost", true)]
    [InlineData("http://tauri.localhost", true)]
    [InlineData("https://tauri.localhost", true)]
    [InlineData("https://localhost", true)]
    [InlineData("capacitor://localhost", true)]
    [InlineData("http://localhost:4200", true)]
    [InlineData("http://axn-term.localhost:8092", true)]
    [InlineData("https://evil.example", false)]
    [InlineData("http://localhost.evil.example", false)]
    [InlineData("http://evillocalhost", false)]
    [InlineData("null", false)]
    public void DefaultOriginsCoverDesktopMobileAndLocalDev(string origin, bool allowed) =>
        Assert.Equal(allowed, OriginPolicy.FromConfig(null).IsAllowed(origin));

    [Fact]
    public void ConfiguredOrigins()
    {
        var policy = OriginPolicy.FromConfig("https://term.example.com, https://*.lan.example:8443");
        Assert.True(policy.IsAllowed("https://term.example.com"));
        Assert.False(policy.IsAllowed("https://term.example.com:444"));
        Assert.False(policy.IsAllowed("http://term.example.com"));
        Assert.True(policy.IsAllowed("https://box.lan.example:8443"));
        Assert.False(policy.IsAllowed("https://lan.example:8443"));
        Assert.False(policy.IsAllowed("tauri://localhost")); // explicit list replaces defaults
        Assert.True(OriginPolicy.FromConfig("*").IsAllowed("https://anything"));
        Assert.Throws<InvalidOperationException>(() => OriginPolicy.FromConfig("term.example.com"));
    }

    private static HttpRequest Upgrade(string path, string? origin, string host = "gw.example:8092")
    {
        var context = new DefaultHttpContext();
        context.Request.Path = path;
        context.Request.Host = new HostString(host);
        context.Request.Headers.Upgrade = "websocket";
        if (origin is not null)
        {
            context.Request.Headers.Origin = origin;
        }
        return context.Request;
    }

    [Fact]
    public void WebSocketUpgradeOriginCheck()
    {
        var policy = OriginPolicy.FromConfig(null);
        Assert.True(policy.IsAllowedRequest(Upgrade("/remote", null)));                // native client
        Assert.True(policy.IsAllowedRequest(Upgrade("/ws", "https://gw.example:8092"))); // same origin
        Assert.True(policy.IsAllowedRequest(Upgrade("/remote", "tauri://localhost")));
        Assert.False(policy.IsAllowedRequest(Upgrade("/remote", "https://evil.example")));

        Assert.True(OriginPolicy.IsWebSocketUpgrade(Upgrade("/remote", null)));
        foreach (var p in new[] { "/remote", "/ws", "/cloud", "/ramphastos", "/tasks", "/remote/x" })
        {
            Assert.True(OriginPolicy.IsWebSocketPath(p));
        }
        Assert.False(OriginPolicy.IsWebSocketPath("/healthz"));
        Assert.False(OriginPolicy.IsWebSocketPath("/remotex"));
    }
}
