using System.Security.Claims;
using System.Text.RegularExpressions;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Primitives;

namespace AxnTerm.Gateway.Tests;

public class UserIdentityTests
{
    // What the session-host entrypoint accepts as an account name.
    private static readonly Regex LinuxUserName = new("^[a-z_][a-z0-9_-]{0,31}$");

    [Theory]
    [InlineData("alice")]
    [InlineData("bob_smith")]
    [InlineData("dev-1")]
    [InlineData("rooter")]
    [InlineData("a2345678901234567890123456789012")]
    public void CleanNamesStayUnchanged(string name)
    {
        Assert.Equal(name, UserIdentity.ToUserId(name));
    }

    [Theory]
    [InlineData("john.doe", "johndoe")]
    [InlineData("Alice", "alice")]
    [InlineData("-bob", "bob")]
    [InlineData("jürgen", "jrgen")]
    [InlineData("a b", "ab")]
    public void LossyNamesNeverCollideWithTheirSanitizedForm(string lossy, string clean)
    {
        var lossyId = UserIdentity.ToUserId(lossy);

        Assert.Equal(clean, UserIdentity.ToUserId(clean));
        Assert.NotEqual(clean, lossyId);
        Assert.StartsWith(clean + "-", lossyId);
        Assert.Matches("-[0-9a-f]{8}$", lossyId);
    }

    [Fact]
    public void DistinctLossyNamesGetDistinctIds()
    {
        Assert.NotEqual(UserIdentity.ToUserId("john.doe"), UserIdentity.ToUserId("john_doe."));
        Assert.NotEqual(UserIdentity.ToUserId("Jürgen"), UserIdentity.ToUserId("jürgen"));
        Assert.Equal(UserIdentity.ToUserId("john.doe"), UserIdentity.ToUserId("john.doe"));
    }

    [Theory]
    [InlineData("john.doe")]
    [InlineData("Alice")]
    [InlineData("a.very.long.user.name.that.goes.on.and.on@example.com")]
    [InlineData("123.abc")]
    public void ANameEqualToAnotherUsersHashedIdGetsADifferentId(string lossy)
    {
        var victim = UserIdentity.ToUserId(lossy);

        var squatter = UserIdentity.ToUserId(victim);

        Assert.NotEqual(victim, squatter);
        Assert.Matches(LinuxUserName, squatter);
        // Hashing the squatter's name again does not land on either.
        Assert.NotEqual(squatter, UserIdentity.ToUserId(squatter));
    }

    [Theory]
    [InlineData("release-2024")]
    [InlineData("build-1234567")]
    [InlineData("build-123456789")]
    [InlineData("abc-1234567g")]
    [InlineData("abc_30f69670")]
    public void CleanNamesOutsideTheHashedShapeKeepTheirId(string name)
    {
        Assert.Equal(name, UserIdentity.ToUserId(name));
    }

    [Theory]
    // Clean, but not a Linux user name: leading digit, longer than 32.
    [InlineData("2fa-tester")]
    [InlineData("1abc-30f69670")]
    [InlineData("a23456789012345678901234567890123")]
    [InlineData("averyveryveryverylongname1-30f69670")]
    [InlineData("3f2c9a1e-8b7d-4c6e-9f00-1a2b3c4d5e6f")]
    // Clean, but an existing account or group in the session-host image.
    [InlineData("root")]
    [InlineData("daemon")]
    [InlineData("nobody")]
    [InlineData("ubuntu")]
    [InlineData("sudo")]
    [InlineData("docker")]
    public void InvalidOrReservedCleanNamesAreHashed(string name)
    {
        var id = UserIdentity.ToUserId(name);

        Assert.NotEqual(name, id);
        Assert.Matches(LinuxUserName, id);
        Assert.Matches("-[0-9a-f]{8}$", id);
        Assert.Equal(id, UserIdentity.ToUserId(name));
        // Picking the hashed id as a name does not land on it either.
        Assert.NotEqual(id, UserIdentity.ToUserId(id));
    }

