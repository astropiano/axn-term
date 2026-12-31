using System.Net;
using System.Net.WebSockets;
using System.Text;

namespace AxnTerm.Host.Tests;

/// <summary>Revoking a paired device, seen from the network.</summary>
public sealed class RevokeTests(HostProcess host) : IClassFixture<HostProcess>
{
    private static readonly TimeSpan Soon = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan AWhile = TimeSpan.FromSeconds(1);

    private Task<ClientWebSocket> OpenAsync(string kind, string token) => kind switch
    {
        "viewer" or "controller" or "authority" => host.HelloAsync(token, kind),
        _ => host.ConnectAsync(kind, token),
    };

    [Theory]
    [InlineData("/ws", "\"session\"")]
    [InlineData("/tasks", null)]
    [InlineData("viewer", "welcome")]
    [InlineData("controller", "welcome")]
    [InlineData("authority", "welcome")]
    public async Task RevokingEndsTheDevicesLiveConnections(string kind, string? greeting)
    {
        var phone = await host.PairAsync($"phone {kind}");
        using var socket = await OpenAsync(kind, phone.AccessToken);
        if (greeting is not null) await HostProcess.ReceiveUntilAsync(socket, greeting);

        await host.RevokeAsync(phone.DeviceId);

        Assert.True(await HostProcess.EndsAsync(socket, Soon), "still connected after the revoke");
    }

    [Fact]
    public async Task ARevokedDeviceGetsNothingWithItsAccessToken()
    {
        var phone = await host.PairAsync("phone");
        Assert.Equal(HttpStatusCode.OK, await host.GetAsDeviceAsync("/remote/status", phone.AccessToken));

        await host.RevokeAsync(phone.DeviceId);

        Assert.Equal(HttpStatusCode.Unauthorized, await host.GetAsDeviceAsync("/remote/status", phone.AccessToken));
        Assert.Equal(HttpStatusCode.Unauthorized, await host.GetAsDeviceAsync("/remote/sessions", phone.AccessToken));
        await Assert.ThrowsAsync<WebSocketException>(() => host.ConnectAsync("/ws", phone.AccessToken));
        await Assert.ThrowsAsync<WebSocketException>(() => host.ConnectAsync("/tasks", phone.AccessToken));
        using var hub = await host.HelloAsync(phone.AccessToken, "controller");
        await HostProcess.ReceiveUntilAsync(hub, "hello rejected");
        Assert.Equal(HttpStatusCode.Unauthorized, (await host.RefreshAsync(phone.RefreshToken)).Status);
    }

    [Fact]
    public async Task TheDesktopsOwnConnectionsSurviveRotationRepairingAndOtherRevokes()
    {
        var self = await host.PairAsync("this desktop");
        using var shell = await host.ConnectAsync("/ws", self.AccessToken);
        await HostProcess.ReceiveUntilAsync(shell, "\"session\"");
        using var authority = await host.HelloAsync(self.AccessToken, "authority");
        await HostProcess.ReceiveUntilAsync(authority, "welcome");

        var (status, rotated) = await host.RefreshAsync(self.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, status);
        var again = await host.PairAsync("this desktop");
        Assert.Equal(self.DeviceId, again.DeviceId);
        await host.RevokeAsync((await host.PairAsync("some phone")).DeviceId);

        foreach (var token in new[] { self.AccessToken, (string)rotated["access_token"]!, again.AccessToken })
        {
            Assert.Equal(HttpStatusCode.OK, await host.GetAsDeviceAsync("/remote/status", token));
        }
        await shell.SendAsync(Encoding.UTF8.GetBytes("echo still-$((40+2))\n"), WebSocketMessageType.Binary, true, default);
        await HostProcess.ReceiveUntilAsync(shell, "still-42");
        Assert.False(await HostProcess.EndsAsync(authority, AWhile), "the desktop lost its own connection");
    }

    [Fact]
    public async Task AnAccessTokenInUseSpendsTheRefreshTokenBefore()
    {
        var phone = await host.PairAsync("phone with a lost answer");
        var lost = await host.RefreshAsync(phone.RefreshToken);
        var retry = await host.RefreshAsync(phone.RefreshToken);
        Assert.Equal(HttpStatusCode.OK, retry.Status);
        Assert.Equal((string)lost.Body["refresh_token"]!, (string)retry.Body["refresh_token"]!);

        await host.GetAsDeviceAsync("/remote/status", (string)retry.Body["access_token"]!);

        Assert.Equal(HttpStatusCode.Conflict, (await host.RefreshAsync(phone.RefreshToken)).Status);
    }
}
