using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace AxnTerm.SessionHost;

/// <summary>Sizes of a PTY's output fan-out (<see cref="PtyOutputHub"/>).</summary>
public sealed record PtyOutputOptions
{
    public static PtyOutputOptions Default { get; } = new();

    /// <summary>Most PTY output read into one batch before it is handed on.</summary>
    public int MaxBatchBytes { get; init; } = 64 * 1024;

    /// <summary>
    /// Output that follows the previous batch within this time is part of a
    /// burst, and a burst's batch may collect for this long before it is
    /// handed on. Output after a longer silence — a keystroke echo, a prompt
    /// — is never held: its batch ends as soon as the PTY has nothing more.
    /// </summary>
    public TimeSpan BurstWindow { get; init; } = TimeSpan.FromMilliseconds(2);

    /// <summary>Largest chunk handed to a subscriber at once — queued batches
    /// are joined up to this size, so a flood is a few large frames.</summary>
    public int MaxFrameBytes { get; init; } = 256 * 1024;

    /// <summary>Queued bytes at which a subscriber no longer counts as able
    /// to take output. The PTY is not read while that holds for every
    /// subscriber, so the producing program blocks.</summary>
    public int HighWaterBytes { get; init; } = 1024 * 1024;

    /// <summary>Hard bound of one subscriber's queue. It is only reached
    /// while another subscriber keeps the PTY running; the oldest output is
    /// then dropped for the one that fell behind.</summary>
    public int MaxQueueBytes { get; init; } = 4 * 1024 * 1024;
}

/// <summary>One subscriber's handle on a PTY's output; dispose to unsubscribe.</summary>
public interface IPtyOutputSubscription : IDisposable
{
    /// <summary>Stop delivering output to this subscriber. Output queues up
    /// (bounded, see <see cref="PtyOutputOptions"/>) until <see cref="Resume"/>.</summary>
    void Pause();

    /// <summary>Deliver again, starting with what queued up while paused.</summary>
    void Resume();
}

/// <summary>
/// A PTY's output fan-out. A PTY read hands each chunk to exactly one reader,
/// so the PTY has a single pump (started by the first subscriber) that feeds
/// the tail and every subscriber: the /ws socket and each Ramphastos session.
///
/// The pump joins whatever the PTY has ready into one batch (up to
/// <see cref="PtyOutputOptions.MaxBatchBytes"/>) and hands it on the moment
/// the PTY has nothing more, so a keystroke echo leaves at once. Only inside
/// a burst — output right on the heels of the previous batch — does a batch
/// collect for <see cref="PtyOutputOptions.BurstWindow"/>: a kernel PTY
/// hands out about 4 KB per read however much the program writes.
/// Every subscriber owns a queue and a delivery loop of its own: a slow or
/// paused subscriber never delays another one.
///
/// Flow control: the PTY is read while at least one subscriber can take
/// output (its queue is under the high-water mark). When none can, the pump
/// stops reading and the producing program blocks on its write, exactly as
/// on a real terminal. A subscriber that falls behind while another keeps
/// the PTY running loses its oldest queued output beyond
/// <see cref="PtyOutputOptions.MaxQueueBytes"/> and is told so in-band.
/// </summary>
internal sealed class PtyOutputHub
{
    /// <summary>Smallest room worth issuing a PTY read into.</summary>
    private const int MinReadBytes = 4096;

    private readonly PtySession _session;
    private readonly PtyOutputOptions _options;
    private readonly object _lock = new();
    private readonly List<Subscription> _subscribers = new();
    /// <summary>Released when a subscriber may be able to take output again
    /// (it took a frame, resumed, joined or left).</summary>
    private readonly SemaphoreSlim _flowChanged = new(0);
    private bool _pumpStarted;
    private bool _ended;
    private int? _exitCode;

    public PtyOutputHub(PtySession session, PtyOutputOptions options)
    {
        _session = session;
        _options = options;
    }

    public IPtyOutputSubscription Subscribe(Func<ReadOnlyMemory<byte>, ValueTask> onData, Action<int?> onEnd)
    {
        var subscription = new Subscription(this, onData, onEnd);
        bool ended;
        int? code;
        var start = false;
        lock (_lock)
        {
            ended = _ended;
            code = _exitCode;
            if (!ended)
            {
                _subscribers.Add(subscription);
                start = !_pumpStarted;
                _pumpStarted = true;
            }
        }

        if (ended)
        {
            subscription.Close();
            onEnd(code);
            return subscription;
        }

        _ = Task.Run(subscription.DeliverAsync);
        if (start)
        {
            _ = Task.Run(PumpAsync);
        }
        else
        {
            Wake(_flowChanged);
        }

        return subscription;
    }

