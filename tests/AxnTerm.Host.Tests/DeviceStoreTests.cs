using System.Text.Json.Nodes;
using static AxnTerm.Host.DeviceStore;

namespace AxnTerm.Host.Tests;

public sealed class DeviceStoreTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("axn-devices").FullName;
    private string File_ => Path.Combine(_dir, "devices.json");

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    /// <summary>The store as the host opens it at a start.</summary>
    private DeviceStore Open() => new(File_, new byte[32]);

    /// <summary>A restart, with the saved roster edited as if time had passed.</summary>
    private DeviceStore Reopen(string property, DateTimeOffset value)
    {
        var rows = JsonNode.Parse(File.ReadAllText(File_))!.AsArray();
        foreach (var row in rows) row![property] = value;
        File.WriteAllText(File_, rows.ToJsonString());
        return Open();
    }

    private DeviceStore ReopenAfterGrace() => Reopen("PrevUntil", DateTimeOffset.UtcNow.AddMinutes(-14));

    private static AccessClaims Access(DeviceEntry device) => new(device.Id, device.Generation);

    [Fact]
    public void ALostTokenAnswerDoesNotUnpairTheDevice()
    {
        var store = Open();
        var (device, saved) = store.Issue("phone", "install-1");
        store.Use(Access(device));
        var lost = store.Rotate(saved); // the answer never reaches the phone

        store = ReopenAfterGrace();
        var retry = store.Rotate(saved);

        Assert.Equal(RotateResult.Ok, retry.Result);
        Assert.Equal(lost.NewRefreshToken, retry.NewRefreshToken);
        Assert.Equal(RotateResult.Ok, store.Rotate(retry.NewRefreshToken!).Result);
    }

    [Fact]
    public void ATokenWhoseSuccessorWasRefreshedIsReuse()
    {
        var store = Open();
        var (device, first) = store.Issue("phone");
        var second = store.Rotate(first).NewRefreshToken!;
        store.Rotate(second);

        Assert.Equal(RotateResult.TokenReuse, store.Rotate(first).Result);
        Assert.Empty(store.List());
        Assert.Equal(device.Id, Assert.Single(store.ListHistory()).Id);
    }

    [Fact]
    public void ATokenWhoseSuccessorsAccessTokenWasUsedIsReuse()
    {
        var store = Open();
        var (_, first) = store.Issue("phone");
        Assert.True(store.Use(Access(store.Rotate(first).Device!)));

        // The use is remembered across a restart.
        Assert.Equal(RotateResult.TokenReuse, ReopenAfterGrace().Rotate(first).Result);
    }

    [Fact]
    public void AnOlderAccessTokenDoesNotSpendTheRefreshToken()
    {
        var store = Open();
        var (device, first) = store.Issue("phone");
        store.Rotate(first); // answer lost

        // The phone still has a valid access token from before.
        Assert.True(store.Use(Access(device)));
        Assert.True(store.Use(new AccessClaims(device.Id, null)));

        Assert.Equal(RotateResult.Ok, ReopenAfterGrace().Rotate(first).Result);
    }

    [Fact]
    public void TwoWindowsWithTheSameTokenConverge()
    {
        var store = Open();
        var (_, shared) = store.Issue("desktop");
        var winner = store.Rotate(shared);

        // Before the winner used it, the other window gets the same token …
        Assert.Equal(winner.NewRefreshToken, store.Rotate(shared).NewRefreshToken);

        // … and right after, it is told to read the keychain again.
        store.Use(Access(winner.Device!));
        var loser = store.Rotate(shared);
        Assert.Equal((RotateResult.Superseded, null), (loser.Result, loser.NewRefreshToken));
        Assert.Equal(RotateResult.Ok, store.Rotate(winner.NewRefreshToken!).Result);
    }

    [Fact]
    public void RepairingKeepsTheDeviceAndSupersedesItsToken()
    {
        var store = Open();
        var removed = new List<string>();
        store.Removed += removed.Add;
        var (device, old) = store.Issue("desktop", "install-1");
        var (again, current) = store.Issue("desktop", "install-1");

        Assert.Equal(device.Id, again.Id);
        Assert.Empty(removed);
        Assert.True(store.Use(Access(device)));
        Assert.Equal(RotateResult.Superseded, store.Rotate(old).Result);
        Assert.Equal(RotateResult.Ok, store.Rotate(current).Result);
    }

    [Fact]
    public void ARosterOfAnOlderVersionStillLoads()
    {
        // Written before Generation and Used existed; the hash is of the token below.
        const string token = "axnrt_dev_0123abcd_old-secret";
        File.WriteAllText(File_, """
            [{"Id":"dev_0123abcd","Name":"phone","RefreshHash":"HASH","CreatedAt":"2026-12-01T00:00:00+00:00",
              "LastSeenAt":"NOW","PrevRefreshHash":"x","PrevUntil":"2026-12-01T00:01:00+00:00","Key":"install-1",
              "ExpiresAt":"0001-01-01T00:00:00+00:00"}]
            """
            .Replace("HASH", Microsoft.IdentityModel.Tokens.Base64UrlEncoder.Encode(
                System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(token))))
            .Replace("NOW", DateTimeOffset.UtcNow.ToString("O")));

        var store = Open();
        Assert.True(store.Use(new AccessClaims("dev_0123abcd", null)));
        var next = store.Rotate(token);
        Assert.Equal(RotateResult.Ok, next.Result);
        Assert.Equal(next.NewRefreshToken, ReopenAfterGrace().Rotate(token).NewRefreshToken);
    }

    [Fact]
    public void AnExpiredDeviceIsInTheHistoryOnce()
    {
        Open().Issue("old phone");
        Reopen("ExpiresAt", DateTimeOffset.UtcNow.AddDays(-1));
        Open();

        var store = Open();
        Assert.Equal("expired", Assert.Single(store.ListHistory()).Reason);
        Assert.Empty(store.List());
    }
}
