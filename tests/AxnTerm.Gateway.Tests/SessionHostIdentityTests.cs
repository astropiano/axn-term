using System.Net;
using System.Security.Claims;
using System.Text.Json;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;

namespace AxnTerm.Gateway.Tests;

/// <summary>What a session host is created with under each SESSION_HOST_ID_SOURCE.</summary>
public class SessionHostIdentityTests
{
    private const string Sub = "3f2c9a1e-8b7d-4c6e-9f00-1a2b3c4d5e6f";
    private const string SubId = "u-0dd559e63785fcabf16da9f8b8fa17";

    private static readonly (string, string?)[] Settings =
    [
        ("SESSION_HOST_PREFIX", "axn-term-host"),
        ("SESSION_HOST_HOME_VOLUME", "axn-term-home"),
        ("SESSION_HOST_NIX_VOLUME", "axn-term-nix"),
        ("DATA_MOUNT", "/srv/users"),
        ("PTY_CWD", "/srv/users"),
        ("SESSION_HOST_HOME", "/srv/users"),
        ("AXN_STATE_DIR", "/srv/users/.axn-term"),
    ];

    [Fact]
    public void UsernameModeNamesEverythingAfterTheUser()
    {
        using var hosts = TestSessionHosts.Create(Settings);
        var user = Resolve("alice", UserIdSource.Username);

        var plan = hosts.PlanSessionHost(user, "s3cret");
        var parameters = hosts.BuildCreateParameters(
            hosts.ContainerName(user.Id), user.Id, hosts.NetworkName(user.Id), plan.Env, plan.Binds);

        // Byte for byte what the gateway created before the setting existed.
        Assert.Equal("axn-term-host-alice", parameters.Name);
        Assert.Equal("alice", parameters.Labels["axn-term-user"]);
        Assert.Equal(["axn-term-home-alice", "axn-term-nix-alice"], plan.Volumes);
        Assert.Equal(
            ["axn-term-home-alice:/home/alice:Z", "axn-term-nix-alice:/nix:Z", "/srv/users/alice:/srv/users/alice"],
            plan.Binds);
        Assert.Equal(
            [
                "SESSION_HOST_PORT=7682",
                "USER=alice",
                "LOGNAME=alice",
                "KEYCLOAK_USERNAME=alice",
                "PUID=1000",
                "PGID=1000",
                "TERM=xterm-256color",
                "PTY_CMD=/bin/bash",
                "PTY_ARGS=",
                "PTY_CWD=/srv/users/alice",
                "HOME=/home/alice",
                "AXN_STATE_DIR=/srv/users/alice/.axn-term",
                "AXN_SESSION_HOST_SECRET=s3cret",
                "AXN_USER_DATA_DIR=/srv/users/alice",
            ],
            plan.Env);
        Assert.Equal("/srv/users/alice", plan.UserDataDir);
    }

    [Fact]
    public void SubModeNamesStorageAfterTheSubjectAndTheAccountAfterTheUser()
    {
        using var hosts = TestSessionHosts.Create(Settings);
        var user = Resolve("alice", UserIdSource.Sub);

        var plan = hosts.PlanSessionHost(user, "s3cret");
        var parameters = hosts.BuildCreateParameters(
            hosts.ContainerName(user.Id), user.Id, hosts.NetworkName(user.Id), plan.Env, plan.Binds);

        // Container, label, volumes and data dir: the subject id.
        Assert.Equal($"axn-term-host-{SubId}", parameters.Name);
        Assert.Equal(SubId, parameters.Labels["axn-term-user"]);
        Assert.Equal([$"axn-term-home-{SubId}", $"axn-term-nix-{SubId}"], plan.Volumes);
        Assert.Equal($"/srv/users/{SubId}", plan.UserDataDir);
        // The home volume of that id, mounted where the account lives.
        Assert.Equal(
            [$"axn-term-home-{SubId}:/home/alice:Z", $"axn-term-nix-{SubId}:/nix:Z", $"/srv/users/{SubId}:/srv/users/{SubId}"],
            plan.Binds);
        // The in-container user is still alice.
        Assert.Contains("USER=alice", plan.Env);
        Assert.Contains("LOGNAME=alice", plan.Env);
        Assert.Contains("KEYCLOAK_USERNAME=alice", plan.Env);
        Assert.Contains("HOME=/home/alice", plan.Env);
        Assert.Contains($"PTY_CWD=/srv/users/{SubId}", plan.Env);
        Assert.Contains($"AXN_STATE_DIR=/srv/users/{SubId}/.axn-term", plan.Env);
        Assert.Contains($"AXN_USER_DATA_DIR=/srv/users/{SubId}", plan.Env);
        Assert.DoesNotContain(plan.Env, e => e.StartsWith("USER=u-", StringComparison.Ordinal));
    }

