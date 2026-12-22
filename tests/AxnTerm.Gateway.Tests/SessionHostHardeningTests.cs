using AxnTerm.Gateway;

namespace AxnTerm.Gateway.Tests;

public class SessionHostHardeningTests
{
    private const string NoNewPrivileges = "no-new-privileges:true";

    [Theory]
    [InlineData(null, false)]
    [InlineData("", false)]
    [InlineData("1", true)]
    [InlineData("true", true)]
    [InlineData("0", false)]
    [InlineData("False", false)]
    public void HardeningIsOffUnlessSwitchedOn(string? raw, bool expected)
    {
        Assert.Equal(expected, SessionHostResources.ParseHardening(raw));
    }

    [Fact]
    public void AnUnknownHardeningValueRefusesToStart()
    {
        Assert.Throws<InvalidOperationException>(() => SessionHostResources.ParseHardening("maybe"));
        Assert.Throws<InvalidOperationException>(() => TestSessionHosts.Create(("SESSION_HOST_HARDENING", "maybe")));
    }

    [Fact]
    public void ANonRootHostKeepsNoCapabilityAndCannotGainAny()
    {
        // The compose default: SESSION_HOST_USER unset → PUID:PGID.
        using var hosts = TestSessionHosts.Create(("PUID", "1000"), ("PGID", "1000"), ("SESSION_HOST_HARDENING", "1"));

        var host = Create(hosts).HostConfig;

        Assert.Equal(["ALL"], host.CapDrop);
        Assert.Null(host.CapAdd);
        Assert.Equal([NoNewPrivileges], host.SecurityOpt);
        Assert.False(host.Privileged);
        Assert.Null(host.Sysctls);
        Assert.Equal("1000:1000", Create(hosts).User);
    }

    [Theory]
    [InlineData("0:0")]
    [InlineData("root")]
    public void ARootModeHostKeepsOnlyWhatEntrypointAndServiceUse(string user)
    {
        using var hosts = TestSessionHosts.Create(("SESSION_HOST_USER", user), ("SESSION_HOST_HARDENING", "1"));

        var host = Create(hosts).HostConfig;

        Assert.Equal(["ALL"], host.CapDrop);
        Assert.Equal(
            ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID", "SYS_PTRACE"],
            host.CapAdd.Order());
        Assert.Equal([NoNewPrivileges], host.SecurityOpt);
        Assert.False(host.Privileged);
        // Part of the engines' default sets, not needed here.
        Assert.DoesNotContain("NET_RAW", host.CapAdd);
        Assert.DoesNotContain("SETFCAP", host.CapAdd);
        Assert.DoesNotContain("MKNOD", host.CapAdd);
    }

    [Fact]
    public void ARootPuidCountsAsRootMode()
    {
        using var hosts = TestSessionHosts.Create(("PUID", "0"), ("PGID", "0"), ("SESSION_HOST_HARDENING", "1"));

        Assert.Contains("SETUID", Create(hosts).HostConfig.CapAdd);
    }

    [Theory]
    [InlineData("1000:1000")]
    [InlineData("0:0")]
    public void SwitchedOffItIsTheOldParameterSet(string user)
    {
        using var hosts = TestSessionHosts.Create(("SESSION_HOST_USER", user), ("SESSION_HOST_HARDENING", "0"));

        var host = Create(hosts).HostConfig;

        Assert.Equal(["SYS_PTRACE"], host.CapAdd);
        Assert.Null(host.CapDrop);
        Assert.Null(host.SecurityOpt);
        Assert.Null(host.Sysctls);
    }

    [Fact]
    public void DindKeepsEverythingAnInnerDockerdNeeds()
    {
        using var hosts = TestSessionHosts.Create(
            ("SESSION_HOST_DIND", "1"), ("SESSION_HOST_RUNTIME", "kata"), ("SESSION_HOST_USER", "0:0"));

        var parameters = Create(hosts);
        var host = parameters.HostConfig;

        Assert.Equal(["ALL"], host.CapAdd);
        Assert.Null(host.CapDrop);
        // No no-new-privileges, seccomp open: unchanged from before.
        Assert.Equal(["seccomp=unconfined"], host.SecurityOpt);
        Assert.Equal("1", host.Sysctls["net.ipv4.ip_forward"]);
        Assert.Equal("kata", host.Runtime);
        Assert.Equal("0:0", parameters.User);
    }

    [Fact]
    public void PrivilegedHostsAreLeftAsTheyWere()
    {
        using var hosts = TestSessionHosts.Create(
            ("SESSION_HOST_PRIVILEGED", "true"), ("SESSION_HOST_RUNTIME", "kata"));

        var host = Create(hosts).HostConfig;

        Assert.True(host.Privileged);
        Assert.Equal(["SYS_PTRACE"], host.CapAdd);
        Assert.Null(host.CapDrop);
        Assert.Null(host.SecurityOpt);
    }

    [Fact]
    public void HardeningDoesNotTouchLimitsInitOrRestartPolicy()
    {
        using var hosts = TestSessionHosts.Create(("SESSION_HOST_MEMORY", "1g"), ("SESSION_HOST_PIDS", "100"));

        var host = Create(hosts).HostConfig;

        Assert.Equal(1L << 30, host.Memory);
        Assert.Equal(100L, host.PidsLimit);
        Assert.True(host.Init);
        Assert.Equal(Docker.DotNet.Models.RestartPolicyKind.UnlessStopped, host.RestartPolicy.Name);
    }

    [Theory]
    [InlineData("0", true)]
    [InlineData("0:0", true)]
    [InlineData("00:5", true)]
    [InlineData("root", true)]
    [InlineData("root:staff", true)]
    [InlineData("1000", false)]
    [InlineData("1000:0", false)]
    [InlineData("10", false)]
    [InlineData("rooter", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void RootIsUidZeroOrTheNameRoot(string? user, bool expected)
    {
        Assert.Equal(expected, SessionHostResources.IsRootUser(user));
    }

    private static Docker.DotNet.Models.CreateContainerParameters Create(SessionHostContainerService hosts) =>
        hosts.BuildCreateParameters(hosts.ContainerName("alice"), "alice", hosts.NetworkName("alice"), [], []);
}
