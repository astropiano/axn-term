using System.Collections.Concurrent;

namespace AxnTerm.Gateway;

/// <summary>A running session-host container and the user it belongs to.</summary>
public sealed record RunningSessionHost(string UserId, string ContainerName);

/// <summary>What the idle reaper needs from the container engine.</summary>
public interface ISessionHostContainers
{
    /// <summary>This gateway's running session hosts.</summary>
    Task<IReadOnlyList<RunningSessionHost>> ListRunningAsync(CancellationToken cancellationToken);

    /// <summary>
    /// Stops (never removes) a session host; false when it was not running
    /// or is gone. The caller holds the user's lock from <see cref="UserLocks"/>.
    /// </summary>
    Task<bool> StopAsync(string containerName, CancellationToken cancellationToken);
}

/// <summary>
/// One lock per user around everything that changes that user's container:
/// spawn/start, recreate and reap. Entries are never removed — dropping a
/// semaphore somebody may still be waiting on would let two holders in;
/// the map is bounded by the number of accounts.
/// </summary>
public sealed class UserLocks
{
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _locks = new(StringComparer.Ordinal);

    public async Task<IDisposable> AcquireAsync(string userId, CancellationToken cancellationToken = default)
    {
        var gate = _locks.GetOrAdd(userId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellationToken);
        return new Releaser(gate);
    }

    private sealed class Releaser(SemaphoreSlim gate) : IDisposable
    {
        private int _released;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) == 0)
            {
                gate.Release();
            }
        }
    }
}

/// <summary>
/// Stops session-host containers nobody is connected to. A container is
/// reaped when its user has had no proxied connection for the idle timeout
/// (<see cref="ConnectionRegistry.IdleFor"/> — counted from gateway start
/// for users not seen since). Stopping kills the user's processes but keeps
/// the container and its volumes; the next connect starts it again.
/// </summary>
public sealed class IdleReaper
{
    /// <summary>Env var: idle minutes before a session host is stopped; 0 disables.</summary>
    public const string TimeoutSetting = "SESSION_HOST_IDLE_TIMEOUT_MINUTES";

    /// <summary>24 h: long enough for an overnight job in a closed browser tab.</summary>
    public static readonly TimeSpan DefaultIdleTimeout = TimeSpan.FromHours(24);

    private readonly ISessionHostContainers _containers;
    private readonly ConnectionRegistry _registry;
    private readonly UserLocks _locks;
    private readonly AuditLog _audit;
    private readonly ILogger<IdleReaper> _logger;

    public IdleReaper(
        ISessionHostContainers containers,
        ConnectionRegistry registry,
        UserLocks locks,
        AuditLog audit,
        ILogger<IdleReaper> logger,
        TimeSpan idleTimeout)
    {
        _containers = containers;
        _registry = registry;
        _locks = locks;
        _audit = audit;
        _logger = logger;
        IdleTimeout = idleTimeout;
    }

    public TimeSpan IdleTimeout { get; }

    public bool Enabled => IdleTimeout > TimeSpan.Zero;

    /// <summary>How often to look: a tenth of the timeout, between 30 s and 5 min.</summary>
    public TimeSpan SweepInterval => TimeSpan.FromSeconds(
        Math.Clamp(IdleTimeout.TotalSeconds / 10, 30, 300));

    /// <summary>
    /// SESSION_HOST_IDLE_TIMEOUT_MINUTES: whole minutes, default 1440,
    /// "0" disables the reaper. Anything else refuses to start.
    /// </summary>
    public static TimeSpan ParseIdleTimeout(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return DefaultIdleTimeout;
        }
        // Upper bound (10 years) only keeps the TimeSpan arithmetic sane.
        if (!int.TryParse(raw.Trim(), out var minutes) || minutes < 0 || minutes > 5_256_000)
        {
            throw new InvalidOperationException(
                $"{TimeoutSetting} must be a whole number of minutes (0 disables the idle reaper)");
        }
        return TimeSpan.FromMinutes(minutes);
    }

    /// <summary>True when a user idle for <paramref name="idle"/> (null = connected) is due.</summary>
    public bool IsDue(TimeSpan? idle) => Enabled && idle is { } value && value >= IdleTimeout;

    /// <summary>One pass over the running session hosts; returns how many were stopped.</summary>
    public async Task<int> SweepAsync(CancellationToken cancellationToken)
    {
        if (!Enabled)
        {
            return 0;
        }

        var reaped = 0;
        foreach (var host in await _containers.ListRunningAsync(cancellationToken))
        {
            if (!IsDue(_registry.IdleFor(host.UserId)))
            {
                continue;
            }

            // The same lock a connect holds while it ensures its container.
            // Connections register BEFORE taking it, so the second check
            // below sees every connect that is running or queued: either we
            // skip, or the connect waits for the stop and starts the
            // container again.
            using (await _locks.AcquireAsync(host.UserId, cancellationToken))
            {
                var idle = _registry.IdleFor(host.UserId);
                if (!IsDue(idle))
                {
                    continue;
                }

                bool stopped;
                try
                {
                    stopped = await _containers.StopAsync(host.ContainerName, cancellationToken);
                }
                catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
                {
                    _logger.LogWarning(ex, "Could not stop idle session host {ContainerName}", host.ContainerName);
                    continue;
                }

                if (stopped)
                {
                    reaped++;
                    _logger.LogInformation(
                        "Stopped session host {ContainerName}: no connection for {Idle}", host.ContainerName, idle);
                    _audit.Write(new AuditEvent(AuditLog.ContainerReaped)
                    {
                        UserId = host.UserId,
                        Container = host.ContainerName,
                        IdleSeconds = (long)idle!.Value.TotalSeconds,
                    });
                }
            }
        }

        return reaped;
    }
}

/// <summary>Runs <see cref="IdleReaper.SweepAsync"/> on a timer.</summary>
public sealed class IdleReaperService(IdleReaper reaper, ILogger<IdleReaperService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!reaper.Enabled)
        {
            logger.LogInformation("Idle reaper disabled ({Setting}=0)", IdleReaper.TimeoutSetting);
            return;
        }

        logger.LogInformation(
            "Idle reaper: session hosts stop after {IdleTimeout} without a connection (checked every {Interval})",
            reaper.IdleTimeout, reaper.SweepInterval);
        using var timer = new PeriodicTimer(reaper.SweepInterval);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                try
                {
                    await reaper.SweepAsync(stoppingToken);
                }
                catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
                {
                    // Engine unreachable, timed out, proxy refused, … — try
                    // again next tick.
                    logger.LogWarning("Idle reaper sweep failed: {Error}", ex.Message);
                }
            }
        }
        catch (OperationCanceledException)
        {
            // shutting down
        }
    }
}
