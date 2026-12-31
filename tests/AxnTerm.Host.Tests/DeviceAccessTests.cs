namespace AxnTerm.Host.Tests;

public sealed class DeviceAccessTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("axn-access").FullName;
    private readonly EmbeddedAuth _auth;
    private readonly DeviceStore _devices;
    private readonly DeviceAccess _access;

    public DeviceAccessTests()
    {
        _auth = EmbeddedAuth.LoadOrCreate(_dir);
        _devices = new DeviceStore(Path.Combine(_dir, "devices.json"), _auth.DeriveSecret("test"));
        _access = new DeviceAccess(_auth, _devices);
    }

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    private (string Id, string Token) Pair(string name)
    {
        var (device, _) = _devices.Issue(name);
        return (device.Id, _auth.MintAccessToken(device.Id, device.Generation));
    }

    [Fact]
    public void RevokingEndsOnlyThatDevicesOpenConnections()
    {
        var phone = Pair("phone");
        var laptop = Pair("laptop");
        var aborted = new List<string>();
        using var shell = _access.Admit(phone.Token, () => aborted.Add("phone shell"));
        using var hub = _access.Admit(phone.Token, () => aborted.Add("phone hub"));
        _access.Admit(phone.Token, () => aborted.Add("phone, already closed"))!.Dispose();
        using var other = _access.Admit(laptop.Token, () => aborted.Add("laptop"));

        _devices.Revoke(phone.Id);

        Assert.Equal(["phone hub", "phone shell"], aborted.Order());
        Assert.False(_access.Check(phone.Token));
        Assert.Null(_access.Admit(phone.Token, () => { }));
        Assert.True(_access.Check(laptop.Token));
    }

    [Fact]
    public void TheRotationSecretSurvivesARestart()
    {
        var secret = _auth.DeriveSecret("test");
        Assert.Equal(secret, EmbeddedAuth.LoadOrCreate(_dir).DeriveSecret("test"));
        Assert.NotEqual(secret, _auth.DeriveSecret("another purpose"));
    }

    [Fact]
    public void ReusingARefreshTokenEndsTheDevicesConnections()
    {
        var (device, first) = _devices.Issue("phone");
        var aborted = false;
        using var shell = _access.Admit(_auth.MintAccessToken(device.Id, device.Generation), () => aborted = true);
        var second = _devices.Rotate(first).NewRefreshToken!;
        _devices.Rotate(second);
        Assert.False(aborted);

        Assert.Equal(DeviceStore.RotateResult.TokenReuse, _devices.Rotate(first).Result);
        Assert.True(aborted);
    }

    [Fact]
    public void AConnectionAdmittedDuringTheRevokeDoesNotSurvive()
    {
        // The gap is about a microsecond wide: connect without a pause, so
        // the revoke lands at a random point of an Admit, and do it often.
        var file = Path.Combine(_dir, "round.json");
        for (var round = 0; round < 4000; round++)
        {
            File.Delete(file);
            File.Delete(file + ".history");
            var devices = new DeviceStore(file, new byte[32]);
            var access = new DeviceAccess(_auth, devices);
            var (device, _) = devices.Issue("phone");
            var token = _auth.MintAccessToken(device.Id, device.Generation);
            int admitted = 0, aborted = 0;
            void ConnectUntilRefused()
            {
                while (access.Admit(token, () => Interlocked.Increment(ref aborted)) is not null)
                {
                    Interlocked.Increment(ref admitted);
                }
            }
            var clients = new[] { new Thread(ConnectUntilRefused), new Thread(ConnectUntilRefused) };
            foreach (var client in clients) client.Start();
            SpinWait.SpinUntil(() => Volatile.Read(ref admitted) > 0);
            devices.Revoke(device.Id);
            foreach (var client in clients) client.Join();

            // A refused attempt may be aborted as well; an admitted one must be.
            Assert.True(aborted >= admitted, $"round {round}: {admitted} admitted, only {aborted} aborted");
        }
    }
}
