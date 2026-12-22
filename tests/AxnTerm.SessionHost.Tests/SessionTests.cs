using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using AxnTerm.SessionHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace AxnTerm.SessionHost.Tests;

/// <summary>Real PTY sessions over a loopback WebSocket.</summary>
public sealed class SessionTests : IDisposable
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(20);

    private readonly string _dir = Directory.CreateTempSubdirectory("axn-session-test").FullName;
    private readonly List<IDisposable> _resources = new();

    public void Dispose()
    {
        foreach (var resource in _resources)
        {
            resource.Dispose();
        }

        Directory.Delete(_dir, recursive: true);
    }

    [Fact]
    public async Task ShellExitClosesTheSocketWithPtyExited()
    {
        var (session, client) = await StartAsync("echo hello");

        var close = await ReceiveUntilCloseAsync(client);

        Assert.Equal(SessionHostService.PtyExitedStatus, close.Status);
        Assert.Equal(4001, (int)close.Status!);
        Assert.Equal("pty-exited", close.Description);
        Assert.Contains("hello", close.Output);
        await client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
        await session.WaitAsync(Timeout);
    }

    [Fact]
    public async Task GatewaySecretNeverReachesShellsOrExecChildren()
    {
        const string secret = "gateway-secret-value";
        Environment.SetEnvironmentVariable(SessionHostAuth.SecretEnvName, secret);
        try
        {
            var (_, shellClient) = await StartAsync("env");
            var shell = await ReceiveUntilCloseAsync(shellClient);
            Assert.Contains("AXN_SESSION_ID=", shell.Output);
            Assert.DoesNotContain(secret, shell.Output);

            var (_, client) = await StartAsync("sleep 60");
            await ReceiveJsonAsync(client, "session");
            await SendTextAsync(client, JsonSerializer.Serialize(new { type = "exec", requestId = "env", argv = new[] { "env" } }));
            var exec = await ReceiveJsonAsync(client, "exec-result");
            Assert.Contains("LOGNAME=", exec.GetProperty("stdout").GetString());
            Assert.DoesNotContain(secret, exec.GetProperty("stdout").GetString());
        }
        finally
        {
            Environment.SetEnvironmentVariable(SessionHostAuth.SecretEnvName, null);
        }
    }

    [Fact]
    public async Task ClientCloseIsAnsweredWithANormalClose()
    {
        var (session, client) = await StartAsync("sleep 60");
        await ReceiveJsonAsync(client, "session");

        await client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);
        var close = await ReceiveUntilCloseAsync(client);

        Assert.Equal(WebSocketCloseStatus.NormalClosure, close.Status);
        await session.WaitAsync(Timeout);
    }

    [Fact]
    public async Task KeystrokesFlowWhileAnExecIsRunning()
    {
        // `cat` echoes input; the exec blocks for seconds.
        var (_, client) = await StartAsync("cat");
        await ReceiveJsonAsync(client, "session");

        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "exec", requestId = "slow", command = "sleep 3; echo slow" }));
        await client.SendAsync(Encoding.UTF8.GetBytes("ping\n"), WebSocketMessageType.Binary, true, CancellationToken.None);

        var output = new StringBuilder();
        while (true)
        {
            var text = await ReceiveTextAsync(client);
            if (text.Contains("\"exec-result\""))
            {
                Assert.Contains("ping", output.ToString());
                Assert.Contains("slow", text);
                break;
            }

            output.Append(text);
        }
    }

    [Fact]
    public async Task FsReadRefusesNonRegularFilesAndHugeFiles()
    {
        var (_, client) = await StartAsync("sleep 60");
        await ReceiveJsonAsync(client, "session");
        var big = Path.Combine(_dir, "big.bin");
        await using (var file = File.Create(big))
        {
            file.SetLength(PtyHost.MaxReadBytes + 1);
        }
        var small = Path.Combine(_dir, "small.txt");
        await File.WriteAllTextAsync(small, "contents");

        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "fs-read", requestId = "zero", path = "/dev/zero" }));
        var zero = await ReceiveJsonAsync(client, "fs-read-result");
        Assert.False(zero.GetProperty("ok").GetBoolean());
        Assert.Contains("not a regular file", zero.GetProperty("error").GetString());

        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "fs-read", requestId = "big", path = big }));
        var tooBig = await ReceiveJsonAsync(client, "fs-read-result");
        Assert.False(tooBig.GetProperty("ok").GetBoolean());
        Assert.Contains("too large", tooBig.GetProperty("error").GetString());

        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "fs-read", requestId = "small", path = small }));
        var ok = await ReceiveJsonAsync(client, "fs-read-result");
        Assert.True(ok.GetProperty("ok").GetBoolean());
        Assert.Equal("contents", ok.GetProperty("contents").GetString());
    }

    [Fact]
    public async Task MalformedControlFramesNeverEndTheSession()
    {
        var (session, client) = await StartAsync("sleep 60");
        await ReceiveJsonAsync(client, "session");

        await SendTextAsync(client, """{"type":5}""");
        await SendTextAsync(client, """{"type":"resize","cols":-1,"rows":-1}""");
        await SendTextAsync(client, """{"type":"resize","cols":"80","rows":24}""");
        await SendTextAsync(client, """{"type":"subscribe","sessionId":7}""");
        await SendTextAsync(client, """{"type":"control-reply","requestId":"nope","ok":"yes","message":3}""");
        await SendTextAsync(client, """{"type":"fs-read","requestId":"enc","path":"missing.txt","encoding":1}""");
        var read = await ReceiveJsonAsync(client, "fs-read-result");
        Assert.Equal("enc", read.GetProperty("requestId").GetString());
        Assert.False(read.GetProperty("ok").GetBoolean());

        await SendTextAsync(client, """{"type":"exec","requestId":"argv","argv":["echo",1]}""");
        var badArgv = await ReceiveJsonAsync(client, "exec-result");
        Assert.Equal("argv", badArgv.GetProperty("requestId").GetString());
        Assert.False(badArgv.GetProperty("ok").GetBoolean());

        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "exec", requestId = "alive", argv = new[] { "echo", "still-here" } }));
        var alive = await ReceiveJsonAsync(client, "exec-result");
        Assert.Contains("still-here", alive.GetProperty("stdout").GetString());
        Assert.False(session.IsCompleted);
    }

    [Fact]
    public async Task TheHelloAnnouncesFlowControl()
    {
        var (_, client) = await StartAsync("sleep 60");

        var hello = await ReceiveJsonAsync(client, "session");

        Assert.Contains(
            SessionHostService.FlowControlFeature,
            hello.GetProperty("features").EnumerateArray().Select(f => f.GetString()));
        Assert.Equal("flow-control", SessionHostService.FlowControlFeature);
    }

    [Fact]
    public async Task InputAndRequestsFlowWhileOutputIsPaused()
    {
        // The shell reads one line, stores it and prints it back.
        var (_, client) = await StartAsync("read line; printf %s \"$line\" > typed; echo \"shell saw $line\"; sleep 60");
        await ReceiveJsonAsync(client, "session");

        await SendTextAsync(client, """{"type":"pause"}""");
        await client.SendAsync(Encoding.UTF8.GetBytes("ctrl-c-stand-in\n"), WebSocketMessageType.Binary, true, CancellationToken.None);

        // The keystrokes reach the shell although nothing comes back yet —
        // and `pause` itself was not typed into it.
        var typed = Path.Combine(_dir, "typed");
        var deadline = DateTime.UtcNow + Timeout;
        while (!File.Exists(typed) || new FileInfo(typed).Length == 0)
        {
            Assert.True(DateTime.UtcNow < deadline, "the paused session never took the input");
            await Task.Delay(20);
        }
        Assert.Equal("ctrl-c-stand-in", await File.ReadAllTextAsync(typed));

        // Control requests are answered, and no output frame slips through.
        await Task.Delay(200);
        await SendTextAsync(client, JsonSerializer.Serialize(new { type = "exec", requestId = "paused", argv = new[] { "echo", "still-answering" } }));
        var (type, reply) = await ReceiveFrameAsync(client);
        Assert.Equal(WebSocketMessageType.Text, type);
        Assert.Contains("still-answering", reply);

        await SendTextAsync(client, """{"type":"resume"}""");
        var output = new StringBuilder();
        while (!output.ToString().Contains("shell saw ctrl-c-stand-in"))
        {
            var (kind, text) = await ReceiveFrameAsync(client);
            Assert.Equal(WebSocketMessageType.Binary, kind);
            output.Append(text);
        }
    }

    private async Task<(Task Session, WebSocket Client)> StartAsync(string cmd)
    {
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                // "root" keeps the PTY in-process even when tests run as root.
                ["PTY_USER"] = "root",
                ["PTY_CWD"] = _dir,
                ["AXN_STATE_DIR"] = Path.Combine(_dir, "state"),
            })
            .Build();
        var control = new ControlBroker();
        var host = new PtyHost(configuration, NullLogger<PtyHost>.Instance, control);
        var service = new SessionHostService(
            host, control, NullLogger<SessionHostService>.Instance, NullLogger<WsControlRouter>.Instance);

        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var tcpClient = new TcpClient();
        var connect = tcpClient.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)listener.LocalEndpoint).Port);
        var tcpServer = await listener.AcceptTcpClientAsync();
        await connect;
        listener.Stop();

        var server = WebSocket.CreateFromStream(tcpServer.GetStream(), new WebSocketCreationOptions { IsServer = true });
        var client = WebSocket.CreateFromStream(tcpClient.GetStream(), new WebSocketCreationOptions { IsServer = false });
        _resources.AddRange(new IDisposable[] { server, client, tcpServer, tcpClient });

        return (service.RunSessionAsync(server, cmd, null, null, CancellationToken.None), client);
    }

    private static Task SendTextAsync(WebSocket socket, string text) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, CancellationToken.None);

    private static async Task<(WebSocketMessageType Type, string Text)> ReceiveFrameAsync(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        var message = new MemoryStream();
        WebSocketReceiveResult result;
        do
        {
            result = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Timeout);
            Assert.NotEqual(WebSocketMessageType.Close, result.MessageType);
            message.Write(buffer, 0, result.Count);
        }
        while (!result.EndOfMessage);

        return (result.MessageType, Encoding.UTF8.GetString(message.ToArray()));
    }

    private static async Task<string> ReceiveTextAsync(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        var message = new MemoryStream();
        WebSocketReceiveResult result;
        do
        {
            result = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Timeout);
            Assert.NotEqual(WebSocketMessageType.Close, result.MessageType);
            message.Write(buffer, 0, result.Count);
        }
        while (!result.EndOfMessage);

        return Encoding.UTF8.GetString(message.ToArray());
    }

    private static async Task<JsonElement> ReceiveJsonAsync(WebSocket socket, string type)
    {
        while (true)
        {
            var text = await ReceiveTextAsync(socket);
            if (text.StartsWith('{'))
            {
                // PTY output also arrives here (binary frames decode the
                // same) — only JSON objects with a "type" are control.
                try
                {
                    var json = JsonDocument.Parse(text).RootElement;
                    if (json.TryGetProperty("type", out var t) && t.GetString() == type)
                    {
                        return json;
                    }
                }
                catch (JsonException)
                {
                    // output that merely starts with '{' — keep waiting
                }
            }
        }
    }

    private static async Task<(WebSocketCloseStatus? Status, string? Description, string Output)> ReceiveUntilCloseAsync(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        var output = new StringBuilder();
        while (true)
        {
            var result = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Timeout);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                return (result.CloseStatus, result.CloseStatusDescription, output.ToString());
            }

            output.Append(Encoding.UTF8.GetString(buffer, 0, result.Count));
        }
    }
}
