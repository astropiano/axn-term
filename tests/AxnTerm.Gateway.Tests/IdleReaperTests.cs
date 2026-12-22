using System.Text.Json;
using AxnTerm.Gateway;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace AxnTerm.Gateway.Tests;

public class IdleReaperTests
{
    private static readonly TimeSpan Timeout = TimeSpan.FromHours(1);
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(10);

    private sealed class Rig : IDisposable
    {
        private readonly ILoggerFactory _loggers;

        public Rig(TimeSpan idleTimeout)
        {
            _loggers = LoggerFactory.Create(b => b.AddProvider(new AuditJsonLoggerProvider(AuditOutput)));
            Registry = new ConnectionRegistry(Clock);
            Reaper = new IdleReaper(
                Containers, Registry, Locks, new AuditLog(_loggers, Clock), NullLogger<IdleReaper>.Instance, idleTimeout);
        }

        public FakeClock Clock { get; } = new();
        public FakeContainers Containers { get; } = new();
        public UserLocks Locks { get; } = new();
        public StringWriter AuditOutput { get; } = new();
        public ConnectionRegistry Registry { get; }
        public IdleReaper Reaper { get; }

        public void Dispose() => _loggers.Dispose();
    }

    /// <summary>An engine with running containers "host-&lt;user&gt;".</summary>
    private sealed class FakeContainers : ISessionHostContainers
    {
        private readonly object _lock = new();
        private readonly HashSet<string> _running = new();

        public List<string> Stopped { get; } = new();
        public HashSet<string> FailToStop { get; } = new();
        public Func<Task>? BeforeStop { get; set; }

        public void Run(params string[] users)
        {
            lock (_lock)
            {
                _running.UnionWith(users);
            }
        }

        public void Vanish(string user)
        {
            lock (_lock)
            {
                _running.Remove(user);
            }
        }

        public Task<IReadOnlyList<RunningSessionHost>> ListRunningAsync(CancellationToken cancellationToken)
        {
            lock (_lock)
            {
                return Task.FromResult<IReadOnlyList<RunningSessionHost>>(
                    _running.Order().Select(u => new RunningSessionHost(u, $"host-{u}")).ToArray());
            }
        }

        public async Task<bool> StopAsync(string containerName, CancellationToken cancellationToken)
        {
            if (BeforeStop is not null)
            {
                await BeforeStop();
            }
            if (FailToStop.Contains(containerName))
            {
                throw new InvalidOperationException("engine said no");
            }
            lock (_lock)
            {
                if (!_running.Remove(containerName["host-".Length..]))
                {
                    return false;
                }
                Stopped.Add(containerName);
                return true;
            }
        }
    }

    [Fact]
    public async Task StopsAContainerOnceItsUserHasBeenGoneForTheTimeout()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice");
        var connection = rig.Registry.Open("alice", "/ws");
        rig.Clock.Advance(TimeSpan.FromHours(5));
        rig.Registry.Close(connection);

        rig.Clock.Advance(Timeout - TimeSpan.FromSeconds(1));
        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Empty(rig.Containers.Stopped);

        rig.Clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(1, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-alice"], rig.Containers.Stopped);

        // Stopped containers are no longer listed: nothing left to do.
        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
    }

    [Fact]
    public async Task NeverStopsAContainerSomebodyIsConnectedTo()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice", "bob");
        var bob = rig.Registry.Open("bob", "/ws");
        rig.Registry.Close(bob);
        // Two connections; closing one of them changes nothing.
        var tasks = rig.Registry.Open("alice", "/tasks");
        rig.Registry.Open("alice", "/cloud");
        rig.Registry.Close(tasks);

        rig.Clock.Advance(TimeSpan.FromDays(30));

        Assert.Equal(1, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-bob"], rig.Containers.Stopped);
    }

