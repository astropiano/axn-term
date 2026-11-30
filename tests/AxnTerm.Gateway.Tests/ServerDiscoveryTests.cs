using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;

namespace AxnTerm.Gateway.Tests;

public class ServerDiscoveryTests
{
    private static IConfiguration Config(Dictionary<string, string?> values) =>
        new ConfigurationBuilder().AddInMemoryCollection(values).Build();

    [Fact]
    public void ListsConfiguredEndpointsInOrder()
    {
        var doc = ServerDiscovery.Build(Config(new()
        {
            ["Discovery:Name"] = "home",
            ["Discovery:Endpoints:0:Label"] = "lan",
            ["Discovery:Endpoints:0:Gateway"] = "https://fedora.local:18094/",
            ["Discovery:Endpoints:0:Issuer"] = "https://fedora.local:18093/realms/axn-term",
            ["Discovery:Endpoints:1:Label"] = "tailnet",
            ["Discovery:Endpoints:1:Gateway"] = "wss://fedora.tail1234.ts.net:8443",
            ["Discovery:Endpoints:1:Issuer"] = "https://fedora.tail1234.ts.net/realms/axn-term",
            ["Discovery:Endpoints:1:Web"] = "https://fedora.tail1234.ts.net:10000/",
            // Incomplete entries are skipped, not served half-built.
            ["Discovery:Endpoints:2:Gateway"] = "https://broken",
            // Unset host env → no host: skipped too.
            ["Discovery:Endpoints:3:Gateway"] = "https://:18094",
            ["Discovery:Endpoints:3:Issuer"] = "https://:18093/realms/axn-term",
            ["Discovery:Clients:Desktop"] = "axn-term-desktop",
            ["Discovery:Clients:Mobile"] = "axn-term-mobile",
            ["Authentication:ClientId"] = "axn-term",
            ["Hub:CloudEnabled"] = "false",
        }), "srv-1", "http://ignored");

        Assert.Equal("axn-term", doc.Service);
        Assert.Equal(1, doc.Version);
        Assert.Equal("srv-1", doc.Id);
        Assert.Equal("home", doc.Name);
        Assert.Equal(
            [
                new ServerDiscovery.Endpoint("lan", "https://fedora.local:18094",
                    "https://fedora.local:18093/realms/axn-term", null),
                new ServerDiscovery.Endpoint("tailnet", "https://fedora.tail1234.ts.net:8443",
                    "https://fedora.tail1234.ts.net/realms/axn-term", "https://fedora.tail1234.ts.net:10000"),
            ],
            doc.Endpoints);
        Assert.Equal(new ServerDiscovery.Clients("axn-term", "axn-term-desktop", "axn-term-mobile"), doc.Clients);
        Assert.Equal(new ServerDiscovery.Features(Remote: true, Cloud: false), doc.Features);
    }

    [Fact]
    public void WithoutEndpointsFallsBackToTheRequestOriginAndFirstIssuer()
    {
        var doc = ServerDiscovery.Build(Config(new()
        {
            ["Authentication:Authority"] = "http://keycloak:8082/realms/axn-term",
            ["Authentication:ValidIssuer"] = "https://kc.example.com/realms/axn-term",
            ["Authentication:ValidIssuers"] = "http://localhost:18096/realms/axn-term",
        }), "srv-1", "https://gw.example.com/");

        var endpoint = Assert.Single(doc.Endpoints);
        Assert.Equal(new ServerDiscovery.Endpoint("default", "https://gw.example.com",
            "https://kc.example.com/realms/axn-term", null), endpoint);
        Assert.Null(doc.Clients.Web);
    }

    [Fact]
    public void SpoofedForwardedHeadersFromUntrustedPeersAreIgnored()
    {
        // Default config: nobody is trusted, not even loopback.
        var context = SpoofedRequest("127.0.0.1");
        Assert.Equal("http://gateway:8080", OriginThroughMiddleware(context, Config(new())));

        // A trusted network that does not contain the peer changes nothing.
        context = SpoofedRequest("203.0.113.9");
        Assert.Equal("http://gateway:8080", OriginThroughMiddleware(context, Config(new()
        {
            ["ForwardedHeaders:KnownNetworks"] = "10.0.0.0/8",
        })));
    }