    [Theory]
    [InlineData("john.doe")]
    [InlineData("Ünïcødé")]
    [InlineData("...")]
    [InlineData("123.abc")]
    [InlineData("kelvinK")]
    [InlineData("a.very.long.user.name.that.goes.on.and.on@example.com")]
    public void HashedIdsAreAsciiLinuxUserNames(string name)
    {
        var id = UserIdentity.ToUserId(name);

        Assert.Matches(LinuxUserName, id);
        Assert.All(id, c => Assert.True(char.IsAscii(c)));
    }

    [Fact]
    public void ResolvesPreferredUsername()
    {
        var user = Principal(new Claim("preferred_username", "alice"));

        Assert.Equal("alice", UserIdentity.Resolve(user));
    }

    [Fact]
    public void FallsBackToSub()
    {
        const string sub = "3f2c9a1e-8b7d-4c6e-9f00-1a2b3c4d5e6f";
        var user = Principal(new Claim("sub", sub));

        // A UUID sub is 36 chars — too long for a Linux user name, so it
        // goes through the hashing branch.
        var id = UserIdentity.Resolve(user);
        Assert.Equal(UserIdentity.ToUserId(sub), id);
        Assert.Matches(LinuxUserName, id!);
    }

    [Fact]
    public void MissingIdentityClaimsAreRejected()
    {
        Assert.Null(UserIdentity.Resolve(Principal()));
        Assert.Null(UserIdentity.Resolve(Principal(new Claim("preferred_username", "  "))));
    }

    [Fact]
    public void UserQueryParameterIsNeverForwardedOrUsed()
    {
        // The `?user=` fallback is gone: identity comes from claims only, and
        // the query the session host sees carries just cmd/cwd/container.
        var query = new QueryCollection(new Dictionary<string, StringValues>
        {
            ["user"] = "bob",
            ["access_token"] = "secret-token",
            ["cmd"] = "ls -la",
            ["cwd"] = "/tmp",
            ["container"] = "team-box",
        });

        Assert.Null(UserIdentity.Resolve(Principal()));
        var forwarded = WebSocketProxy.ForwardedQuery(query);
        Assert.Equal("?cmd=ls%20-la&cwd=%2Ftmp&container=team-box", forwarded);
        Assert.Equal("", WebSocketProxy.ForwardedQuery(new QueryCollection(new Dictionary<string, StringValues>
        {
            ["access_token"] = "secret-token",
        })));
    }

    // ── SESSION_HOST_ID_SOURCE ──────────────────────────────────────────

    private const string Uuid = "3f2c9a1e-8b7d-4c6e-9f00-1a2b3c4d5e6f";

