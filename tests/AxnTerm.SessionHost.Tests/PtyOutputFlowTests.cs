using System.Text;
using System.Threading.Channels;
using AxnTerm.SessionHost;
using Porta.Pty;

namespace AxnTerm.SessionHost.Tests;

/// <summary>Batching, per-subscriber queues and pause/resume of the PTY output fan-out.</summary>
public sealed class PtyOutputFlowTests
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(20);
    /// <summary>Long enough for a frame that was going to arrive to have arrived.</summary>
    private static readonly TimeSpan Settle = TimeSpan.FromMilliseconds(200);

    private static readonly PtyOutputOptions Small = new()
    {
        MaxBatchBytes = 16 * 1024,
        MaxFrameBytes = 64 * 1024,
        HighWaterBytes = 64 * 1024,
        MaxQueueBytes = 256 * 1024,
        // One batch per scripted push unless a test asks for a window.
        BurstWindow = TimeSpan.Zero,
    };

    [Fact]
    public async Task AFloodArrivesAsAFewLargeFrames()
    {
        const int total = 1024 * 1024;
        // The PTY hands out 1 KB per read: 1024 reads.
        var stream = new PatternStream(total, readSize: 1024);
        var session = NewSession(stream, PtyOutputOptions.Default);

        var viewer = new Viewer(session);
        stream.Open();
        await viewer.Ended.WaitAsync(Timeout);

        Assert.Equal(1024, stream.Reads);
        Assert.Equal(total, viewer.Length);
        Assert.True(PatternStream.IsContinuous(viewer.Bytes()));
        Assert.InRange(viewer.FrameSizes.Count, 1, 20);
        Assert.All(viewer.FrameSizes, size => Assert.InRange(size, 1, PtyOutputOptions.Default.MaxFrameBytes));
    }

    [Fact]
    public async Task ASmallWriteGoesOutAtOnce()
    {
        var stream = new ScriptedStream();
        var session = NewSession(stream, PtyOutputOptions.Default);
        var viewer = new Viewer(session);

        // The PTY stays open and silent after each write: nothing may wait
        // for more output or for a timer.
        stream.Push("x");
        Assert.Equal("x", await viewer.NextFrameAsync());
        stream.Push("y");
        Assert.Equal("y", await viewer.NextFrameAsync());
    }

    [Fact]
    public async Task OutputAfterASilenceIsNotHeldForTheBurstWindow()
    {
        var window = TimeSpan.FromSeconds(10);
        var stream = new ScriptedStream();
        var session = NewSession(stream, Small with { BurstWindow = window });
        var viewer = new Viewer(session);

        // Nothing preceded it: a keystroke echo is not part of a burst.
        var clock = System.Diagnostics.Stopwatch.StartNew();
        stream.Push("echo");
        Assert.Equal("echo", await viewer.NextFrameAsync());
        Assert.True(clock.Elapsed < window / 2, $"the first output waited {clock.Elapsed}");
    }

    [Fact]
    public async Task ABurstThatTricklesInIsCollectedIntoOneFrame()
    {
        // A kernel PTY hands out a few KB per read, each a moment after the
        // last: within a burst those reads are joined.
        var stream = new ScriptedStream();
        var session = NewSession(stream, Small with { BurstWindow = TimeSpan.FromSeconds(1) });
        var viewer = new Viewer(session);

        stream.Push("first ");
        Assert.Equal("first ", await viewer.NextFrameAsync());
        foreach (var chunk in new[] { "b", "u", "r", "s", "t" })
        {
            stream.Push(chunk);
            await stream.IdleAsync();
        }

        Assert.Equal("burst", await viewer.NextFrameAsync());
    }

    [Fact]
    public async Task OutputQueuedBehindASlowSendLeavesAsOneFrame()
    {
        var stream = new ScriptedStream();
        var session = NewSession(stream, Small);
        var viewer = new Viewer(session) { Gate = new TaskCompletionSource() };

        stream.Push("a");
        await viewer.Entered.WaitAsync(Timeout);
        foreach (var chunk in new[] { "b", "c", "d" })
        {
            stream.Push(chunk);
            await stream.IdleAsync();
        }
        await Task.Delay(Settle);
        viewer.Gate.SetResult();

        Assert.Equal("a", await viewer.NextFrameAsync());
        Assert.Equal("bcd", await viewer.NextFrameAsync());
    }

    [Fact]
    public async Task PauseStopsDeliveryAndResumeContinuesWithoutLossOrReordering()
    {
        var stream = new ScriptedStream();
        var session = NewSession(stream, Small);
        var viewer = new Viewer(session);

        stream.Push("one ");
        Assert.Equal("one ", await viewer.NextFrameAsync());

        viewer.Subscription.Pause();
        stream.Push("two ");
        await stream.IdleAsync();
        stream.Push("three ");
        await stream.IdleAsync();
        await Task.Delay(Settle);
        Assert.Equal("one ", viewer.Text());

        viewer.Subscription.Resume();
        Assert.Equal("two three ", await viewer.NextFrameAsync());
        stream.Push("four");
        Assert.Equal("four", await viewer.NextFrameAsync());
        Assert.Equal("one two three four", viewer.Text());
    }

    [Fact]
    public async Task ThePtyIsNotReadWhileItsOnlySubscriberIsPaused()
    {
        const int total = 4 * 1024 * 1024;
        var stream = new PatternStream(total, readSize: 4096);
        var session = NewSession(stream, Small);
        var viewer = new Viewer(session);
        viewer.Subscription.Pause();

        stream.Open();
        await stream.StalledAsync(Settle);

        // Back-pressure: the queue fills to the high-water mark and the PTY
        // is left alone — the producing program blocks instead of this
        // process buffering its output.
        Assert.InRange(stream.BytesRead, Small.HighWaterBytes, Small.HighWaterBytes + 2 * Small.MaxBatchBytes);
        Assert.Equal(0, viewer.Length);

        viewer.Subscription.Resume();
        await viewer.Ended.WaitAsync(Timeout);
        Assert.Equal(total, viewer.Length);
        Assert.True(PatternStream.IsContinuous(viewer.Bytes()));
    }

    [Fact]
    public async Task ASlowSubscriberDoesNotBlockAFastOneAndSkipsWhatItCouldNotKeep()
    {
        const int total = 2 * 1024 * 1024;
        var stream = new PatternStream(total, readSize: 4096);
        var session = NewSession(stream, Small);
        var slow = new Viewer(session) { Gate = new TaskCompletionSource() };
        var fast = new Viewer(session);

        stream.Open();
        // The fast one gets everything, to the end, while the slow one is
        // still stuck in its first send.
        await fast.Ended.WaitAsync(Timeout);
        Assert.Equal(total, fast.Length);
        Assert.True(PatternStream.IsContinuous(fast.Bytes()));
        Assert.False(slow.Ended.IsCompleted);
        Assert.InRange(slow.FrameSizes.Count, 0, 1);

        slow.Gate.SetResult();
        await slow.Ended.WaitAsync(Timeout);

        // Overflow policy: the oldest queued output is dropped, the newest
        // kept, and the gap is announced in-band.
        var notice = Encoding.UTF8.GetBytes("KB of output skipped");
        var bytes = slow.Bytes();
        var at = bytes.AsSpan().IndexOf(notice);
        Assert.True(at >= 0, "the slow subscriber is told that output was skipped");
        var afterNotice = bytes.AsSpan(bytes.AsSpan(at).IndexOf("\r\n"u8) + at + 2).ToArray();
        Assert.InRange(afterNotice.Length, 1, Small.MaxQueueBytes);
        Assert.True(PatternStream.IsContinuous(afterNotice, startAt: total - afterNotice.Length),
            "what is kept is the newest output, unbroken up to the end");
        Assert.True(slow.Length < total);
    }

    [Fact]
    public async Task APauseDoesNotHoldBackTheExit()
    {
        var stream = new ScriptedStream();
        var session = NewSession(stream, Small);
        var viewer = new Viewer(session);
        viewer.Subscription.Pause();

        stream.Push("bye");
        stream.End();

        await viewer.Ended.WaitAsync(Timeout);
        Assert.Equal("bye", viewer.Text());
    }

    [Fact]
    public async Task DisposingAStalledSubscriberLetsThePtyRunAgain()
    {
        const int total = 1024 * 1024;
        var stream = new PatternStream(total, readSize: 4096);
        var session = NewSession(stream, Small);
        var viewer = new Viewer(session);
        viewer.Subscription.Pause();
        stream.Open();
        await stream.StalledAsync(Settle);
        Assert.True(stream.BytesRead < total);

        viewer.Subscription.Dispose();

        await stream.Drained.WaitAsync(Timeout);
        Assert.Equal(0, viewer.Length);
        Assert.False(viewer.Ended.IsCompleted);
    }

    [Fact]
    public async Task ASecondSubscriberReleasesAPtyStalledByAPausedOne()
    {
        const int total = 1024 * 1024;
        var stream = new PatternStream(total, readSize: 4096);
        var session = NewSession(stream, Small);
        var paused = new Viewer(session);
        paused.Subscription.Pause();
        stream.Open();
        await stream.StalledAsync(Settle);
        var missed = (int)stream.BytesRead;

        // One paused viewer must not stall another: the newcomer sees the
        // output from where it joined, to the end.
        var live = new Viewer(session);
        await live.Ended.WaitAsync(Timeout);

        Assert.Equal(total - missed, live.Length);
        Assert.True(PatternStream.IsContinuous(live.Bytes(), startAt: missed));
    }

    private static PtySession NewSession(Stream reader, PtyOutputOptions options) =>
        new() { Id = "fake", Pty = new FakePty(reader), StateFile = "/nonexistent", Cwd = "/", OutputOptions = options };

    /// <summary>A subscriber that records its frames; <see cref="Gate"/> holds every send until completed.</summary>
    private sealed class Viewer
    {
        private readonly MemoryStream _bytes = new();
        private readonly Channel<string> _frames = Channel.CreateUnbounded<string>();
        private readonly TaskCompletionSource _entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _ended = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Viewer(PtySession session)
        {
            Subscription = session.SubscribeOutput(
                async data =>
                {
                    _entered.TrySetResult();
                    if (Gate is { } gate)
                    {
                        await gate.Task;
                    }
                    lock (_bytes)
                    {
                        _bytes.Write(data.Span);
                        FrameSizes.Add(data.Length);
                    }
                    _frames.Writer.TryWrite(Encoding.UTF8.GetString(data.Span));
                },
                _ => _ended.TrySetResult());
        }

        public IPtyOutputSubscription Subscription { get; }
        public TaskCompletionSource? Gate { get; init; }
        public List<int> FrameSizes { get; } = new();
        public Task Entered => _entered.Task;
        public Task Ended => _ended.Task;

        public int Length
        {
            get { lock (_bytes) return (int)_bytes.Length; }
        }

        public byte[] Bytes()
        {
            lock (_bytes) return _bytes.ToArray();
        }

        public string Text() => Encoding.UTF8.GetString(Bytes());

        public async Task<string> NextFrameAsync() => await _frames.Reader.ReadAsync().AsTask().WaitAsync(Timeout);
    }

    /// <summary>
    /// A PTY whose output the test writes: a read returns at once while a
    /// pushed chunk is left and waits otherwise, like a non-blocking PTY read.
    /// </summary>
    private sealed class ScriptedStream : TestStream
    {
        private readonly Channel<byte[]> _chunks = Channel.CreateUnbounded<byte[]>();
        private byte[]? _current;
        private int _offset;
        private volatile bool _waiting;
        private int _pushed;
        private int _taken;

        public void Push(string text)
        {
            Interlocked.Increment(ref _pushed);
            _chunks.Writer.TryWrite(Encoding.UTF8.GetBytes(text));
        }

        public void End() => _chunks.Writer.TryComplete();

        /// <summary>Completes once everything pushed was read and the reader waits for more.</summary>
        public async Task IdleAsync()
        {
            var deadline = DateTime.UtcNow + Timeout;
            while (!_waiting || Volatile.Read(ref _taken) != Volatile.Read(ref _pushed))
            {
                Assert.True(DateTime.UtcNow < deadline, "the pump never came back for more output");
                await Task.Delay(5);
            }
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (_current is null && !_chunks.Reader.TryRead(out _current))
            {
                return new ValueTask<int>(WaitAndReadAsync(buffer));
            }
            return new ValueTask<int>(Take(buffer));
        }

        private async Task<int> WaitAndReadAsync(Memory<byte> buffer)
        {
            _waiting = true;
            var more = await _chunks.Reader.WaitToReadAsync() && _chunks.Reader.TryRead(out _current);
            _waiting = false;
            if (!more)
            {
                // A Linux PTY master fails with EIO once the shell is gone.
                throw new IOException("Input/output error");
            }
            return Take(buffer);
        }

        private int Take(Memory<byte> buffer)
        {
            var count = Math.Min(buffer.Length, _current!.Length - _offset);
            _current.AsMemory(_offset, count).CopyTo(buffer);
            _offset += count;
            if (_offset == _current.Length)
            {
                _current = null;
                _offset = 0;
                Interlocked.Increment(ref _taken);
            }
            return count;
        }
    }

    /// <summary>
    /// A program flooding the PTY: <c>total</c> bytes of a counting pattern,
    /// always ready, <c>readSize</c> per read, then EIO.
    /// </summary>
    private sealed class PatternStream(int total, int readSize) : TestStream
    {
        private readonly TaskCompletionSource _open = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _drained = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private long _read;
        private int _reads;

        public long BytesRead => Interlocked.Read(ref _read);
        public int Reads => Volatile.Read(ref _reads);
        public Task Drained => _drained.Task;

        public void Open() => _open.TrySetResult();

        /// <summary>Completes once nothing was read for <paramref name="quiet"/>.</summary>
        public async Task StalledAsync(TimeSpan quiet)
        {
            var deadline = DateTime.UtcNow + Timeout;
            while (true)
            {
                var before = BytesRead;
                await Task.Delay(quiet);
                if (before > 0 && BytesRead == before)
                {
                    return;
                }
                Assert.True(DateTime.UtcNow < deadline, "the PTY was read without pause");
            }
        }

        public static bool IsContinuous(ReadOnlySpan<byte> data, int startAt = 0)
        {
            for (var i = 0; i < data.Length; i++)
            {
                if (data[i] != (byte)((startAt + i) % 251))
                {
                    return false;
                }
            }
            return true;
        }

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_open.Task.IsCompleted)
            {
                return new ValueTask<int>(WaitAndReadAsync(buffer));
            }
            return new ValueTask<int>(Take(buffer));
        }

        private async Task<int> WaitAndReadAsync(Memory<byte> buffer)
        {
            await _open.Task;
            return Take(buffer);
        }

        private int Take(Memory<byte> buffer)
        {
            var position = (int)_read;
            var count = Math.Min(Math.Min(buffer.Length, readSize), total - position);
            if (count == 0)
            {
                _drained.TrySetResult();
                throw new IOException("Input/output error");
            }
            var span = buffer.Span;
            for (var i = 0; i < count; i++)
            {
                span[i] = (byte)((position + i) % 251);
            }
            Interlocked.Add(ref _read, count);
            Interlocked.Increment(ref _reads);
            return count;
        }
    }

    private abstract class TestStream : Stream
    {
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private sealed class FakePty(Stream reader) : IPtyConnection
    {
        public Stream ReaderStream => reader;
        public Stream WriterStream => Stream.Null;
        public int Pid => 0;
        public int ExitCode => 0;
        public event EventHandler<PtyExitedEventArgs>? ProcessExited { add { } remove { } }
        public void Kill() { }
        public void Resize(int cols, int rows) { }
        public bool WaitForExit(int milliseconds) => true;
        public void Dispose() { }
    }
}