    private async Task PumpAsync()
    {
        var reader = _session.Pty.ReaderStream;
        var buffer = new byte[Math.Max(_options.MaxBatchBytes, MinReadBytes)];
        // The batch being collected is buffer[start..end).
        var start = 0;
        var end = 0;
        // A read that had to wait: it carries over to the next batch.
        Task<int>? pending = null;
        long lastPublished = 0;
        var eof = false;
        while (!eof)
        {
            // A read that is already under way is not taken either while
            // nobody can accept output: its bytes wait in the buffer.
            await WaitForDemandAsync();
            if (pending is null && buffer.Length - end < MinReadBytes)
            {
                start = end = 0;
            }

            // The first read of a batch waits as long as the PTY is silent;
            // every further one only takes what is there (or, inside a
            // burst, arrives within the burst window).
            long batchDeadline = 0;
            while (true)
            {
                var first = end == start;
                int read;
                try
                {
                    if (pending is null)
                    {
                        var next = reader.ReadAsync(buffer.AsMemory(end));
                        if (next.IsCompleted)
                        {
                            read = next.GetAwaiter().GetResult();
                        }
                        else
                        {
                            pending = next.AsTask();
                            continue;
                        }
                    }
                    else
                    {
                        if (!first && !pending.IsCompleted)
                        {
                            var wait = Stopwatch.GetElapsedTime(Stopwatch.GetTimestamp(), batchDeadline);
                            if (wait <= TimeSpan.Zero
                                || await Task.WhenAny(pending, Task.Delay(wait)) != pending)
                            {
                                break;
                            }
                        }
                        read = await pending;
                        pending = null;
                    }
                }
                // On Linux the master read fails with EIO once the shell is
                // gone instead of returning 0 — that is EOF too.
                catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException)
                {
                    eof = true;
                    break;
                }
                if (read <= 0)
                {
                    eof = true;
                    break;
                }
                end += read;

                if (first)
                {
                    // Output right on the heels of the previous batch is a
                    // burst: this batch may collect for one burst window.
                    // After a silence (a keystroke echo, a prompt) there is
                    // no window at all and the batch ends with what the PTY
                    // has right now.
                    var now = Stopwatch.GetTimestamp();
                    var inBurst = lastPublished != 0
                        && Stopwatch.GetElapsedTime(lastPublished, now) < _options.BurstWindow;
                    batchDeadline = inBurst
                        ? now + (long)(_options.BurstWindow.TotalSeconds * Stopwatch.Frequency)
                        : now;
                }
                if (buffer.Length - end < MinReadBytes)
                {
                    break;
                }
            }

            if (end > start)
            {
                Publish(buffer.AsSpan(start, end - start));
                lastPublished = Stopwatch.GetTimestamp();
                start = end;
            }
        }

        int? exitCode = null;
        try
        {
            exitCode = _session.Pty.ExitCode;
        }
        catch { /* not exited yet / unavailable */ }