    [Fact]
    public void ForwardedHeadersFromTrustedProxyAreHonoured()
    {
        var byNetwork = SpoofedRequest("10.89.0.5");
        Assert.Equal("https://fedora.local:18094/gw", OriginThroughMiddleware(byNetwork, Config(new()
        {
            ["ForwardedHeaders:KnownNetworks"] = "10.0.0.0/8, 172.16.0.0/12",
        })));

        var byAddress = SpoofedRequest("192.0.2.7");
        Assert.Equal("https://fedora.local:18094/gw", OriginThroughMiddleware(byAddress, Config(new()
        {
            ["ForwardedHeaders:KnownProxies"] = "192.0.2.7",
        })));
    }

    [Fact]
    public void ConfiguredPublicBaseUrlWins()
    {
        var config = Config(new()
        {
            ["Gateway:PublicBaseUrl"] = "https://term.example.com/gw/",
            ["ForwardedHeaders:KnownNetworks"] = "10.0.0.0/8",
        });
        var publicBaseUrl = GatewayHardening.PublicBaseUrl(config);
        Assert.Equal("https://term.example.com/gw", publicBaseUrl);

        var context = SpoofedRequest("10.89.0.5");
        Assert.Equal("https://term.example.com/gw", OriginThroughMiddleware(context, config, publicBaseUrl));

        Assert.Throws<InvalidOperationException>(() => GatewayHardening.PublicBaseUrl(Config(new()
        {
            ["Gateway:PublicBaseUrl"] = "term.example.com",
        })));
    }

    private static DefaultHttpContext SpoofedRequest(string remoteIp)
    {
        var context = new DefaultHttpContext();
        context.Connection.RemoteIpAddress = System.Net.IPAddress.Parse(remoteIp);
        context.Request.Scheme = "http";
        context.Request.Host = new HostString("gateway:8080");
        context.Request.Headers["X-Forwarded-For"] = "198.51.100.1";
        context.Request.Headers["X-Forwarded-Proto"] = "https";
        context.Request.Headers["X-Forwarded-Host"] = "fedora.local:18094";
        context.Request.Headers["X-Forwarded-Prefix"] = "/gw";
        return context;
    }

    private static string OriginThroughMiddleware(HttpContext context, IConfiguration config, string? publicBaseUrl = null)
    {
        var options = new Microsoft.AspNetCore.Builder.ForwardedHeadersOptions();
        GatewayHardening.ConfigureForwardedHeaders(options, config);
        string? origin = null;
        var middleware = new Microsoft.AspNetCore.HttpOverrides.ForwardedHeadersMiddleware(
            ctx =>
            {
                origin = ServerDiscovery.RequestOrigin(ctx.Request, publicBaseUrl);
                return Task.CompletedTask;
            },
            Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance,
            Microsoft.Extensions.Options.Options.Create(options));
        middleware.Invoke(context).GetAwaiter().GetResult();
        return origin!;
    }

    [Fact]
    public void JwtHardeningDefaults()
    {
        var empty = Config(new());
        Assert.True(GatewayHardening.RequireHttpsMetadata(empty));
        Assert.Equal(["RS256"], GatewayHardening.ValidAlgorithms(empty));
        Assert.Equal(TimeSpan.FromSeconds(30), GatewayHardening.ClockSkew(empty));

        var dev = Config(new()
        {
            ["Authentication:RequireHttpsMetadata"] = "false",
            ["Authentication:ValidAlgorithms"] = "RS256, ES256",
            ["Authentication:ClockSkewSeconds"] = "10",
        });
        Assert.False(GatewayHardening.RequireHttpsMetadata(dev));
        Assert.Equal(["RS256", "ES256"], GatewayHardening.ValidAlgorithms(dev));
        Assert.Equal(TimeSpan.FromSeconds(10), GatewayHardening.ClockSkew(dev));
        Assert.Throws<InvalidOperationException>(() => GatewayHardening.ClockSkew(Config(new()
        {
            ["Authentication:ClockSkewSeconds"] = "3600",
        })));
    }

    [Fact]
    public void ServerIdIsMintedOnceAndConfigWins()
    {
        var dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "axn-sid-" + Guid.NewGuid().ToString("N"));
        try
        {
            var empty = Config(new());
            var first = ServerDiscovery.ResolveServerId(empty, dir);
            Assert.Matches("^[0-9a-f]{32}$", first);
            Assert.Equal(first, ServerDiscovery.ResolveServerId(empty, dir));
            Assert.Equal("fixed", ServerDiscovery.ResolveServerId(
                Config(new() { ["Discovery:ServerId"] = "fixed" }), dir));
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }
}