    // What docker and podman accept as a container or volume name.
    private static readonly Regex EngineName = new("^[a-zA-Z0-9][a-zA-Z0-9_.-]+$");

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData(" ")]
    [InlineData("username")]
    [InlineData("Username")]
    public void TheUsernameIsTheDefaultIdSource(string? raw)
    {
        Assert.Equal(UserIdSource.Username, UserIdentity.ParseIdSource(raw));
    }

    [Fact]
    public void SubIsOptInAndAnythingElseRefusesToStart()
    {
        Assert.Equal(UserIdSource.Sub, UserIdentity.ParseIdSource("sub"));
        Assert.Equal(UserIdSource.Sub, UserIdentity.ParseIdSource(" SUB "));
        var error = Assert.Throws<InvalidOperationException>(() => UserIdentity.ParseIdSource("email"));
        Assert.Contains("SESSION_HOST_ID_SOURCE", error.Message);
    }

    [Theory]
    // Pinned: these are the container and volume names of existing
    // deployments. A change here orphans their homes.
    [InlineData("alice", "alice")]
    [InlineData("bob_smith", "bob_smith")]
    [InlineData("dev-1", "dev-1")]
    [InlineData("john.doe", "johndoe-30f69670")]
    [InlineData("Alice", "alice-3bc51062")]
    [InlineData("jürgen", "jrgen-19b720a9")]
    [InlineData("root", "root-4813494d")]
    [InlineData("2fa-tester", "u2fa-tester-318b5c8e")]
    [InlineData("a.very.long.user.name.that.goes.on.and.on@example.com", "averylongusernamethatgo-25ca5993")]
    public void UsernameModeIdsAreUnchanged(string name, string expected)
    {
        var principal = Principal(new Claim("preferred_username", name), new Claim("sub", Uuid));

        Assert.Equal(expected, UserIdentity.ToUserId(name));
        Assert.Equal(expected, UserIdentity.Resolve(principal));
        // Id and account are that same string: nothing in the container changes.
        Assert.Equal(new SessionUser(expected, expected), UserIdentity.ResolveUser(principal, UserIdSource.Username));
    }

    [Fact]
    public void UsernameModeStillFallsBackToSubWhenTheTokenHasNoName()
    {
        var principal = Principal(new Claim("sub", Uuid));

        var user = UserIdentity.ResolveUser(principal, UserIdSource.Username);

        Assert.Equal("u3f2c9a1e-8b7d-4c6e-9f0-0dd559e6", user!.Id);
        Assert.Equal(user.Id, user.Account);
        Assert.Null(UserIdentity.ResolveUser(Principal(), UserIdSource.Username));
    }

    [Fact]
    public void ASubjectIdIsStableAndPinned()
    {
        // "u-" + the first 30 hex digits of sha256(sub).
        Assert.Equal("u-0dd559e63785fcabf16da9f8b8fa17", UserIdentity.SubjectId(Uuid));
        Assert.Equal(UserIdentity.SubjectId(Uuid), UserIdentity.SubjectId(Uuid));
    }

    [Theory]
    [InlineData(Uuid)]
    [InlineData("f:0b1c2d3e-aaaa-bbbb-cccc-000000000000:Alice.Smith")]
    [InlineData("auth0|5f7c8ec7c33c6c004bbafe82")]
    [InlineData("root")]
    [InlineData("a")]
    [InlineData("Ünïcødé sub with spaces / slashes \\ and \"quotes\"")]
    [InlineData("alice")]
    public void SubjectIdsAreValidNamesWhateverTheSubLooksLike(string sub)
    {
        var id = UserIdentity.SubjectId(sub);

        // 30 hex digits = 120 bits of the hash.
        Assert.Matches("^u-[0-9a-f]{30}$", id);
        Assert.Equal(32, id.Length);
        Assert.Matches(EngineName, id);
        Assert.Matches(LinuxUserName, id);
        Assert.Matches(EngineName, "axn-term-host-" + id);
        Assert.Matches(EngineName, "axn-term-home-" + id);
        // Never the raw value, never something the username mode would
        // hand to another account.
        Assert.NotEqual(sub, id);
        Assert.NotEqual(UserIdentity.ToUserId(sub), id);
    }

    [Fact]
    public void DistinctSubsGetDistinctIds()
    {
        var ids = new[] { Uuid, Uuid.ToUpperInvariant(), Uuid + " ", "alice", "Alice", "bob" }
            .Select(UserIdentity.SubjectId)
            .ToArray();

        Assert.Equal(ids.Length, ids.Distinct().Count());
    }

    [Theory]
    [InlineData("root")]
    [InlineData("daemon")]
    [InlineData("nobody")]
    [InlineData("ubuntu")]
    [InlineData("app")]
    [InlineData("sudo")]
    [InlineData("docker")]
    [InlineData("users")]
    public void SubModeNeverYieldsAReservedNameAsIdOrAccount(string reserved)
    {
        // The reserved name as the sub, as the user name, and as both.
        foreach (var principal in new[]
        {
            Principal(new Claim("sub", reserved)),
            Principal(new Claim("sub", Uuid), new Claim("preferred_username", reserved)),
            Principal(new Claim("sub", reserved), new Claim("preferred_username", reserved)),
        })
        {
            var user = UserIdentity.ResolveUser(principal, UserIdSource.Sub)!;

            Assert.NotEqual(reserved, user.Id);
            Assert.NotEqual(reserved, user.Account);
            Assert.Matches("^u-[0-9a-f]{30}$", user.Id);
            Assert.Matches(LinuxUserName, user.Account);
        }
    }

    [Fact]
    public void SubModeKeysOnTheSubjectAndKeepsTheNameForTheAccount()
    {
        var user = UserIdentity.ResolveUser(
            Principal(new Claim("sub", Uuid), new Claim("preferred_username", "alice")), UserIdSource.Sub);

        Assert.Equal(new SessionUser("u-0dd559e63785fcabf16da9f8b8fa17", "alice"), user);
    }

    [Fact]
    public void ARenamedAccountKeepsItsIdAndAReusedNameGetsANewOne()
    {
        var before = UserIdentity.ResolveUser(
            Principal(new Claim("sub", Uuid), new Claim("preferred_username", "alice")), UserIdSource.Sub)!;
        var renamed = UserIdentity.ResolveUser(
            Principal(new Claim("sub", Uuid), new Claim("preferred_username", "alice.smith")), UserIdSource.Sub)!;
        // Someone else is later given the freed name.
        var successor = UserIdentity.ResolveUser(
            Principal(new Claim("sub", "9d8c7b6a-0000-4000-8000-123456789abc"), new Claim("preferred_username", "alice")),
            UserIdSource.Sub)!;

        Assert.Equal(before.Id, renamed.Id);
        Assert.Equal(UserIdentity.ToUserId("alice.smith"), renamed.Account);
        Assert.NotEqual(before.Id, successor.Id);
        Assert.Equal("alice", successor.Account);

        // The default mode is what the setting exists to replace: there the
        // successor lands on the predecessor's id.
        Assert.Equal(
            UserIdentity.ResolveUser(Principal(new Claim("sub", Uuid), new Claim("preferred_username", "alice")), UserIdSource.Username),
            UserIdentity.ResolveUser(Principal(new Claim("sub", "9d8c7b6a-0000-4000-8000-123456789abc"), new Claim("preferred_username", "alice")), UserIdSource.Username));
    }

    [Fact]
    public void SubModeRejectsTokensWithoutASubject()
    {
        // No fallback to the user name — that is the claim this mode distrusts.
        Assert.Null(UserIdentity.ResolveUser(Principal(new Claim("preferred_username", "alice")), UserIdSource.Sub));
        Assert.Null(UserIdentity.ResolveUser(Principal(new Claim("sub", " "), new Claim("preferred_username", "alice")), UserIdSource.Sub));
        Assert.Null(UserIdentity.ResolveUser(Principal(), UserIdSource.Sub));
    }

    [Fact]
    public void SubModeReadsTheSubjectTheBearerHandlerMapped()
    {
        // JwtBearer's inbound claim mapping renames sub to NameIdentifier.
        var mapped = UserIdentity.ResolveUser(
            Principal(new Claim(ClaimTypes.NameIdentifier, Uuid), new Claim("preferred_username", "alice")), UserIdSource.Sub);

        Assert.Equal(UserIdentity.SubjectId(Uuid), mapped!.Id);
    }

    [Fact]
    public void WithoutAUserNameTheAccountIsTheId()
    {
        var user = UserIdentity.ResolveUser(Principal(new Claim("sub", Uuid)), UserIdSource.Sub)!;

        Assert.Equal(user.Id, user.Account);
        Assert.Matches(LinuxUserName, user.Account);
    }

    [Fact]
    public void AUserNameShapedLikeASubjectIdCannotClaimIt()
    {
        // In username mode this name would otherwise name the very volume
        // the account behind that sub gets after a switch to sub mode.
        var victim = UserIdentity.SubjectId(Uuid);

        var squatter = UserIdentity.ToUserId(victim);

        Assert.NotEqual(victim, squatter);
        Assert.DoesNotMatch("^u-[0-9a-f]{30}$", squatter);
        Assert.Matches(LinuxUserName, squatter);
        // Near misses are ordinary clean names and keep their id.
        Assert.Equal("u-0dd559e63785fcabf16da9f8b8fa1", UserIdentity.ToUserId("u-0dd559e63785fcabf16da9f8b8fa1"));
        Assert.Equal("v-0dd559e63785fcabf16da9f8b8fa17", UserIdentity.ToUserId("v-0dd559e63785fcabf16da9f8b8fa17"));
        Assert.Equal("u-0dd559e63785fcabf16da9f8b8fa1g", UserIdentity.ToUserId("u-0dd559e63785fcabf16da9f8b8fa1g"));
    }

    private static ClaimsPrincipal Principal(params Claim[] claims) =>
        new(new ClaimsIdentity(claims, "test", "preferred_username", "roles"));
}
