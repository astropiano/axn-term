using System.Text.Json;
using System.Text.Json.Nodes;
using AxnTerm.Gateway;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace AxnTerm.Gateway.Tests;

public sealed class UserCapabilitiesTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "axn-caps-" + Guid.NewGuid().ToString("N"));

    public UserCapabilitiesTests() => Directory.CreateDirectory(_root);

    public void Dispose()
    {
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch
        {
            // best effort
        }
    }

    private string StateDir => Path.Combine(_root, "state");

    private string StateFile => Path.Combine(StateDir, UserCapabilities.FileName);

    [Fact]
    public void AGrantSurvivesARestart()
    {
        var caps = new UserCapabilities(StateDir);
        Assert.False(caps.NixManaged("alice"));

        caps.SetNixManaged("alice", true);

        Assert.True(caps.NixManaged("alice"));
        // A new instance is what the gateway has after a restart.
        var restarted = new UserCapabilities(StateDir);
        Assert.True(restarted.NixManaged("alice"));
        Assert.False(restarted.NixManaged("bob"));
        Assert.True(restarted.Get("alice")["nixManaged"]!.GetValue<bool>());

        restarted.SetNixManaged("alice", false);
        Assert.False(new UserCapabilities(StateDir).NixManaged("alice"));
    }

    [Fact]
    public void TheFileIsReplacedInOnePieceAndNoTempFileStays()
    {
        var caps = new UserCapabilities(StateDir);
        caps.SetNixManaged("alice", true);
        caps.SetNixManaged("bob", true);
        caps.SetNixManaged("alice", false);

        // Only the state file: every temp file was renamed into place.
        Assert.Equal([UserCapabilities.FileName], Directory.GetFileSystemEntries(StateDir).Select(Path.GetFileName));
        Assert.Equal(StateFile, caps.FilePath);
        using var doc = JsonDocument.Parse(File.ReadAllText(StateFile));
        var users = doc.RootElement.GetProperty("users");
        Assert.False(users.GetProperty("alice").GetProperty("nixManaged").GetBoolean());
        Assert.True(users.GetProperty("bob").GetProperty("nixManaged").GetBoolean());
    }

    [Fact]
    public void AnExistingFileIsKeptWhenTheNewOneCannotBeWritten()
    {
        var caps = new UserCapabilities(StateDir);
        caps.SetNixManaged("alice", true);
        var before = File.ReadAllText(StateFile);

        // The state dir disappears under the gateway and its place is taken
        // by a file: no temp file can be created (also not by root).
        var moved = StateDir + ".moved";
        Directory.Move(StateDir, moved);
        File.WriteAllText(StateDir, "not a directory");

        Assert.Throws<CapabilityStoreException>(() => caps.SetNixManaged("bob", true));

        // The previous file was never opened for writing.
        Assert.Equal(before, File.ReadAllText(Path.Combine(moved, UserCapabilities.FileName)));
        Assert.Equal([UserCapabilities.FileName], Directory.GetFileSystemEntries(moved).Select(Path.GetFileName));
    }

    [Fact]
    public void AFailedSaveThrowsLogsAndChangesNothing()
    {
        // A read-only root fs without a writable mount, as in production
        // before the fix: here the state dir's parent is a regular file.
        var blocker = Path.Combine(_root, "blocker");
        File.WriteAllText(blocker, "");
        var log = new RecordingLogger<UserCapabilities>();
        var caps = new UserCapabilities(Path.Combine(blocker, "state"), log);

        var error = Assert.Throws<CapabilityStoreException>(() => caps.SetNixManaged("alice", true));

        Assert.Contains(UserCapabilities.FileName, error.Message);
        Assert.NotNull(error.InnerException);
        // Not granted in memory either: the response and a later spawn agree
        // with what a restart would find.
        Assert.False(caps.NixManaged("alice"));
        Assert.Empty(caps.Get("alice"));
        Assert.Empty(caps.All());
        var entry = Assert.Single(log.Entries);
        Assert.Equal(LogLevel.Error, entry.Level);
        Assert.Contains("Could not save user capabilities", entry.Message);
    }

    [Fact]
    public void ATargetThatCannotBeReplacedLeavesNoTempFileBehind()
    {
        // The rename is the step that fails: a directory sits where the
        // file belongs.
        Directory.CreateDirectory(StateFile);
        var caps = new UserCapabilities(StateDir);

        Assert.Throws<CapabilityStoreException>(() => caps.SetNixManaged("alice", true));

        Assert.False(caps.NixManaged("alice"));
        Assert.Equal([UserCapabilities.FileName], Directory.GetFileSystemEntries(StateDir).Select(Path.GetFileName));
    }

    [Fact]
    public void ACorruptFileStartsEmptyWithAWarningAndIsReplacedByTheNextSave()
    {
        Directory.CreateDirectory(StateDir);
        File.WriteAllText(StateFile, "{ \"users\": { \"alice\": ");
        var log = new RecordingLogger<UserCapabilities>();

        var caps = new UserCapabilities(StateDir, log);

        Assert.False(caps.NixManaged("alice"));
        Assert.Equal(LogLevel.Warning, Assert.Single(log.Entries).Level);
        caps.SetNixManaged("bob", true);
        Assert.True(new UserCapabilities(StateDir).NixManaged("bob"));
    }

    [Fact]
    public void AValueThatIsNotABooleanIsNotAGrant()
    {
        Directory.CreateDirectory(StateDir);
        File.WriteAllText(StateFile, """{"users":{"alice":{"nixManaged":"yes"},"bob":{"nixManaged":true}}}""");

        var caps = new UserCapabilities(StateDir);

        Assert.False(caps.NixManaged("alice"));
        Assert.True(caps.NixManaged("bob"));
    }

    [Fact]
    public async Task ReadsAndWritesFromManyThreadsEndInOneConsistentFile()
    {
        var caps = new UserCapabilities(StateDir);
        var users = Enumerable.Range(0, 40).Select(i => $"user{i}").ToArray();

        await Task.WhenAll(users.Select(user => Task.Run(() =>
        {
            caps.SetNixManaged(user, true);
            // Reads take the same lock: never a half-updated map.
            Assert.True(caps.NixManaged(user));
            _ = caps.All();
        })));

        var restarted = new UserCapabilities(StateDir);
        Assert.All(users, user => Assert.True(restarted.NixManaged(user)));
        Assert.Equal([UserCapabilities.FileName], Directory.GetFileSystemEntries(StateDir).Select(Path.GetFileName));
    }

    [Fact]
    public void TheGatewayKeepsItsStateInTheDiscoveryStateDir()
    {
        // Both compose stacks: a volume at Discovery__StateDir, and an
        // AXN_STATE_DIR that only exists inside session hosts.
        Assert.Equal("/var/lib/axn-term-gateway", UserCapabilities.StateDir(Config(
            ("Discovery:StateDir", "/var/lib/axn-term-gateway"), ("AXN_STATE_DIR", "/srv/users/.axn-term"))));
        Assert.Equal("/srv/state", UserCapabilities.StateDir(Config(("AXN_STATE_DIR", "/srv/state"))));
        Assert.Equal("/tmp/axn-term", UserCapabilities.StateDir(Config()));
    }

    [Fact]
    public void ThePutAnswersWithTheStoredValueAndAuditsTheChange()
    {
        var output = new StringWriter();
        using var loggers = LoggerFactory.Create(b => b.AddProvider(new AuditJsonLoggerProvider(output)));
        var caps = new UserCapabilities(StateDir);

        var result = CapabilityEndpoints.Put(
            "alice", new JsonObject { ["nixManaged"] = true }, caps, new AuditLog(loggers, new FakeClock()),
            new AuditActor("admin-sub", "root-admin", "203.0.113.7"));

        Assert.Equal(StatusCodes.Status200OK, ((IStatusCodeHttpResult)result).StatusCode ?? StatusCodes.Status200OK);
        Assert.True(caps.NixManaged("alice"));
        using var audit = JsonDocument.Parse(output.ToString());
        Assert.Equal("admin.capabilities.changed", audit.RootElement.GetProperty("event").GetString());
        Assert.Equal("alice", audit.RootElement.GetProperty("target").GetString());
        Assert.Equal("nixManaged=true", audit.RootElement.GetProperty("detail").GetString());
        Assert.Equal("admin-sub", audit.RootElement.GetProperty("sub").GetString());
    }

    [Fact]
    public void AFailedSaveAnswers500AndAuditsNothing()
    {
        var blocker = Path.Combine(_root, "blocker");
        File.WriteAllText(blocker, "");
        var output = new StringWriter();
        using var loggers = LoggerFactory.Create(b => b.AddProvider(new AuditJsonLoggerProvider(output)));
        var caps = new UserCapabilities(Path.Combine(blocker, "state"));

        var result = CapabilityEndpoints.Put(
            "alice", new JsonObject { ["nixManaged"] = true }, caps, new AuditLog(loggers, new FakeClock()),
            new AuditActor("admin-sub", "root-admin", "203.0.113.7"));

        Assert.Equal(StatusCodes.Status500InternalServerError, ((IStatusCodeHttpResult)result).StatusCode);
        Assert.False(caps.NixManaged("alice"));
        // Nothing changed, so there is no "changed" event.
        Assert.Equal("", output.ToString());
    }

    private static IConfiguration Config(params (string Key, string Value)[] values) =>
        new ConfigurationBuilder()
            .AddInMemoryCollection(values.Select(v => new KeyValuePair<string, string?>(v.Key, v.Value)))
            .Build();

    private sealed class RecordingLogger<T> : ILogger<T>
    {
        public List<(LogLevel Level, string Message)> Entries { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter) =>
            Entries.Add((logLevel, formatter(state, exception)));
    }
}
