using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Ramphastos.Protocol;
using Ramphastos.Server;

namespace AxnTerm.SessionHost.Tests;

/// <summary>The hosted session several devices share, over its real endpoint.</summary>
public sealed class CloudHubTests : IAsyncLifetime
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(20);

    private readonly string _dir = Directory.CreateTempSubdirectory("axn-cloud-test").FullName;
    private readonly List<Device> _devices = new();
    private WebApplication _app = null!;
    private PtyHost _host = null!;

    public async Task InitializeAsync()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["PTY_USER"] = "root", ["PTY_CWD"] = _dir, ["AXN_STATE_DIR"] = Path.Combine(_dir, "state"),
        });
        builder.Services.AddSingleton<ControlBroker>();
        builder.Services.AddSingleton<PtyHost>();
        builder.Services.AddCloudHub();
        _app = builder.Build();
        _app.UseWebSockets();
        _app.MapRamphastos("/ramphastos");
        await _app.StartAsync();
        _host = _app.Services.GetRequiredService<PtyHost>();
    }

    public async Task DisposeAsync()
    {
        foreach (var device in _devices) device.Dispose();
        foreach (var pty in _host.Sessions.Values)
        {
            _host.Kill(pty);
            _host.Remove(pty.Id);
        }
        await _app.DisposeAsync();
        Directory.Delete(_dir, recursive: true);
    }

    [Fact]
    public async Task TypingWorksWhileACommandRuns()
    {
        var laptop = await ConnectAsync();
        await laptop.InvokeAsync("createPty", "main", 80, 24, "cat");
        var stream = await laptop.StreamAsync("pty:main");

        // What plugins do all the time: git, docker, gh.
        var exec = laptop.InvokeAsync("exec", "main", null, "while [ ! -e go ]; do sleep 0.1; done; echo done", _dir);
        await laptop.WriteAsync(stream, "hello\n");

        await UntilAsync(() => laptop.Output.Contains("hello"));
        Assert.False(exec.IsCompleted);
        await File.WriteAllTextAsync(Path.Combine(_dir, "go"), "");
        var result = await exec;
        Assert.True((bool)result!["ok"]!);
        Assert.Equal("done\n", (string?)result["stdout"]);
    }

    [Fact]
    public async Task ACommandSeesTheTerminalCreatedJustBeforeIt()
    {
        var laptop = await ConnectAsync();
        var created = laptop.InvokeAsync("createPty", "main", 80, 24, "sleep 60");
        var exec = laptop.InvokeAsync("exec", "main", new JsonArray("echo", "a b"));

        Assert.Equal("a b\n", (string?)(await exec)!["stdout"]);
        Assert.True((bool)(await created)!["ok"]!);
    }

    [Fact]
    public async Task CommandsThatCannotRunAreAnswered()
    {
        var laptop = await ConnectAsync();
        await laptop.InvokeAsync("createPty", "main", 80, 24, "sleep 60");

        Assert.Equal("no live pty 'gone'", (string?)(await laptop.InvokeAsync("exec", "gone", null, "id"))!["error"]);
        Assert.False((bool)(await laptop.InvokeAsync("exec", "main"))!["ok"]!);
        await Assert.ThrowsAsync<InvalidOperationException>(() => laptop.InvokeAsync("exec", "main", 7, "id"));

        var viewer = await ConnectAsync(SessionRole.Viewer);
        var refused = await Assert.ThrowsAsync<InvalidOperationException>(
            () => viewer.InvokeAsync("exec", "main", null, "touch ran", _dir));
        Assert.Equal("Viewers may not invoke.", refused.Message);
        Assert.False(File.Exists(Path.Combine(_dir, "ran")));
    }

    [Fact]
    public async Task ASmallPaneDoesNotShrinkTheMainTerminal()
    {
        var (laptop, desktop) = await TwoDevicesAsync();
        await laptop.InvokeAsync("resizePty", "pane", 120, 12);

        await desktop.InvokeAsync("resizePty", "main", 200, 60);

        Assert.Equal((120, 40), Size("main"));
        Assert.Equal((120, 12), Size("pane"));
    }

    [Theory]
    [InlineData("unclaimViewport", "main", 120, 12)] // hid that terminal, still shows the pane
    [InlineData("pauseViewport", "viewer-id", 200, 60)] // hid them all
    public async Task ATerminalGrowsBackWhenTheSmallerDeviceHidesIt(string command, string arg, int cols, int rows)
    {
        var (laptop, desktop) = await TwoDevicesAsync();
        await laptop.InvokeAsync("resizePty", "pane", 120, 12);
        await desktop.InvokeAsync("resizePty", "main", 200, 60);
        await desktop.InvokeAsync("resizePty", "pane", 200, 60);
        Assert.Equal((120, 40), Size("main"));

        await laptop.InvokeAsync(command, arg);

        Assert.Equal((200, 60), Size("main"));
        Assert.Equal((cols, rows), Size("pane"));

        // Coming back claims nothing by itself; the client sends each size.
        await laptop.InvokeAsync("resumeViewport", "viewer-id", 80, 24);
        Assert.Equal((200, 60), Size("main"));
        await laptop.InvokeAsync("resizePty", "main", 120, 40);
        Assert.Equal((120, 40), Size("main"));
    }

    [Fact]
    public async Task ATerminalGrowsBackWhenTheSmallerDeviceLeaves()
    {
        var (laptop, desktop) = await TwoDevicesAsync();
        await desktop.InvokeAsync("resizePty", "main", 200, 60);

        laptop.Dispose();

        await UntilAsync(() => Size("main") == (200, 60));
    }

    [Fact]
    public async Task ANewTerminalWithAnOldIdStartsWithoutOldSizes()
    {
        var (_, desktop) = await TwoDevicesAsync(); // the laptop's 120x40 goes with the terminal
        await desktop.InvokeAsync("closePty", "main");
        await UntilAsync(() => !_host.Sessions.ContainsKey("main"));
        await desktop.InvokeAsync("createPty", "main", 200, 60, "sleep 60");

        Assert.Equal((200, 60), Size("main"));
    }

    private (int, int) Size(string id) => (_host.Sessions[id].Cols, _host.Sessions[id].Rows);

    /// <summary>A laptop with a main terminal of 120x40 and a pane, and a desktop next to it.</summary>
    private async Task<(Device Laptop, Device Desktop)> TwoDevicesAsync()
    {
        var laptop = await ConnectAsync();
        await laptop.InvokeAsync("createPty", "main", 120, 40, "sleep 60");
        await Task.Delay(600); // one new terminal per 500 ms and connection
        await laptop.InvokeAsync("createPty", "pane", 120, 12, "sleep 60");
        return (laptop, await ConnectAsync());
    }

    private async Task<Device> ConnectAsync(string role = SessionRole.Controller)
    {
        var device = new Device();
        _devices.Add(device);
        await device.ConnectAsync(new Uri(_app.Urls.Single().Replace("http", "ws") + "/ramphastos"), role);
        return device;
    }

    private static async Task UntilAsync(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow + Timeout;
        while (!condition())
        {
            Assert.True(DateTime.UtcNow < deadline, "timed out");
            await Task.Delay(20);
        }
    }

    /// <summary>A client on SignalR's JSON protocol: messages end with U+001E.</summary>
    private sealed class Device : IDisposable
    {
        private readonly ClientWebSocket _socket = new();
        private readonly SemaphoreSlim _sending = new(1, 1);
        private readonly object _lock = new();
        private readonly List<JsonNode> _received = new();
        private readonly StringBuilder _output = new();
        private int _ids;

        public string Output { get { lock (_lock) return _output.ToString(); } }

        public async Task ConnectAsync(Uri url, string role)
        {
            await _socket.ConnectAsync(url, CancellationToken.None);
            await SendTextAsync("""{"protocol":"json","version":1}""");
            _ = ReceiveAsync();
            await SendAsync("Send", MessageSerializer.Serialize(new HelloMessage { Session = "axn-shared", Role = role }));
            await MessageAsync(m => (string?)m["type"] == MessageType.Snapshot);
        }

        public async Task<JsonNode?> InvokeAsync(string command, params JsonNode?[] args)
        {
            var id = $"i{Interlocked.Increment(ref _ids)}";
            await SendAsync("Send", MessageSerializer.Serialize(
                new InvokeMessage { Id = id, Path = $"/vm/{command}", Args = new JsonArray(args) }));
            var result = await MessageAsync(m => (string?)m["ref"] == id);
            return result["error"] is { } error
                ? throw new InvalidOperationException((string?)error["message"])
                : result["value"];
        }

        public async Task<uint> StreamAsync(string name) =>
            (uint)(await MessageAsync(m => (string?)m["stream"] == name))["streamId"]!;

        public Task WriteAsync(uint stream, string text) =>
            SendAsync("SendFrame", Convert.ToBase64String(StreamFrame.Encode(stream, 0, Encoding.UTF8.GetBytes(text))));

        public void Dispose() => _socket.Dispose();

        private async Task<JsonNode> MessageAsync(Func<JsonNode, bool> match)
        {
            JsonNode? found = null;
            await UntilAsync(() =>
            {
                lock (_lock) found = _received.FirstOrDefault(match);
                return found is not null;
            });
            return found!;
        }

        private Task SendAsync(string target, JsonNode? argument) => SendTextAsync(
            new JsonObject { ["type"] = 1, ["target"] = target, ["arguments"] = new JsonArray(argument) }.ToJsonString());

        private async Task SendTextAsync(string message)
        {
            await _sending.WaitAsync();
            try
            {
                await _socket.SendAsync(
                    Encoding.UTF8.GetBytes(message + '\u001e'), WebSocketMessageType.Text, true, CancellationToken.None);
            }
            finally
            {
                _sending.Release();
            }
        }

        private async Task ReceiveAsync()
        {
            var buffer = new byte[64 * 1024];
            var pending = new MemoryStream();
            try
            {
                while (true)
                {
                    var part = await _socket.ReceiveAsync(buffer, CancellationToken.None);
                    if (part.MessageType == WebSocketMessageType.Close) return;
                    pending.Write(buffer, 0, part.Count);
                    if (!part.EndOfMessage) continue;
                    foreach (var text in Encoding.UTF8.GetString(pending.ToArray()).Split('\u001e'))
                    {
                        if (text.Length > 0) Take(JsonNode.Parse(text)!);
                    }
                    pending.SetLength(0);
                }
            }
            catch (Exception ex) when (ex is WebSocketException or ObjectDisposedException or OperationCanceledException)
            {
                // disposed by the test
            }
        }

        private void Take(JsonNode message)
        {
            if (message["arguments"] is not JsonArray { Count: 1 } arguments) return;
            lock (_lock)
            {
                if ((string?)message["target"] == "frame")
                {
                    Assert.True(StreamFrame.TryDecode(
                        Convert.FromBase64String((string)arguments[0]!), out _, out _, out var payload));
                    _output.Append(Encoding.UTF8.GetString(payload));
                }
                else
                {
                    _received.Add(arguments[0]!);
                }
            }
        }
    }
}