    [Fact]
    public async Task AGatewayRestartIsNotAReasonToReap()
    {
        // Fresh registry, containers left running by the previous process.
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice", "bob");

        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
        rig.Clock.Advance(Timeout - TimeSpan.FromMinutes(1));
        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));

        // Bob comes back; Alice does not show up for a whole timeout.
        var bob = rig.Registry.Open("bob", "/ws");
        rig.Clock.Advance(TimeSpan.FromMinutes(1));

        Assert.Equal(1, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-alice"], rig.Containers.Stopped);
        rig.Registry.Close(bob);
    }

    [Fact]
    public async Task ZeroDisablesTheReaper()
    {
        using var rig = new Rig(TimeSpan.Zero);
        rig.Containers.Run("alice");
        rig.Clock.Advance(TimeSpan.FromDays(365));

        Assert.False(rig.Reaper.Enabled);
        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Empty(rig.Containers.Stopped);
    }

    [Fact]
    public async Task AConnectThatArrivesWhileTheReaperWaitsForTheLockWins()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice");
        rig.Clock.Advance(Timeout);

        // A connect is in EnsureSessionHostAsync: it registered, then took
        // the per-user lock. The sweep saw Alice idle just before that.
        var connecting = await rig.Locks.AcquireAsync("alice");
        var sweep = rig.Reaper.SweepAsync(CancellationToken.None);
        Assert.False(sweep.IsCompleted);
        var connection = rig.Registry.Open("alice", "/ws");
        connecting.Dispose();

        Assert.Equal(0, await sweep.WaitAsync(TestTimeout));
        Assert.Empty(rig.Containers.Stopped);
        rig.Registry.Close(connection);
    }

    [Fact]
    public async Task AConnectDuringTheStopWaitsForItAndThenStartsTheContainerAgain()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice");
        rig.Clock.Advance(Timeout);
        var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finishStop = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        rig.Containers.BeforeStop = () =>
        {
            stopping.SetResult();
            return finishStop.Task;
        };

        var sweep = rig.Reaper.SweepAsync(CancellationToken.None);
        await stopping.Task.WaitAsync(TestTimeout);

        // What a connect does: register, then ensure under the lock.
        var connection = rig.Registry.Open("alice", "/ws");
        var ensure = rig.Locks.AcquireAsync("alice");
        Assert.False(ensure.IsCompleted);

        finishStop.SetResult();
        Assert.Equal(1, await sweep.WaitAsync(TestTimeout));
        using (await ensure.WaitAsync(TestTimeout))
        {
            // Only now may the connect look at the container — it finds it
            // stopped and starts it; the stop can no longer hit it.
            Assert.Equal(["host-alice"], rig.Containers.Stopped);
            rig.Containers.Run("alice");
        }

        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-alice"], rig.Containers.Stopped);
        rig.Registry.Close(connection);
    }

    [Fact]
    public async Task AFailedStopDoesNotKeepTheOthersRunning()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice", "bob");
        rig.Containers.FailToStop.Add("host-alice");
        rig.Clock.Advance(Timeout);

        Assert.Equal(1, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-bob"], rig.Containers.Stopped);

        // Alice's is tried again on the next pass, and the lock was released.
        rig.Containers.FailToStop.Clear();
        Assert.Equal(1, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal(["host-bob", "host-alice"], rig.Containers.Stopped);
    }

    [Fact]
    public async Task AReapIsAudited()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice");
        rig.Clock.Advance(TimeSpan.FromMinutes(90));

        await rig.Reaper.SweepAsync(CancellationToken.None);

        var line = Assert.Single(rig.AuditOutput.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries));
        using var doc = JsonDocument.Parse(line);
        Assert.Equal("container.reaped", doc.RootElement.GetProperty("event").GetString());
        Assert.Equal("alice", doc.RootElement.GetProperty("userId").GetString());
        Assert.Equal("host-alice", doc.RootElement.GetProperty("container").GetString());
        Assert.Equal(5400, doc.RootElement.GetProperty("idleSeconds").GetInt64());
    }

    [Fact]
    public async Task AContainerThatWasAlreadyStoppedIsNotReportedAsReaped()
    {
        using var rig = new Rig(Timeout);
        rig.Containers.Run("alice");
        rig.Clock.Advance(Timeout);
        // Gone between the listing and the stop.
        rig.Containers.BeforeStop = () =>
        {
            rig.Containers.Vanish("alice");
            return Task.CompletedTask;
        };

        Assert.Equal(0, await rig.Reaper.SweepAsync(CancellationToken.None));
        Assert.Equal("", rig.AuditOutput.ToString());
    }

    [Theory]
    [InlineData(null, 1440)]
    [InlineData("", 1440)]
    [InlineData("  ", 1440)]
    [InlineData("0", 0)]
    [InlineData("30", 30)]
    [InlineData(" 10080 ", 10080)]
    public void ParsesTheIdleTimeoutInMinutes(string? raw, int minutes)
    {
        Assert.Equal(TimeSpan.FromMinutes(minutes), IdleReaper.ParseIdleTimeout(raw));
    }

    [Theory]
    [InlineData("-1")]
    [InlineData("1.5")]
    [InlineData("24h")]
    [InlineData("never")]
    public void RefusesAnIdleTimeoutItCannotRead(string raw)
    {
        Assert.Throws<InvalidOperationException>(() => IdleReaper.ParseIdleTimeout(raw));
    }

    [Theory]
    [InlineData(1, 30)]
    [InlineData(30, 180)]
    [InlineData(1440, 300)]
    public void SweepsOftenEnoughForTheTimeout(int timeoutMinutes, int intervalSeconds)
    {
        using var rig = new Rig(TimeSpan.FromMinutes(timeoutMinutes));

        Assert.Equal(TimeSpan.FromSeconds(intervalSeconds), rig.Reaper.SweepInterval);
    }

    [Fact]
    public async Task UserLocksAdmitOneHolderPerUser()
    {
        var locks = new UserLocks();
        var alice = await locks.AcquireAsync("alice");

        var second = locks.AcquireAsync("alice");
        using var bob = await locks.AcquireAsync("bob").WaitAsync(TestTimeout);
        Assert.False(second.IsCompleted);

        alice.Dispose();
        // Releasing twice must not let a third holder in.
        alice.Dispose();
        using var held = await second.WaitAsync(TestTimeout);
        Assert.False(locks.AcquireAsync("alice").IsCompleted);
    }
}