    [Fact]
    public void InSubModeAReusedUserNameGetsItsOwnContainerAndVolumes()
    {
        using var hosts = TestSessionHosts.Create(Settings);
        var first = Resolve("alice", UserIdSource.Sub);
        var second = UserIdentity.ResolveUser(
            Principal("9d8c7b6a-0000-4000-8000-123456789abc", "alice"), UserIdSource.Sub)!;

        Assert.NotEqual(hosts.ContainerName(first.Id), hosts.ContainerName(second.Id));
        Assert.Empty(hosts.PlanSessionHost(first, "a").Volumes.Intersect(hosts.PlanSessionHost(second, "b").Volumes));
        Assert.NotEqual(hosts.PlanSessionHost(first, "a").UserDataDir, hosts.PlanSessionHost(second, "b").UserDataDir);
    }

    [Theory]
    [InlineData(UserIdSource.Username, "alice")]
    [InlineData(UserIdSource.Sub, SubId)]
    public void AuditEventsCarrySubUserNameAndDerivedIdInBothModes(UserIdSource source, string expectedUserId)
    {
        using var hosts = TestSessionHosts.Create(Settings);
        var context = new DefaultHttpContext { User = Principal(Sub, "alice") };
        context.Connection.RemoteIpAddress = IPAddress.Parse("203.0.113.7");
        var user = UserIdentity.ResolveUser(context.User, source)!;

        var json = JsonDocument.Parse(new AuditEvent(AuditLog.SessionOpened)
        {
            UserId = user.Id,
            Endpoint = "/ws",
            Container = hosts.ContainerName(user.Id),
        }.By(AuditActor.From(context)).ToJson()).RootElement;

        // sub and user are the token's own claims whatever the id source is.
        Assert.Equal(Sub, json.GetProperty("sub").GetString());
        Assert.Equal("alice", json.GetProperty("user").GetString());
        Assert.Equal(expectedUserId, json.GetProperty("userId").GetString());
        Assert.Equal($"axn-term-host-{expectedUserId}", json.GetProperty("container").GetString());
        Assert.Equal("203.0.113.7", json.GetProperty("ip").GetString());
    }

    [Fact]
    public void TheAuditSubjectSurvivesTheBearerHandlersClaimMapping()
    {
        // JwtBearer maps `sub` to NameIdentifier by default.
        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim(ClaimTypes.NameIdentifier, Sub), new Claim("preferred_username", "alice")],
                "test", "preferred_username", "roles")),
        };

        var actor = AuditActor.From(context);
        var user = UserIdentity.ResolveUser(context.User, UserIdSource.Sub)!;

        Assert.Equal(Sub, actor.Sub);
        Assert.Equal("alice", actor.User);
        Assert.Equal(SubId, user.Id);
    }

    private static SessionUser Resolve(string userName, UserIdSource source) =>
        UserIdentity.ResolveUser(Principal(Sub, userName), source)!;

    private static ClaimsPrincipal Principal(string sub, string userName) =>
        new(new ClaimsIdentity(
            [new Claim("sub", sub), new Claim("preferred_username", userName)],
            "test", "preferred_username", "roles"));
}
