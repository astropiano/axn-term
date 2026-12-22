using System.Text.Json;
using AxnTerm.Gateway;
using Docker.DotNet.Models;

namespace AxnTerm.Gateway.Tests;

public class SessionHostNetworkingTests
{
    private const string UserLabel = "axn-term-user";

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("  ")]
    [InlineData("shared")]
    [InlineData(" Shared ")]
    public void TheSharedNetworkIsTheDefault(string? raw)
    {
        Assert.Equal(SessionHostNetworkMode.Shared, SessionHostNetworking.ParseMode(raw));
    }

    [Theory]
    [InlineData("per-user")]
    [InlineData("PER-USER")]
    public void PerUserIsOptIn(string raw)
    {
        Assert.Equal(SessionHostNetworkMode.PerUser, SessionHostNetworking.ParseMode(raw));
    }

    [Theory]
    [InlineData("peruser")]
    [InlineData("isolated")]
    [InlineData("1")]
    public void UnknownModesRefuseToStart(string raw)
    {
        var error = Assert.Throws<InvalidOperationException>(() => SessionHostNetworking.ParseMode(raw));
        Assert.Contains("SESSION_HOST_NETWORK_MODE", error.Message);
    }

    [Fact]
    public void EveryUserGetsADifferentNetworkNamedAfterTheirContainer()
    {
        var alice = SessionHostNetworking.UserNetworkName("axn-term-host-alice");
        var bob = SessionHostNetworking.UserNetworkName("axn-term-host-bob");

        Assert.Equal("axn-term-host-alice-net", alice);
        Assert.NotEqual(alice, bob);
        // "bob-net" is a possible user id: its network is not bob's.
        Assert.NotEqual(
            SessionHostNetworking.UserNetworkName("axn-term-host-bob-net"),
            SessionHostNetworking.UserNetworkName("axn-term-host-bob"));
        // What both engines accept as a network name.
        Assert.Matches("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$", alice);
    }

    [Fact]
    public void TheModeDecidesWhichNetworkAHostIsCreatedOn()
    {
        Assert.Equal("axn-term-sessions", SessionHostNetworking.NetworkFor(
            SessionHostNetworkMode.Shared, "axn-term-sessions", "axn-term-host-alice"));
        Assert.Equal("axn-term-host-alice-net", SessionHostNetworking.NetworkFor(
            SessionHostNetworkMode.PerUser, "axn-term-sessions", "axn-term-host-alice"));
    }

    [Fact]
    public void TheGatewayFindsItselfByTheConfiguredNameOrItsHostname()
    {
        Assert.Equal("axn-term-gateway-1", SessionHostNetworking.GatewayContainerRef(" axn-term-gateway-1 ", "0123456789ab"));
        Assert.Equal("0123456789ab", SessionHostNetworking.GatewayContainerRef(null, "0123456789ab"));
        Assert.Equal("0123456789ab", SessionHostNetworking.GatewayContainerRef("  ", "0123456789ab"));

        var error = Assert.Throws<InvalidOperationException>(() => SessionHostNetworking.GatewayContainerRef(null, " "));
        Assert.Contains("SESSION_HOST_GATEWAY_CONTAINER", error.Message);
    }

    [Fact]
    public void TheReaperFiltersOnTheSharedNetworkOnlyInSharedMode()
    {
        var shared = SessionHostNetworking.RunningHostsQuery(SessionHostNetworkMode.Shared, "axn-term-sessions", UserLabel);
        Assert.Equal(["label", "network"], shared.Filters.Keys.Order());
        Assert.Equal([UserLabel], shared.Filters["label"].Keys);
        Assert.Equal(["axn-term-sessions"], shared.Filters["network"].Keys);
        Assert.NotEqual(true, shared.All);

        // No common network to filter on: a network filter here would hide
        // every session host from the reaper.
        var perUser = SessionHostNetworking.RunningHostsQuery(SessionHostNetworkMode.PerUser, "axn-term-sessions", UserLabel);
        Assert.Equal(["label"], perUser.Filters.Keys);
        Assert.Equal([UserLabel], perUser.Filters["label"].Keys);
        Assert.NotEqual(true, perUser.All);
    }

    [Fact]
    public void ADockerUserNetworkIsALabelledBridgeWithEgress()
    {
        var parameters = SessionHostNetworking.DockerCreateParameters("axn-term-host-alice-net", UserLabel, "alice");

        Assert.Equal("axn-term-host-alice-net", parameters.Name);
        Assert.Equal("bridge", parameters.Driver);
        Assert.False(parameters.Internal);
        Assert.True(parameters.CheckDuplicate);
        Assert.Equal("alice", parameters.Labels[UserLabel]);
    }

    [Fact]
    public void APodmanUserNetworkIsCreatedIsolatedThroughPodmansOwnApi()
    {
        var (path, body) = SessionHostNetworking.PodmanCreateRequest("5.4.2", "axn-term-host-alice-net", UserLabel, "alice");

        Assert.Equal("/v5.4.2/libpod/networks/create", path);
        var json = JsonDocument.Parse(body).RootElement;
        Assert.Equal("axn-term-host-alice-net", json.GetProperty("name").GetString());
        Assert.Equal("bridge", json.GetProperty("driver").GetString());
        Assert.False(json.GetProperty("internal").GetBoolean());
        Assert.Equal("true", json.GetProperty("options").GetProperty("isolate").GetString());
        Assert.Equal("alice", json.GetProperty("labels").GetProperty(UserLabel).GetString());
    }

    [Theory]
    [InlineData("5.5.0-dev", "/v5.5.0/libpod/networks/create")]
    [InlineData(null, "/v4.0.0/libpod/networks/create")]
    [InlineData("unknown", "/v4.0.0/libpod/networks/create")]
    public void ThePodmanApiPathUsesTheEnginesOwnVersion(string? version, string expected)
    {
        Assert.Equal(expected, SessionHostNetworking.PodmanCreateRequest(version, "n", UserLabel, "alice").Path);
    }

    [Fact]
    public void PodmanIsRecognisedByItsVersionComponents()
    {
        Assert.True(SessionHostNetworking.IsPodman(new VersionResponse
        {
            Components = [new ComponentVersion { Name = "Podman Engine", Version = "5.4.2" }],
        }));
        Assert.False(SessionHostNetworking.IsPodman(new VersionResponse
        {
            Components = [new ComponentVersion { Name = "Engine", Version = "27.3.1" }, new ComponentVersion { Name = "containerd" }],
        }));
        Assert.False(SessionHostNetworking.IsPodman(new VersionResponse()));
        Assert.False(SessionHostNetworking.IsPodman(null));
    }

    [Theory]
    [InlineData("tcp://docker-proxy:2375", "http://docker-proxy:2375/")]
    [InlineData("http://127.0.0.1:2375", "http://127.0.0.1:2375/")]
    [InlineData("unix:///run/user/1000/podman/podman.sock", "http://localhost/")]
    [InlineData(null, "http://localhost/")]
    public void TheRawEngineClientFollowsDockerHost(string? dockerHost, string expectedBase)
    {
        using var http = SessionHostNetworking.CreateEngineHttpClient(dockerHost);

        Assert.Equal(expectedBase, http.BaseAddress!.ToString());
    }

    [Fact]
    public void SharedModeCreatesHostsOnTheSharedNetwork()
    {
        using var hosts = TestSessionHosts.Create(("SESSION_HOST_NETWORK", "axn-term-sessions"));

        Assert.Equal(SessionHostNetworkMode.Shared, hosts.NetworkMode);
        Assert.Equal("axn-term-sessions", hosts.NetworkName("alice"));
        Assert.Equal("axn-term-sessions", hosts.NetworkName("bob"));

        var parameters = hosts.BuildCreateParameters(
            hosts.ContainerName("alice"), "alice", hosts.NetworkName("alice"), ["A=1"], ["v:/home/alice:Z"]);

        Assert.Equal("axn-term-sessions", parameters.HostConfig.NetworkMode);
        Assert.Equal("axn-term-host-alice", parameters.Name);
        Assert.Equal("alice", parameters.Labels[UserLabel]);
        Assert.Equal(["A=1"], parameters.Env);
        Assert.Equal(["v:/home/alice:Z"], parameters.HostConfig.Binds);
    }

    [Fact]
    public void PerUserModeCreatesEachHostOnItsOwnNetwork()
    {
        using var hosts = TestSessionHosts.Create(
            ("SESSION_HOST_NETWORK", "axn-term-sessions"),
            ("SESSION_HOST_NETWORK_MODE", "per-user"),
            ("SESSION_HOST_PREFIX", "stack-host"));

        Assert.Equal(SessionHostNetworkMode.PerUser, hosts.NetworkMode);
        Assert.Equal("stack-host-alice-net", hosts.NetworkName("alice"));
        Assert.NotEqual(hosts.NetworkName("alice"), hosts.NetworkName("bob"));

        var parameters = hosts.BuildCreateParameters(
            hosts.ContainerName("alice"), "alice", hosts.NetworkName("alice"), [], []);

        Assert.Equal("stack-host-alice-net", parameters.HostConfig.NetworkMode);
        Assert.Equal("stack-host-alice", parameters.Name);
        // Only the one network: nothing attaches the host to the shared one.
        Assert.Null(parameters.NetworkingConfig);
    }

    [Fact]
    public void AnUnknownNetworkModeFailsTheGatewayAtStartup()
    {
        Assert.Throws<InvalidOperationException>(() => TestSessionHosts.Create(("SESSION_HOST_NETWORK_MODE", "vlan")));
    }

    [Fact]
    public async Task SharedModeNeedsNoEngineAtStartup()
    {
        using var hosts = TestSessionHosts.Create();

        // Returns without touching the (unreachable) engine.
        await hosts.InitializeAsync();
    }
}