        Subscription[] remaining;
        lock (_lock)
        {
            _ended = true;
            _exitCode = exitCode;
            remaining = _subscribers.ToArray();
        }
        // Each delivery loop sends what it still holds, then reports the end.
        foreach (var subscription in remaining)
        {
            subscription.Wake();
        }
    }

    /// <summary>
    /// Returns once at least one subscriber can take output — or there is
    /// none, in which case the PTY keeps draining into the tail.
    /// </summary>
    private async Task WaitForDemandAsync()
    {
        while (true)
        {
            lock (_lock)
            {
                if (_subscribers.Count == 0)
                {
                    return;
                }
                foreach (var subscription in _subscribers)
                {
                    if (subscription.QueuedBytes < _options.HighWaterBytes)
                    {
                        return;
                    }
                }
            }
            await _flowChanged.WaitAsync();
        }
    }

    private void Publish(ReadOnlySpan<byte> data)
    {
        _session.AppendTail(data);
        // One copy shared by every subscriber's queue.
        var chunk = data.ToArray();
        lock (_lock)
        {
            foreach (var subscription in _subscribers)
            {
                subscription.Enqueue(chunk, _options.MaxQueueBytes);
            }
        }
    }

    /// <summary>A wake-up that is already pending is enough: waiters re-check their state.</summary>
    private static void Wake(SemaphoreSlim signal)
    {
        if (signal.CurrentCount == 0)
        {
            signal.Release();
        }
    }

    /// <summary>
    /// What a subscriber sees in place of output it lost. CAN aborts an escape
    /// sequence the gap may have cut in half, SGR 0 drops colours left open.
    /// </summary>
    internal static byte[] SkippedNotice(long bytes) => Encoding.UTF8.GetBytes(string.Create(
        CultureInfo.InvariantCulture,
        $"\u0018\u001b[0m\r\n\u001b[2m[axn-term: {Math.Max(1, bytes / 1024)} KB of output skipped — this viewer fell behind]\u001b[0m\r\n"));

    private sealed class Subscription(
        PtyOutputHub hub, Func<ReadOnlyMemory<byte>, ValueTask> onData, Action<int?> onEnd) : IPtyOutputSubscription
    {
        // Guarded by hub._lock.
        private readonly Queue<byte[]> _queue = new();
        private readonly SemaphoreSlim _wake = new(0);
        private long _dropped;
        private bool _paused;
        private bool _closed;

        /// <summary>Read under hub._lock.</summary>
        public int QueuedBytes { get; private set; }

        public void Wake() => PtyOutputHub.Wake(_wake);

        /// <summary>Called under hub._lock.</summary>
        public void Enqueue(byte[] chunk, int maxQueueBytes)
        {
            if (_closed)
            {
                return;
            }
            _queue.Enqueue(chunk);
            QueuedBytes += chunk.Length;
            while (QueuedBytes > maxQueueBytes && _queue.Count > 1)
            {
                var oldest = _queue.Dequeue();
                QueuedBytes -= oldest.Length;
                _dropped += oldest.Length;
            }
            Wake();
        }

        public async Task DeliverAsync()
        {
            while (true)
            {
                ReadOnlyMemory<byte> frame = default;
                var ended = false;
                int? exitCode = null;
                lock (hub._lock)
                {
                    if (_closed)
                    {
                        return;
                    }
                    // Once the shell is gone nothing more can pile up — the
                    // rest goes out even to a paused subscriber, so the exit
                    // is never held back by a pause nobody lifts.
                    if (_queue.Count > 0 && (!_paused || hub._ended))
                    {
                        frame = TakeFrame();
                    }
                    else if (hub._ended && _queue.Count == 0)
                    {
                        ended = true;
                        exitCode = hub._exitCode;
                        _closed = true;
                        hub._subscribers.Remove(this);
                    }
                }

                if (ended)
                {
                    try
                    {
                        onEnd(exitCode);
                    }
                    catch (Exception)
                    {
                        // one subscriber's teardown must not affect the others
                    }
                    return;
                }

                if (frame.IsEmpty)
                {
                    await _wake.WaitAsync();
                    continue;
                }

                PtyOutputHub.Wake(hub._flowChanged);
                try
                {
                    await onData(frame);
                }
                catch (Exception)
                {
                    // A subscriber that cannot take its output is dropped.
                    Dispose();
                    return;
                }
            }
        }

        /// <summary>Joins queued chunks up to the frame size (always at least one). Called under hub._lock.</summary>
        private ReadOnlyMemory<byte> TakeFrame()
        {
            var max = hub._options.MaxFrameBytes;
            var notice = _dropped > 0 ? SkippedNotice(_dropped) : null;
            _dropped = 0;
            var first = _queue.Dequeue();
            if (notice is null && (_queue.Count == 0 || first.Length + _queue.Peek().Length > max))
            {
                QueuedBytes -= first.Length;
                return first;
            }

            var size = first.Length;
            var chunks = new List<byte[]> { first };
            while (_queue.Count > 0 && size + _queue.Peek().Length <= max)
            {
                var next = _queue.Dequeue();
                size += next.Length;
                chunks.Add(next);
            }
            QueuedBytes -= size;

            var frame = new byte[(notice?.Length ?? 0) + size];
            var offset = 0;
            if (notice is not null)
            {
                notice.CopyTo(frame, 0);
                offset = notice.Length;
            }
            foreach (var chunk in chunks)
            {
                chunk.CopyTo(frame, offset);
                offset += chunk.Length;
            }
            return frame;
        }

        public void Pause()
        {
            lock (hub._lock)
            {
                _paused = true;
            }
        }

        public void Resume()
        {
            lock (hub._lock)
            {
                _paused = false;
            }
            Wake();
        }

        /// <summary>Marks a subscription that never joined (the output had already ended).</summary>
        public void Close()
        {
            lock (hub._lock)
            {
                _closed = true;
            }
        }

        public void Dispose()
        {
            lock (hub._lock)
            {
                _closed = true;
                _queue.Clear();
                QueuedBytes = 0;
                hub._subscribers.Remove(this);
            }
            Wake();
            // Its queue no longer counts: the pump may be waiting on it.
            PtyOutputHub.Wake(hub._flowChanged);
        }
    }
}
