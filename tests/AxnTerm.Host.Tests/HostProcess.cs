using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AxnTerm.Host.Tests;

/// <summary>A real host on a free loopback port, with its own state directory.</summary>
public sealed class HostProcess : IAsyncLifetime
{
    private readonly string _dir = Directory.CreateTempSubdirectory("axn-host").FullName;
    private readonly StringBuilder _log = new();
    private Process? _process;
    private int _port;

    public HttpClient Http { get; } = new();

    public async Task InitializeAsync()
    {
        using (var probe = new TcpListener(IPAddress.Loopback, 0))
        {
            probe.Start();
            _port = ((IPEndPoint)probe.LocalEndpoint).Port;
        }
        Http.BaseAddress = new Uri($"http://127.0.0.1:{_port}");
        var start = new ProcessStartInfo("dotnet", [typeof(HostApp).Assembly.Location])
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            Environment =
            {
                ["ASPNETCORE_URLS"] = Http.BaseAddress.ToString(),
                ["AXN_STATE_DIR"] = _dir,
                ["PTY_CWD"] = _dir,
                // "root" keeps the PTY in-process even when tests run as root.
                ["PTY_USER"] = "root",
                ["RemoteAuthority__RateLimit__PermitsPerMinute"] = "100000",
            },
        };
        _process = Process.Start(start)!;
        _process.OutputDataReceived += (_, e) => Log(e.Data);
        _process.ErrorDataReceived += (_, e) => Log(e.Data);
        _process.BeginOutputReadLine();
        _process.BeginErrorReadLine();
        for (var i = 0; ; i++)
        {
            try
            {
                (await Http.GetAsync("/healthz")).EnsureSuccessStatusCode();
                break;
            }
            catch (HttpRequestException) when (i < 300 && !_process.HasExited)
            {
                await Task.Delay(100);
            }
            catch (HttpRequestException e)
            {
                throw new InvalidOperationException($"the host did not start:\n{_log}", e);
            }
        }
        Http.DefaultRequestHeaders.Add("X-Axn-Host-Admin", File.ReadAllText(Path.Combine(_dir, "host", "admin-token")));
    }

    private void Log(string? line)
    {
        lock (_log) _log.AppendLine(line);
    }

    public async Task DisposeAsync()
    {
        Http.Dispose();
        _process!.Kill(entireProcessTree: true);
        await _process.WaitForExitAsync();
        _process.Dispose();
        Directory.Delete(_dir, recursive: true);
    }

    public sealed record Paired(string DeviceId, string RefreshToken, string AccessToken);

    public async Task<Paired> PairAsync(string install)
    {
        var issued = await (await Http.PostAsync("/pair-issue", null)).Content.ReadFromJsonAsync<JsonObject>();
        var answer = await Http.PostAsJsonAsync("/pair", new { key = (string)issued!["key"]!, name = install, device = install });
        return (await answer.Content.ReadFromJsonAsync<Paired>())!;
    }

    public async Task<(HttpStatusCode Status, JsonObject Body)> RefreshAsync(string refreshToken)
    {
        var answer = await Http.PostAsJsonAsync("/token", new { grant_type = "refresh_token", refresh_token = refreshToken });
        return (answer.StatusCode, (await answer.Content.ReadFromJsonAsync<JsonObject>())!);
    }

    public async Task RevokeAsync(string deviceId) =>
        (await Http.DeleteAsync($"/devices/{deviceId}")).EnsureSuccessStatusCode();

    public async Task<HttpStatusCode> GetAsDeviceAsync(string path, string accessToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        request.Headers.Authorization = new("Bearer", accessToken);
        using var client = new HttpClient { BaseAddress = Http.BaseAddress };
        return (await client.SendAsync(request)).StatusCode;
    }

    public async Task<ClientWebSocket> ConnectAsync(string path, string? accessToken = null)
    {
        var socket = new ClientWebSocket();
        if (accessToken is not null) socket.Options.SetRequestHeader("Authorization", $"Bearer {accessToken}");
        await socket.ConnectAsync(new Uri($"ws://127.0.0.1:{_port}{path}"), CancellationToken.None);
        return socket;
    }

    /// <summary>A /remote connection (SignalR's JSON protocol) after its hello.</summary>
    public async Task<ClientWebSocket> HelloAsync(string accessToken, string role)
    {
        var socket = await ConnectAsync("/remote");
        await SendAsync(socket, new { protocol = "json", version = 1 });
        await ReceiveUntilAsync(socket, "{}");
        await SendAsync(socket, new
        {
            type = 1,
            target = "Send",
            arguments = new[] { new { v = 1, type = "hello", session = "axn/desk", auth = accessToken, role } },
        });
        return socket;
    }

    private static Task SendAsync(WebSocket socket, object message) => socket.SendAsync(
        Encoding.UTF8.GetBytes(JsonSerializer.Serialize(message) + "\u001e"),
        WebSocketMessageType.Text, true, CancellationToken.None);

    public static async Task ReceiveUntilAsync(WebSocket socket, string expected)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var seen = new StringBuilder();
        var buffer = new byte[16 * 1024];
        while (!seen.ToString().Contains(expected))
        {
            var result = await socket.ReceiveAsync(buffer, timeout.Token);
            Assert.NotEqual(WebSocketMessageType.Close, result.MessageType);
            seen.Append(Encoding.UTF8.GetString(buffer, 0, result.Count));
        }
    }

    /// <summary>Whether the host ends the connection within <paramref name="wait"/>.</summary>
    public static async Task<bool> EndsAsync(WebSocket socket, TimeSpan wait)
    {
        using var timeout = new CancellationTokenSource(wait);
        var buffer = new byte[16 * 1024];
        try
        {
            while ((await socket.ReceiveAsync(buffer, timeout.Token)).MessageType != WebSocketMessageType.Close)
            {
            }
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
        catch (WebSocketException)
        {
            return true;
        }
    }
}
