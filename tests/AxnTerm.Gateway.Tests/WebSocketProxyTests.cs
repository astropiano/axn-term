using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Primitives;

namespace AxnTerm.Gateway.Tests;

public class WebSocketProxyTests
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(10);

    [Fact]
    public void ResolveCloseStatusKeepsTheReceivedClose()
    {
        Assert.Equal(
            ((WebSocketCloseStatus)4001, "pty-exited"),
            WebSocketProxy.ResolveCloseStatus((WebSocketCloseStatus)4001, "pty-exited"));
        Assert.Equal(
            (WebSocketCloseStatus.NormalClosure, "bye"),
            WebSocketProxy.ResolveCloseStatus(WebSocketCloseStatus.NormalClosure, "bye"));
        Assert.Equal(
            (WebSocketCloseStatus.Empty, (string?)null),
            WebSocketProxy.ResolveCloseStatus(WebSocketCloseStatus.Empty, ""));
    }

    [Fact]
    public void ResolveCloseStatusReportsADroppedPeer()
    {
        var (status, _) = WebSocketProxy.ResolveCloseStatus(null, null);

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, status);
    }

    [Fact]
    public void QueryWithoutTokenKeepsTheJwtAtTheGateway()
    {
        var query = new QueryCollection(new Dictionary<string, StringValues>
        {
            ["access_token"] = "eyJ.secret.jwt",
            ["Access_Token"] = "again",
            ["v"] = "1",
            ["tag"] = new(["a b", "c"]),
        });

        var forwarded = WebSocketProxy.QueryWithoutToken(query);

        Assert.DoesNotContain("access_token", forwarded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("secret", forwarded);
        Assert.Contains("v=1", forwarded);
        Assert.Contains("tag=a%20b", forwarded);
        Assert.Contains("tag=c", forwarded);
        Assert.Equal("", WebSocketProxy.QueryWithoutToken(new QueryCollection(
            new Dictionary<string, StringValues> { ["access_token"] = "t" })));
    }

    [Fact]
    public async Task RelaysFramesBothWays()
    {
        await using var proxy = await Proxy.StartAsync();

        await SendTextAsync(proxy.Browser, "keys");
        Assert.Equal("keys", await ReceiveTextAsync(proxy.Host));

        await SendTextAsync(proxy.Host, "output");
        Assert.Equal("output", await ReceiveTextAsync(proxy.Browser));
    }

    [Fact]
    public async Task HostCloseStatusReachesTheBrowser()
    {
        await using var proxy = await Proxy.StartAsync();

        await proxy.Host.CloseOutputAsync((WebSocketCloseStatus)4001, "pty-exited", CancellationToken.None);

        var close = await proxy.Browser.ReceiveAsync(new byte[16], CancellationToken.None).WaitAsync(Timeout);
        Assert.Equal(WebSocketMessageType.Close, close.MessageType);
        Assert.Equal((WebSocketCloseStatus)4001, close.CloseStatus);
        Assert.Equal("pty-exited", close.CloseStatusDescription);

        // The browser's answer completes the handshake on the host side too.
        await proxy.Browser.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
        var echo = await proxy.Host.ReceiveAsync(new byte[16], CancellationToken.None).WaitAsync(Timeout);
        Assert.Equal(WebSocketMessageType.Close, echo.MessageType);
        // …and the bridge reports who closed, for the audit trail.
        Assert.Equal(
            new ProxyClose("host", (WebSocketCloseStatus)4001, "pty-exited"),
            await proxy.Bridge.WaitAsync(Timeout));
    }

    [Fact]
    public async Task BrowserCloseStatusReachesTheHost()
    {
        await using var proxy = await Proxy.StartAsync();

        await proxy.Browser.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "tab closed", CancellationToken.None);

        var close = await proxy.Host.ReceiveAsync(new byte[16], CancellationToken.None).WaitAsync(Timeout);
        Assert.Equal(WebSocketCloseStatus.NormalClosure, close.CloseStatus);
        Assert.Equal("tab closed", close.CloseStatusDescription);

        await proxy.Host.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
        Assert.Equal(
            new ProxyClose("client", WebSocketCloseStatus.NormalClosure, "tab closed"),
            await proxy.Bridge.WaitAsync(Timeout));
    }

    [Fact]
    public async Task DroppedHostIsNotReportedAsAPtyExit()
    {
        await using var proxy = await Proxy.StartAsync();

        proxy.Host.Abort();
        proxy.HostTcp.Dispose();

        var close = await proxy.Browser.ReceiveAsync(new byte[16], CancellationToken.None).WaitAsync(Timeout);
        Assert.Equal(WebSocketMessageType.Close, close.MessageType);
        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, close.CloseStatus);

        // No close frame from the host: the audit record has no close code.
        await proxy.Browser.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
        Assert.Equal(new ProxyClose("host", null, null), await proxy.Bridge.WaitAsync(Timeout));
    }

    [Fact]
    public async Task ALargeHostFrameReachesTheBrowserAsOneFrame()
    {
        // The session host batches PTY output into frames of up to 256 KB;
        // the relay must not cut them back into buffer-sized pieces.
        await using var proxy = await Proxy.StartAsync(rawBrowser: true);
        var payload = new byte[WebSocketProxy.HostBufferSize];
        Random.Shared.NextBytes(payload);

        await proxy.Host.SendAsync(payload, WebSocketMessageType.Binary, true, CancellationToken.None).WaitAsync(Timeout);

        // Server frames are unmasked: FIN + opcode, then the length.
        var header = new byte[10];
        await proxy.BrowserStream.ReadExactlyAsync(header).AsTask().WaitAsync(Timeout);
        Assert.Equal(0x82, header[0]); // final fragment, binary
        Assert.Equal(127, header[1]); // 64-bit length follows
        Assert.Equal(payload.Length, (long)System.Buffers.Binary.BinaryPrimitives.ReadUInt64BigEndian(header.AsSpan(2)));
        var body = new byte[payload.Length];
        await proxy.BrowserStream.ReadExactlyAsync(body).AsTask().WaitAsync(Timeout);
        Assert.Equal(payload, body);
    }

    [Fact]
    public async Task AMessageLargerThanTheRelayBufferStillArrivesWhole()
    {
        await using var proxy = await Proxy.StartAsync();
        var payload = new byte[WebSocketProxy.HostBufferSize * 2 + 123];
        Random.Shared.NextBytes(payload);

        var send = proxy.Host.SendAsync(payload, WebSocketMessageType.Binary, true, CancellationToken.None);

        var received = new MemoryStream();
        var buffer = new byte[64 * 1024];
        WebSocketReceiveResult result;
        do
        {
            result = await proxy.Browser.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Timeout);
            Assert.Equal(WebSocketMessageType.Binary, result.MessageType);
            received.Write(buffer, 0, result.Count);
        }
        while (!result.EndOfMessage);
        await send.WaitAsync(Timeout);

        Assert.Equal(payload, received.ToArray());
    }

    private static Task SendTextAsync(WebSocket socket, string text) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, CancellationToken.None);

    private static async Task<string> ReceiveTextAsync(WebSocket socket)
    {
        var buffer = new byte[1024];
        var result = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Timeout);
        Assert.Equal(WebSocketMessageType.Text, result.MessageType);
        return Encoding.UTF8.GetString(buffer, 0, result.Count);
    }

    /// <summary>browser ⇄ [gateway server | BridgeAsync | gateway client] ⇄ session host, over loopback TCP.</summary>
    private sealed class Proxy : IAsyncDisposable
    {
        private readonly List<IDisposable> _resources = new();

        public WebSocket Browser { get; private set; } = null!;
        /// <summary>The browser's end as raw bytes (<c>rawBrowser</c>) — shows frame boundaries.</summary>
        public Stream BrowserStream { get; private set; } = null!;
        public WebSocket Host { get; private set; } = null!;
        public TcpClient HostTcp { get; private set; } = null!;
        public Task<ProxyClose> Bridge { get; private set; } = null!;

        public static async Task<Proxy> StartAsync(bool rawBrowser = false)
        {
            var proxy = new Proxy();
            var (gatewayServer, browser, _) = await proxy.PairAsync(rawBrowser);
            var (host, gatewayClient, hostTcp) = await proxy.PairAsync();
            proxy.Browser = browser;
            proxy.Host = host;
            proxy.HostTcp = hostTcp;
            proxy.Bridge = WebSocketProxy.BridgeAsync(gatewayServer, gatewayClient, CancellationToken.None);
            return proxy;
        }

        public async ValueTask DisposeAsync()
        {
            foreach (var resource in _resources)
            {
                resource.Dispose();
            }

            try
            {
                await Bridge.WaitAsync(Timeout);
            }
            catch
            {
                // assertions already ran
            }
        }

        /// <returns>(server side, client side, server TCP connection)</returns>
        private async Task<(WebSocket, WebSocket, TcpClient)> PairAsync(bool rawClient = false)
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var client = new TcpClient();
            var connect = client.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)listener.LocalEndpoint).Port);
            var server = await listener.AcceptTcpClientAsync();
            await connect;
            listener.Stop();

            var serverSocket = WebSocket.CreateFromStream(server.GetStream(), new WebSocketCreationOptions { IsServer = true });
            if (rawClient)
            {
                BrowserStream = client.GetStream();
            }
            var clientSocket = WebSocket.CreateFromStream(client.GetStream(), new WebSocketCreationOptions { IsServer = false });
            _resources.AddRange(new IDisposable[] { serverSocket, clientSocket, server, client });
            return (serverSocket, clientSocket, server);
        }
    }
}
