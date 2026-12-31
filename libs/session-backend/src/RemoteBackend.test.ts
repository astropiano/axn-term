import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const connectMock = vi.fn();
// Behaves like the real RamphastosStream: a local close() does not fire
// onClose (only a server close does), and a transport drop closes nothing.
class FakeStream {
  closed = false;
  writes: (Uint8Array | string)[] = [];
  private closeCb?: (r?: string) => void;
  private dataCb?: (d: Uint8Array) => void;
  constructor(public name: string, public streamId = 0) {}
  onData(cb: (d: Uint8Array) => void) {
    this.dataCb = cb;
    return this;
  }
  onClose(cb: (r?: string) => void) {
    this.closeCb = cb;
    return this;
  }
  write(d: Uint8Array | string) {
    if (this.closed) return;
    this.writes.push(d);
  }
  close() {
    this.closed = true;
  }
  /** Server → client frame. */
  emit(text: string) {
    this.dataCb?.(new TextEncoder().encode(text));
  }
  /** Server-initiated close. */
  serverClose(r?: string) {
    this.closed = true;
    this.closeCb?.(r);
  }
}
vi.mock('ramphastos-client', () => ({
  RamphastosSession: { connect: connectMock },
  RamphastosStream: FakeStream,
  RamphastosError: class extends Error {
    body: { code: string; message: string; fatal?: boolean };
    constructor(body: { code: string; message: string; fatal?: boolean }) {
      super(body.message);
      this.body = body;
    }
  },
}));

const listSessionsMock = vi.fn(async () => [] as { id: string; online: boolean }[]);
vi.mock('./remoteScope.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./remoteScope.ts')>();
  return { ...mod, listRemoteSessions: listSessionsMock };
});

const { RemoteBackend } = await import('./RemoteBackend.ts');

function fakeSession(overrides: Record<string, unknown> = {}) {
  const stateCbs = new Set<(s: string) => void>();
  const changeCbs = new Set<() => void>();
  const streamCbs = new Set<(s: FakeStream) => void>();
  const s = {
    sessionId: 'sess-1',
    state: 'ready',
    vmType: 'client',
    invokeCounter: 0,
    streams: new Map<number, FakeStream>(),
    vm: () => ({ defaultShell: '/bin/zsh', ptys: [{ id: 'p1' }] }),
    invoke: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true })),
    openStream: vi.fn(async (name: string) => new FakeStream(name)),
    onStream: vi.fn((cb: (s: FakeStream) => void) => {
      streamCbs.add(cb);
      return () => streamCbs.delete(cb);
    }),
    fireStream(stream: FakeStream) {
      for (const cb of [...streamCbs]) cb(stream);
    },
    onChange: vi.fn((cb: () => void) => {
      changeCbs.add(cb);
      return () => changeCbs.delete(cb);
    }),
    onStateChange: vi.fn((cb: (s: string) => void) => {
      stateCbs.add(cb);
      return () => stateCbs.delete(cb);
    }),
    // Like the real session: disconnect() reports 'closed' synchronously.
    disconnect: vi.fn(async () => s.fireState('closed')),
    fireState(state: string) {
      s.state = state;
      for (const cb of [...stateCbs]) cb(state);
    },
    fireChange() {
      for (const cb of [...changeCbs]) cb();
    },
    changeListeners: () => changeCbs.size,
    ...overrides,
  };
  return s;
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

describe('RemoteBackend', () => {
  it('retries a failed connect — a rejected attempt is not cached forever', async () => {
    // Regression: one denied hello (expired JWT, gateway restart) left a
    // rejected connectPromise — every retry returned it instantly and no
    // attempt ever reached the network again ("no sync back").
    const session = fakeSession();
    connectMock.mockRejectedValueOnce(new Error('hello denied'));
    connectMock.mockResolvedValueOnce(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    await expect(b.ramphastosSession()).rejects.toThrow('hello denied');
    await expect(b.ramphastosSession()).resolves.toBe(session);
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it('queues writes while the stream attaches, then flushes them upstream', async () => {
    const stream = new FakeStream('pty:p1@v');
    const session = fakeSession({ openStream: vi.fn(async () => stream) });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    await b.ramphastosSession();
    b.write('p1', 'echo hi\n');
    await vi.waitFor(() => expect(stream.writes).toContain('echo hi\n'));
    expect(session.openStream).toHaveBeenCalledWith(
      expect.stringMatching(/^pty:p1@/),
      { direction: 'duplex' },
    );
  });

  it('re-pulls a stream when the stored one is closed', async () => {
    // Regression: the hub doesn't echo stream-close to the closer, so a
    // closed stream could stay in the pty entry — waitForStream resolved it
    // and every later write queued forever (dead input after a detach).
    const dead = new FakeStream('pty:p1@v');
    dead.close();
    const fresh = new FakeStream('pty:p1@v');
    const session = fakeSession({ openStream: vi.fn(async () => fresh) });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    await b.ramphastosSession();
    (b as unknown as { ptys: Map<string, { stream?: FakeStream }> }).ptys.set('p1', {
      stream: dead,
    });
    b.write('p1', 'echo again\n');
    await vi.waitFor(() => expect(fresh.writes).toContain('echo again\n'));
    expect(session.openStream).toHaveBeenCalled();
  });

  it('replays the pty tail before pulling the live stream', async () => {
    const order: string[] = [];
    const stream = new FakeStream('pty:p1@v');
    const session = fakeSession({
      invoke: vi.fn(async (path: string) => {
        order.push(`invoke:${path}`);
        return { ok: true, data: btoa('TAIL\n') };
      }),
      openStream: vi.fn(async () => {
        order.push('openStream');
        return stream;
      }),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await vi.waitFor(() =>
      // reportViewer rides the same invoke channel on connect — ignore it.
      expect(order.filter((o) => o !== 'invoke:/vm/reportViewer')).toEqual([
        'invoke:/vm/ptyTail',
        'openStream',
      ]),
    );
    expect(out).toContain('TAIL\n');
  });

  it('reuses a stable per-device viewerId across instances', async () => {
    // Regression: a random id per page load ghosted the /viewers roster —
    // every reload added a stale entry and the client count grew forever.
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    try {
      const s1 = fakeSession();
      const s2 = fakeSession();
      connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
      const b1 = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      const b2 = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's2' });
      await b1.ramphastosSession();
      await b2.ramphastosSession();
      const reported = (s: ReturnType<typeof fakeSession>) =>
        (
          s.invoke.mock.calls.find((c) => c[0] === '/vm/reportViewer')?.[1] as
            | unknown[]
            | undefined
        )?.[0];
      expect(reported(s1)).toBeTruthy();
      expect(reported(s1)).toBe(reported(s2));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('heartbeats reportViewer and stops pinging after disconnect', async () => {
    vi.useFakeTimers();
    try {
      const session = fakeSession();
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      await b.ramphastosSession();
      const reports = () =>
        session.invoke.mock.calls.filter((c) => c[0] === '/vm/reportViewer').length;
      expect(reports()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reports()).toBeGreaterThanOrEqual(4);
      await b.disconnect();
      const stoppedAt = reports();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reports()).toBe(stoppedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it('through the gateway, offers the token as a subprotocol and keeps it out of the URL', async () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzdWItMSJ9.c2ln';
    const seen: unknown[][] = [];
    class FakeWs {
      constructor(...args: unknown[]) {
        seen.push(args);
      }
    }
    vi.stubGlobal('WebSocket', FakeWs);
    try {
      const session = fakeSession();
      // Stand-in for SignalR: build the socket from the global at connect time.
      connectMock.mockImplementationOnce(async (url: string) => {
        new globalThis.WebSocket(url);
        return session;
      });
      const b = new RemoteBackend({ url: 'wss://gw/cloud', sessionId: 'axn-shared', getToken: () => jwt, webSocketOnly: true });
      await b.ramphastosSession();
      expect(connectMock).toHaveBeenLastCalledWith('wss://gw/cloud', expect.objectContaining({ auth: jwt }));
      expect(seen).toEqual([['wss://gw/cloud', ['axn.v1', `bearer.${jwt}`]]]);
      expect(globalThis.WebSocket).toBe(FakeWs);
      await b.disconnect();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('discovers the account session when none is pinned', async () => {
    // `?remote` bare: the session name was never load-bearing — the
    // gateway's /remote/sessions lists what the account owns and a single
    // owned session auto-attaches.
    listSessionsMock.mockResolvedValueOnce([{ id: 'sub-1/mac', online: true }]);
    const session = fakeSession();
    connectMock.mockResolvedValueOnce(session);
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    await b.ramphastosSession();
    expect(listSessionsMock).toHaveBeenCalled();
    expect(connectMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'sub-1/mac' }),
    );
  });

  it('attaches the first of several discovered sessions — picker switches', async () => {
    listSessionsMock.mockResolvedValueOnce([{ id: 'sub-1/mac', online: true }, { id: 'sub-1/work', online: true }]);
    const session = fakeSession();
    connectMock.mockResolvedValueOnce(session);
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    await b.ramphastosSession();
    expect(connectMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'sub-1/mac' }),
    );
  });

  it('prefers an online session over an offline one regardless of order', async () => {
    // Dead mirrors stay discoverable (authority may return) — attaching
    // the first-listed blindly could pin a dead one forever.
    listSessionsMock.mockResolvedValueOnce([
      { id: 'sub-1/dead', online: false },
      { id: 'sub-1/live', online: true },
    ]);
    const session = fakeSession();
    connectMock.mockResolvedValueOnce(session);
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    await b.ramphastosSession();
    expect(connectMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'sub-1/live' }),
    );
  });

  it('fails discovery instead of sending a null-session hello', async () => {
    // Regression: an unpinned hello went out with session=(null) — the
    // gateway rejects it forever and the app shows a dead 'failed to start
    // session' loop. Empty discovery must throw before connect().
    listSessionsMock.mockResolvedValueOnce([]);
    connectMock.mockClear();
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    await expect(b.ramphastosSession()).rejects.toThrow(/no mirrored sessions/);
    expect(connectMock).not.toHaveBeenCalled();
    await b.disconnect(); // else it retries into the tests below
  });
});

describe('RemoteBackend stream lifecycle', () => {
  const tailInvoke = (tail: string, order?: string[]) =>
    vi.fn(async (path: string): Promise<unknown> => {
      order?.push(path);
      return path === '/vm/ptyTail' ? { ok: true, data: btoa(tail) } : { ok: true };
    });
  const recordStreams = (streams: FakeStream[], order?: string[]) =>
    vi.fn(async (name: string) => {
      order?.push('openStream');
      const s = new FakeStream(name);
      streams.push(s);
      return s;
    });

  it('attaches to a replica-known pty without invoking createPty', async () => {
    // Regression: clicking an existing mirrored session ran createPty, which
    // the mirrored authority rejects ("sessions are created in the shared
    // model") whenever its model sync races — attach is stream-open only.
    connectMock.mockReset();
    const streams: FakeStream[] = [];
    const invoke = vi.fn(async (): Promise<unknown> => ({ ok: true }));
    const session = fakeSession({
      vm: () => ({ defaultShell: '/bin/zsh', ptys: [{ id: 'p1' }] }),
      invoke,
      openStream: recordStreams(streams),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    b.onOutput('p1', () => {});
    const spawned = await b.createSession('p1', { cols: 80, rows: 24 });
    expect(spawned).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith('/vm/createPty', expect.anything());
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await b.disconnect();
  });

  it('spawns via createPty on a server-authoritative session', async () => {
    // createPty is the spawn mechanism on hosted (AxnHostVm) sessions;
    // the pty stream is then announced eagerly by the host.
    connectMock.mockReset();
    const invoke = vi.fn(async (): Promise<unknown> => ({ ok: true, spawned: true }));
    const session = fakeSession({ vmType: 'AxnHostVm', invoke });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const p = b.createSession('p1', { cols: 80, rows: 24 });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('/vm/createPty', expect.anything()),
    );
    session.fireStream(new FakeStream('pty:p1'));
    await expect(p).resolves.toBe(true);
    await b.disconnect();
  });

  it('never invokes createPty for a mirror-unknown id — errors instead of spawning', async () => {
    // Regression: a stale session row (or a replica still syncing after
    // reconnect) ran createPty on the mirrored authority — rejected as
    // "sessions are created in the shared model" or spawning a ghost pty
    // no device renders. Mirrored sessions are attach-only.
    vi.useFakeTimers();
    try {
      connectMock.mockReset();
      const invoke = vi.fn(async (): Promise<unknown> => ({ ok: true }));
      const session = fakeSession({
        vm: () => ({ defaultShell: '/bin/zsh', ptys: [] }),
        invoke,
      });
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      const exited: string[] = [];
      b.onSessionExit((id) => exited.push(id));
      const p = b.createSession('ghost', { cols: 80, rows: 24 });
      p.catch(() => {});
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(p).rejects.toThrow(/doesn't publish session 'ghost'/);
      expect(invoke).not.toHaveBeenCalledWith('/vm/createPty', expect.anything());
      // The dead row self-heals — reported like a pty exit so the app
      // drops the session instead of leaving a permanently-failing card.
      expect(exited).toEqual(['ghost']);
      await b.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves other viewers' streams alone — their close does not end the session", async () => {
    // The server announces every client's stream to all the others, and to
    // late joiners.
    connectMock.mockReset();
    const streams: FakeStream[] = [];
    const session = fakeSession({ openStream: recordStreams(streams) });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const exited: string[] = [];
    const out: string[] = [];
    b.onSessionExit((id) => exited.push(id));
    b.onOutput('p1', (d) => out.push(decode(d)));
    await b.createSession('p1', { cols: 80, rows: 24 });
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    const other = new FakeStream('pty:p1@another-viewer');
    session.fireStream(other);
    // A second tab of this browser shares our viewer id.
    const sibling = new FakeStream(streams[0].name);
    session.fireStream(sibling);
    streams[0].emit('mine');
    expect(out).toContain('mine');

    for (const s of [other, sibling]) {
      s.serverClose('closed'); // the other viewer hid the tab
      session.fireStream(s); // the client library reports closes here too
    }
    expect(exited).toEqual([]);
    b.write('p1', 'still here');
    expect(streams[0].writes).toContain('still here');

    // The host ending our own stream still ends the session.
    streams[0].serverClose('exited:0');
    expect(exited).toEqual(['p1']);
    await b.disconnect();
  });

  it('re-acquires the stream and replays the tail when a hidden tab is shown again', async () => {
    // Regression: releasePty closed the stream on hide and nothing re-pulled
    // it on show — output froze until a keypress and the hidden-time output
    // was never replayed.
    connectMock.mockReset();
    const order: string[] = [];
    const streams: FakeStream[] = [];
    const session = fakeSession({
      invoke: tailInvoke('TAIL', order),
      openStream: recordStreams(streams, order),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await b.createSession('p1', { cols: 80, rows: 24 });
    await vi.waitFor(() => expect(streams).toHaveLength(1));

    b.releasePty('p1'); // tab hidden
    expect(streams[0].closed).toBe(true);
    order.length = 0;
    out.length = 0;

    b.resize('p1', 100, 30); // tab shown → fit → resize
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(order.filter((o) => o === '/vm/ptyTail' || o === 'openStream')).toEqual([
      '/vm/ptyTail',
      'openStream',
    ]);
    // Reset first: the terminal still shows the pre-hide screen.
    expect(out[0]).toBe('\x1bcTAIL');
    streams[1].emit('live');
    expect(out).toContain('live');
    b.write('p1', 'x');
    expect(streams[1].writes).toEqual(['x']);
    await b.disconnect();
  });

  it('a keypress on a released tab re-acquires (tail first) and delivers the input', async () => {
    connectMock.mockReset();
    const streams: FakeStream[] = [];
    const session = fakeSession({ invoke: tailInvoke('TAIL'), openStream: recordStreams(streams) });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await b.createSession('p1', { cols: 80, rows: 24 });
    b.releasePty('p1');
    out.length = 0;
    b.write('p1', 'ls\n');
    await vi.waitFor(() => expect(streams[1]?.writes).toEqual(['ls\n']));
    expect(out).toEqual(['\x1bcTAIL']);
    expect(streams).toHaveLength(2);
    await b.disconnect();
  });

  it('a remount (onOutput) after a hide re-acquires the stream', async () => {
    connectMock.mockReset();
    const streams: FakeStream[] = [];
    const session = fakeSession({ invoke: tailInvoke('TAIL'), openStream: recordStreams(streams) });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const unsub = b.onOutput('p1', () => {});
    await b.createSession('p1', { cols: 80, rows: 24 });
    b.releasePty('p1');
    unsub();
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(out[0]).toBe('\x1bcTAIL');
    await b.disconnect();
  });

  it('re-pulls streams on the new session after a transport drop', async () => {
    // Regression: the library keeps streams open on transport loss, so the
    // dead stream stayed in the pty entry — input went to the old
    // connection and output never resumed until a page reload.
    connectMock.mockReset();
    const s1Streams: FakeStream[] = [];
    const s2Streams: FakeStream[] = [];
    const s1 = fakeSession({ openStream: recordStreams(s1Streams) });
    const s2 = fakeSession({ invoke: tailInvoke('TAIL2'), openStream: recordStreams(s2Streams) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const exits = vi.fn();
    b.onSessionExit(exits);
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await b.createSession('p1', { cols: 80, rows: 24 });
    await vi.waitFor(() => expect(s1Streams).toHaveLength(1));

    s1.fireState('closed'); // transport gone; s1's stream object stays "open"
    b.write('p1', 'ls\n');
    expect(s1Streams[0].writes).toEqual([]);
    expect(await b.ramphastosSession()).toBe(s2);

    await vi.waitFor(() => expect(s2Streams[0]?.writes).toEqual(['ls\n']));
    expect(s2Streams).toHaveLength(1);
    expect(out).toContain('\x1bcTAIL2');
    s2Streams[0].emit('back');
    expect(out).toContain('back');
    // The old stream closing late neither ends the session nor wins.
    s1Streams[0].serverClose('gone');
    expect(exits).not.toHaveBeenCalled();
    b.write('p1', 'x');
    expect(s2Streams[0].writes).toContain('x');
    await b.disconnect();
  });

  it('resize asserts a viewport claim; releasePty unclaims it — only the visible view pins geometry', async () => {
    // The contract (docs/remote.md): a viewer's /vm/resizePty is a CLAIM
    // tagged with its viewerId — the authority takes min over claimants;
    // hiding the session must drop the claim or the remote PTY stays
    // pinned at this device's width forever.
    connectMock.mockReset();
    const invokes: { path: string; args: unknown[] }[] = [];
    const session = fakeSession({
      invoke: vi.fn(async (path: string, args: unknown[]) => {
        invokes.push({ path, args });
        return { ok: true };
      }),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    b.onOutput('p1', () => {});
    await b.createSession('p1', { cols: 80, rows: 24 });

    b.resize('p1', 80, 24);
    await vi.waitFor(() =>
      expect(invokes.some((i) => i.path === '/vm/resizePty')).toBe(true),
    );
    const claim = invokes.find((i) => i.path === '/vm/resizePty')!;
    expect(claim.args[0]).toBe('p1');
    expect(claim.args[1]).toBe(80);
    expect(claim.args[2]).toBe(24);
    expect(typeof claim.args[3]).toBe('string'); // viewerId

    b.releasePty('p1'); // tab hidden
    await vi.waitFor(() =>
      expect(invokes.some((i) => i.path === '/vm/unclaimViewport')).toBe(true),
    );
    const drop = invokes.find((i) => i.path === '/vm/unclaimViewport')!;
    expect(drop.args[0]).toBe('p1');
    expect(drop.args[1]).toBe(claim.args[3]); // same viewer
    await b.disconnect();
  });

  it('tells a view the size the PTY really has', async () => {
    connectMock.mockReset();
    let vm: Record<string, unknown> = { ptys: [{ id: 'p1' }], ptySizes: { p1: { cols: 37, rows: 20 } } };
    const session = fakeSession({ vm: () => vm });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    const told: unknown[] = [];
    b.onPtySize('p1', (size) => told.push(size));
    await b.createSession('p1', { cols: 80, rows: 24 });
    session.fireChange();
    expect(told).toEqual([{ cols: 37, rows: 20 }]);
    // Shown later: it is told what is known.
    const late = vi.fn();
    b.onPtySize('p1', late);
    expect(late).toHaveBeenCalledWith({ cols: 37, rows: 20 });
    // An older desktop publishes no sizes, the view keeps its own.
    vm = { ptys: [{ id: 'p1' }] };
    session.fireChange();
    expect(told).toEqual([{ cols: 37, rows: 20 }, undefined]);
    await b.disconnect();
  });

  it('a hidden tab gives up its size and keeps its output', async () => {
    connectMock.mockReset();
    const invokes: { path: string; args: unknown[] }[] = [];
    const stream = new FakeStream('pty:p1');
    const session = fakeSession({
      invoke: vi.fn(async (path: string, args: unknown[]) => {
        invokes.push({ path, args });
        return { ok: true };
      }),
      openStream: vi.fn(async () => stream),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    b.onOutput('p1', () => {});
    await b.createSession('p1', { cols: 80, rows: 24 });
    b.resize('p1', 80, 24);
    const claims = () => invokes.filter((i) => i.path === '/vm/resizePty').length;
    await vi.waitFor(() => expect(claims()).toBe(1));

    b.releasePty('p1', { keepOutput: true });
    expect(invokes.at(-1)?.path).toBe('/vm/unclaimViewport');
    expect(stream.closed).toBe(false);
    // Neither does the end of a pause claim for a tab nobody sees.
    b.setViewportPaused(true);
    b.setViewportPaused(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(claims()).toBe(1);
    b.resize('p1', 80, 24);
    await vi.waitFor(() => expect(claims()).toBe(2));
    await b.disconnect();
  });

  it('pauseViewport drops every claim of this device in one call', async () => {
    connectMock.mockReset();
    const invokes: { path: string; args: unknown[] }[] = [];
    const session = fakeSession({
      invoke: vi.fn(async (path: string, args: unknown[]) => {
        invokes.push({ path, args });
        return { ok: true };
      }),
    });
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    b.onOutput('p1', () => {});
    await b.createSession('p1', { cols: 80, rows: 24 });
    b.resize('p1', 80, 24);
    await vi.waitFor(() =>
      expect(invokes.some((i) => i.path === '/vm/resizePty')).toBe(true),
    );
    const viewer = invokes.find((i) => i.path === '/vm/resizePty')!.args[3];

    b.setViewportPaused?.(true);
    await vi.waitFor(() =>
      expect(invokes.some((i) => i.path === '/vm/pauseViewport')).toBe(true),
    );
    expect(invokes.find((i) => i.path === '/vm/pauseViewport')!.args).toEqual([viewer]);
    // While paused, resizes never claim — nothing this device does pins
    // the remote's geometry.
    invokes.length = 0;
    b.resize('p1', 60, 20);
    await new Promise((r) => setTimeout(r, 20));
    expect(invokes.some((i) => i.path === '/vm/resizePty')).toBe(false);
    await b.disconnect();
  });

  it('re-pulls a stream that is idle after the drop as soon as the new session lands', async () => {
    connectMock.mockReset();
    const s2Streams: FakeStream[] = [];
    const s1 = fakeSession();
    const s2 = fakeSession({ openStream: recordStreams(s2Streams) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    b.onOutput('p1', () => {});
    await b.createSession('p1', { cols: 80, rows: 24 });
    s1.fireState('closed');
    await b.ramphastosSession(); // the backoff reconnect, without waiting
    await vi.waitFor(() => expect(s2Streams).toHaveLength(1));
    await b.disconnect();
  });

  it('pulls again after a stream waiter timed out', async () => {
    // Regression: the timed-out waiter stayed in streamWaiters and pulls
    // only fired for the first waiter — all later input queued forever.
    vi.useFakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      connectMock.mockReset();
      let fail = true;
      const streams: FakeStream[] = [];
      const session = fakeSession({
        openStream: vi.fn(async (name: string) => {
          if (fail) throw new Error('stream_rejected');
          const s = new FakeStream(name);
          streams.push(s);
          return s;
        }),
      });
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      await b.ramphastosSession();
      b.write('p1', 'a');
      await vi.advanceTimersByTimeAsync(11_000);
      expect(session.openStream).toHaveBeenCalledTimes(6);
      fail = false; // authority is up now
      b.write('p1', 'b');
      await vi.advanceTimersByTimeAsync(0);
      expect(streams).toHaveLength(1);
      expect(streams[0].writes).toEqual(['a', 'b']);
      await b.disconnect();
    } finally {
      err.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('switching sessions disconnects the old one and keeps the new one alive', async () => {
    // Regression: chooseSession leaked the old connection, left the console
    // bound to it, and the old session's late close killed the new
    // session's heartbeat and scheduled a needless reconnect.
    vi.useFakeTimers();
    try {
      connectMock.mockReset();
      const s1 = fakeSession();
      const s2 = fakeSession({ sessionId: 'sess-2' });
      connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      const consoleCb = vi.fn();
      b.remoteConsole.subscribe(consoleCb);
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.changeListeners()).toBe(2); // console + stream resume

      b.remoteConsole.chooseSession!('s2');
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.disconnect).toHaveBeenCalled();
      expect(await b.ramphastosSession()).toBe(s2);
      expect(s1.changeListeners()).toBe(0);
      expect(s2.changeListeners()).toBe(2);
      consoleCb.mockClear();
      s2.fireChange();
      expect(consoleCb).toHaveBeenCalled();

      s1.fireState('closed'); // late close of the replaced session
      const reports = () =>
        s2.invoke.mock.calls.filter((c) => c[0] === '/vm/reportViewer').length;
      const before = reports();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(reports()).toBeGreaterThan(before);
      expect(connectMock).toHaveBeenCalledTimes(2);
      expect(b.remoteConsole.get().sessionId).toBe('sess-2');
      await b.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnect does not reconnect when the session reports closed', async () => {
    vi.useFakeTimers();
    try {
      connectMock.mockReset();
      const session = fakeSession();
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      await b.ramphastosSession();
      await b.disconnect(); // fires 'closed' on the session
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pty published during the replica wait attaches — createPty is never invoked', async () => {
    // Post-reconnect the replica patch lands a beat after the session list
    // renders, so a real session row's id is momentarily unknown. The
    // attach must wait for the patch — never escalate to a createPty the
    // mirrored authority would reject or ghost.
    vi.useFakeTimers();
    try {
      let ptys: { id: string }[] = [];
      const streams: FakeStream[] = [];
      const session = fakeSession({
        vm: () => ({ defaultShell: '/bin/zsh', ptys }),
        openStream: vi.fn(async (name: string) => {
          const s = new FakeStream(name);
          streams.push(s);
          return s;
        }),
      });
      connectMock.mockReset();
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      const created = b.createSession('p2', { cols: 80, rows: 24 });
      created.catch(() => {});
      await vi.advanceTimersByTimeAsync(0); // connect + first replica check
      ptys = [{ id: 'p2' }]; // the patch lands mid-wait
      session.fireChange();
      await vi.advanceTimersByTimeAsync(0);
      await expect(created).resolves.toBe(false);
      expect(session.invoke.mock.calls.some((c) => c[0] === '/vm/createPty')).toBe(false);
      expect(streams).toHaveLength(1);
      await b.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('mirrored createSubshell attaches a replica-known tab — an unknown id is not spawned', async () => {
    // The mirror renders each model session tab as a sub-shell row; its
    // pty is already in the replica — attach. An unknown id is a spawn
    // request, and mirroring is attach-only.
    const stream = new FakeStream('pty:sub-1@v');
    const session = fakeSession({
      vm: () => ({ ptys: [{ id: 'p1' }, { id: 'sub-1' }] }),
      openStream: vi.fn(async () => stream),
    });
    connectMock.mockReset();
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    await expect(
      b.createSubshell('sub-1', { parentId: 'p1', cols: 80, rows: 24 }),
    ).resolves.toBe(false);
    await expect(
      b.createSubshell('ghost', { parentId: 'p1', cols: 80, rows: 24 }),
    ).rejects.toThrow(/doesn't publish sub-shell 'ghost'/);
    expect(session.invoke.mock.calls.some((c) => c[0] === '/vm/createPty')).toBe(false);
    // A rejected sub-shell must not linger in the bookkeeping.
    const subshells = (b as unknown as { subshells: Set<string> }).subshells;
    expect(subshells.has('sub-1')).toBe(true);
    expect(subshells.has('ghost')).toBe(false);
    await b.disconnect();
  });

  describe('a sub-shell opened from a viewer', () => {
    /** A desktop that takes the request; `ptys` is what it publishes. */
    const viewer = (answer: () => Promise<unknown>, vm: Record<string, unknown> = { opensSubShells: true }) => {
      const ptys: Record<string, unknown>[] = [{ id: 'p1', sessionId: 's' }];
      const streams: FakeStream[] = [];
      const session = fakeSession({
        vm: () => ({ ...vm, ptys }),
        invoke: vi.fn(async (path: string): Promise<unknown> =>
          path === '/vm/openSubShell' ? answer()
            : path === '/vm/ptyTail' ? { ok: true, data: btoa('$ ') } : { ok: true }),
        openStream: vi.fn(async (name: string) => {
          streams.push(new FakeStream(name));
          return streams.at(-1)!;
        }),
      });
      connectMock.mockReset();
      connectMock.mockResolvedValue(session);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      const publish = (pty: Record<string, unknown>) => {
        const i = ptys.findIndex((p) => p.id === pty.id);
        ptys.splice(i < 0 ? ptys.length : i, 1, pty);
        session.fireChange();
      };
      return { b, session, streams, publish };
    };
    const request = { id: 'sh-1', sessionId: 's', command: 'make', cols: 44, rows: 60 };
    const spawn = { parentId: 'p1', cols: 44, rows: 60 };

    it('is attached once it runs there; input typed until then is kept', async () => {
      let ok: (answer: unknown) => void = () => {};
      const { b, session, streams, publish } = viewer(() => new Promise((r) => { ok = r; }));
      await b.ramphastosSession();
      const opened = b.remoteConsole.openSubShell!(request);
      const seen: string[] = [];
      b.onOutput('sh-1', (d) => seen.push(decode(d)));
      const attached = b.createSubshell('sh-1', spawn);
      b.write('sh-1', 'ls\r');
      // The tab is in the model before its shell runs.
      publish({ id: 'sh-1', sessionId: 's', status: 'running' });
      await new Promise((r) => setTimeout(r, 20));
      expect(streams).toEqual([]);
      ok({ ok: true });
      await opened;
      expect(await attached).toBe(false);
      expect(session.invoke).toHaveBeenCalledWith(
        '/vm/openSubShell', ['sh-1', 's', 'make', null, null, null, 44, 60],
      );
      expect(streams.map((s) => s.name.split('@')[0])).toEqual(['pty:sh-1']);
      expect(streams[0].writes).toEqual(['ls\r']);
      await vi.waitFor(() => expect(seen).toEqual(['$ ']));
      const tail = session.invoke.mock.calls.findIndex((c) => c[0] === '/vm/ptyTail');
      expect(session.invoke.mock.invocationCallOrder[tail])
        .toBeLessThan(session.openStream.mock.invocationCallOrder[0]);
      await b.disconnect();
    });

    it('fails with the reason of the computer', async () => {
      const { b } = viewer(async () => ({ ok: false, error: 'session not found' }));
      const opened = b.remoteConsole.openSubShell!(request);
      const attached = b.createSubshell('sh-1', spawn);
      await expect(opened).rejects.toThrow('session not found');
      await expect(attached).rejects.toThrow('session not found');
      await b.disconnect();
    });

    it('reports the exit of a command that was done before its stream was open', async () => {
      const { b, publish } = viewer(async () => {
        publish({ id: 'sh-1', sessionId: 's', status: 'exited', exitCode: 3 });
        return { ok: true };
      });
      const exits: unknown[] = [];
      b.onSubshellExit((id, code) => exits.push([id, code]));
      await b.remoteConsole.openSubShell!(request);
      await b.createSubshell('sh-1', spawn);
      expect(exits).toEqual([['sh-1', 3]]);
      await b.disconnect();
    });

    it('runs again there after it has exited', async () => {
      const { b, session, streams, publish } = viewer(async () => {
        publish({ id: 'sh-1', sessionId: 's', status: 'running' });
        return { ok: true };
      });
      await b.remoteConsole.openSubShell!(request);
      await b.createSubshell('sh-1', spawn);
      publish({ id: 'sh-1', sessionId: 's', status: 'exited', exitCode: 0 });
      streams[0].serverClose('exited:0');
      await b.createSubshell('sh-1', spawn);
      expect(session.invoke.mock.calls.filter((c) => c[0] === '/vm/openSubShell').map((c) => c[1])).toEqual([
        ['sh-1', 's', 'make', null, null, null, 44, 60],
        ['sh-1', 's', null, null, null, null, 44, 60],
      ]);
      expect(streams).toHaveLength(2);
      expect(session.invoke.mock.calls.filter((c) => c[0] === '/vm/ptyTail')).toHaveLength(2);
      await b.disconnect();
    });

    it('knows whether the computer can open one', async () => {
      const ask = async (vm: Record<string, unknown>, vmType = 'client') => {
        const { b, session } = viewer(async () => ({}), vm);
        session.vmType = vmType;
        await b.ramphastosSession();
        const answer = b.remoteConsole.opensSubShells!();
        await b.disconnect();
        return answer;
      };
      expect(await ask({ opensSubShells: true })).toBe(true);
      expect(await ask({})).toBe(false);
      expect(await ask({}, 'server')).toBeUndefined();
    });

    it('is closed in the model of the computer', async () => {
      const { b, session } = viewer(async () => ({ ok: true }));
      await b.ramphastosSession();
      b.remoteConsole.closeSubShell!('sh-1');
      expect(session.invoke).toHaveBeenCalledWith('/vm/closeSubShell', ['sh-1']);
      await b.disconnect();
    });
  });

  it('remoteConsole.openSession invokes /vm/openSession on the authority', async () => {
    // "Open remote session" on a mirrored host: the viewer asks the
    // authority to open a session in the shared model instead of stamping
    // a dead local row.
    const invoke = vi.fn(async (path: string): Promise<unknown> =>
      path === '/vm/openSession' ? { ok: true, id: 'pty-9' } : { ok: true },
    );
    const session = fakeSession({ invoke });
    connectMock.mockReset();
    connectMock.mockResolvedValue(session);
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
    await expect(
      b.remoteConsole.openSession!({ name: 'dev', cwd: '/repo', workspaceId: 'w1' }),
    ).resolves.toBe('pty-9');
    expect(invoke).toHaveBeenCalledWith('/vm/openSession', ['dev', '/repo', 'w1']);
    // Shell and view ride along as one JSON string, only when chosen.
    await b.remoteConsole.openSession!({ shell: 'fish', mainView: 'agent', acpCommand: ['vibe'] });
    expect(invoke).toHaveBeenLastCalledWith('/vm/openSession', [
      null, null, null, '{"shell":"fish","mainView":"agent","acpCommand":["vibe"]}',
    ]);
    // A refused request rejects with the reason the host gave.
    invoke.mockImplementation(async (path) =>
      path === '/vm/openSession' ? { ok: false, error: 'openSession unsupported' } : { ok: true },
    );
    await expect(b.remoteConsole.openSession!({ name: 'x' })).rejects.toThrow('openSession unsupported');
    await b.disconnect();
  });

  it('says that the hub refused the device, and keeps trying', async () => {
    vi.useFakeTimers();
    try {
      connectMock.mockReset();
      connectMock.mockResolvedValue(fakeSession());
      listSessionsMock.mockReset();
      listSessionsMock.mockRejectedValueOnce(new Error('HTTP 401'));
      listSessionsMock.mockResolvedValue([{ id: 's1', online: true }]);
      const b = new RemoteBackend({ url: 'ws://h/remote' });
      const off = b.remoteConsole.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(b.remoteConsole.get()).toMatchObject({ state: 'idle', errorKind: 'auth', retrying: true });
      await vi.advanceTimersByTimeAsync(1_600);
      expect(b.remoteConsole.get()).toMatchObject({ state: 'ready', errorKind: undefined });
      off();
      await b.disconnect();
    } finally {
      listSessionsMock.mockReset();
      vi.useRealTimers();
    }
  });

  it('attaching to a record discovery marks offline surfaces authority-offline, and recovers', async () => {
    // The transport handshake succeeds against the hub even when the
    // desktop authority is gone — discovery is the truth. Without this,
    // viewers saw a 'ready' console with frozen terminals instead of the
    // offline overlay and its republish probe.
    vi.useFakeTimers();
    try {
      const session = fakeSession();
      connectMock.mockReset();
      connectMock.mockResolvedValue(session);
      listSessionsMock.mockReset();
      let sessions = [{ id: 's1', online: false }];
      listSessionsMock.mockImplementation(async () => sessions);
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      await b.ramphastosSession();
      await vi.advanceTimersByTimeAsync(0);
      expect(b.remoteConsole.get().errorKind).toBe('authority-offline');

      // The desktop republishes — the next probe tick clears the state.
      sessions = [{ id: 's1', online: true }];
      await vi.advanceTimersByTimeAsync(5_100);
      expect(b.remoteConsole.get().errorKind).toBeUndefined();
      await b.disconnect();
    } finally {
      listSessionsMock.mockReset();
      vi.useRealTimers();
    }
  });

  it('hops to the sole remaining online session when our record vanishes', async () => {
    // Desktop restarted and republished under a fresh session id: our
    // record is gone entirely (it can never come back online) and exactly
    // one session is online — attach there instead of polling a corpse.
    const s1 = fakeSession();
    const s2 = fakeSession({ sessionId: 'sess-2' });
    connectMock.mockReset();
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    listSessionsMock.mockReset();
    listSessionsMock
      .mockResolvedValueOnce([{ id: 's1', online: false }])
      .mockResolvedValue([{ id: 's2', online: true }]);
    try {
      const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
      await b.ramphastosSession();
      await vi.waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));
      expect((connectMock.mock.calls[1][1] as { sessionId?: string }).sessionId).toBe('s2');
      expect(await b.ramphastosSession()).toBe(s2);
      expect(b.remoteConsole.get().errorKind).toBeUndefined();
      expect(b.remoteConsole.get().sessionId).toBe('sess-2');
      await b.disconnect();
    } finally {
      listSessionsMock.mockReset();
    }
  });
});

describe('RemoteBackend connection loss', () => {
  const tailInvoke = (tail: string, log: string[] = []) =>
    vi.fn(async (path: string, args?: unknown[]): Promise<unknown> => {
      log.push(path === '/vm/resizePty' ? `claim ${args![0]} ${args![1]}x${args![2]}` : path);
      return path === '/vm/ptyTail' ? { ok: true, data: btoa(tail) } : { ok: true };
    });
  const recordStreams = (streams: FakeStream[], firstId = 1) =>
    vi.fn(async (name: string) => {
      const s = new FakeStream(name, firstId + streams.length);
      streams.push(s);
      return s;
    });
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const backend = () => new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1' });
  const attach = async (b: InstanceType<typeof RemoteBackend>, id = 'p1') => {
    const out: string[] = [];
    b.onOutput(id, (d) => out.push(decode(d)));
    await b.createSession(id, { cols: 80, rows: 24 });
    await settle(10_000);
    return out;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    connectMock.mockReset();
    listSessionsMock.mockReset();
    listSessionsMock.mockResolvedValue([]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('starts a new session when the transport drops — the library keeps stale streams and the old token', async () => {
    const [old, fresh]: FakeStream[][] = [[], []];
    const s1 = fakeSession({ invoke: tailInvoke('T'), openStream: recordStreams(old) });
    const s2 = fakeSession({ invoke: tailInvoke('MISSED'), openStream: recordStreams(fresh) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    let token = 'first';
    const b = new RemoteBackend({ url: 'ws://h/remote', sessionId: 's1', getToken: () => token });
    const out = await attach(b);
    token = 'second';
    s1.fireState('reconnecting');
    b.write('p1', 'typed');
    await settle(1_000);
    expect(s1.disconnect).toHaveBeenCalled();
    expect((connectMock.mock.calls[1][1] as { auth?: string }).auth).toBe('second');
    expect(old[0].writes).toEqual([]);
    expect(fresh.map((s) => s.writes)).toEqual([['typed']]);
    expect(out.at(-1)).toBe('\x1bcMISSED');
    await b.disconnect();
  });

  it('waits between attempts when the hub drops every connection right away', async () => {
    connectMock.mockImplementation(async () => {
      const s = fakeSession();
      setTimeout(() => s.fireState('reconnecting'), 1);
      return s;
    });
    const b = backend();
    await b.ramphastosSession();
    await settle(10_000);
    expect(connectMock.mock.calls.length).toBeLessThan(12);
    await b.disconnect();
  });

  it('attaches again once a restarted desktop publishes its terminals', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const streams: FakeStream[] = [];
    let ptys: { id: string }[] = [];
    const s1 = fakeSession({ invoke: tailInvoke('T') });
    const s2 = fakeSession({ invoke: tailInvoke('NEW'), openStream: recordStreams(streams), vm: () => ({ ptys }) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    await settle(30_000); // the desktop is still starting
    expect(streams).toHaveLength(0);
    ptys = [{ id: 'p1' }];
    s2.fireChange();
    await settle(0);
    b.write('p1', 'x');
    expect(streams.map((s) => s.writes)).toEqual([['x']]);
    await b.disconnect();
    vi.mocked(console.error).mockRestore();
  });

  it('closes the streams the dropped connection left on the hub', async () => {
    const old: FakeStream[] = [];
    const s1 = fakeSession({ openStream: recordStreams(old, 7) });
    // Same hub: it announces the stream we had.
    const s2 = fakeSession({ openStream: recordStreams([], 8) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    const leftover = new FakeStream(old[0].name, 7);
    s2.streams.set(7, leftover);
    await settle(1_000);
    expect(leftover.closed).toBe(true);
    await b.disconnect();
  });

  it("leaves another viewer's stream alone that got the old id from a restarted hub", async () => {
    const old: FakeStream[] = [];
    const s1 = fakeSession({ openStream: recordStreams(old, 7) });
    const s2 = fakeSession({ openStream: recordStreams([], 8) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    const stranger = new FakeStream('pty:p1@another-viewer', 7);
    s2.streams.set(7, stranger);
    await settle(1_000);
    expect(stranger.closed).toBe(false);
    await b.disconnect();
  });

  it('keeps its new stream when a restarted hub reuses the old stream id', async () => {
    const [old, fresh]: FakeStream[][] = [[], []];
    const s1 = fakeSession({ openStream: recordStreams(old) });
    const s2 = fakeSession();
    s2.openStream = vi.fn((name: string) => {
      const s = new FakeStream(name, old[0].streamId);
      fresh.push(s);
      const granted = Promise.resolve(s);
      // Like the library: resolve the pull, then tell the listeners.
      queueMicrotask(() => s2.fireStream(s));
      return granted;
    });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    await settle(1_000);
    expect(fresh.map((s) => s.closed)).toEqual([false]);
    b.write('p1', 'x');
    expect(fresh[0].writes).toEqual(['x']);
    await b.disconnect();
  });

  it('re-pulls a terminal whose tail was still loading at the drop', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const streams: FakeStream[] = [];
    const s1 = fakeSession({ openStream: recordStreams([]) });
    const s2 = fakeSession({ openStream: recordStreams(streams) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    const b = backend();
    await attach(b);
    b.releasePty('p1');
    s1.invoke.mockImplementation(() => new Promise(() => {}));
    b.resize('p1', 80, 24); // shown again
    await settle(200);
    s1.fireState('reconnecting');
    await settle(2_000);
    expect(streams).toHaveLength(1);
    await b.disconnect();
    vi.mocked(console.error).mockRestore();
  });

  it('pulls again when the desktop publishes after the pull was given up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const streams: FakeStream[] = [];
    const s1 = fakeSession();
    // A hub that outlived the desktop still shows its old model.
    const s2 = fakeSession({ openStream: vi.fn(async () => { throw new Error('stream denied'); }) });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    await settle(20_000);
    s2.openStream = recordStreams(streams);
    s2.fireChange();
    await settle(0);
    expect(streams).toHaveLength(1);
    await b.disconnect();
    vi.mocked(console.error).mockRestore();
  });

  it('does not re-pull a terminal that was hidden during the outage', async () => {
    const streams: FakeStream[] = [];
    const s1 = fakeSession();
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(fakeSession({ openStream: recordStreams(streams) }));
    const b = backend();
    await attach(b);
    s1.fireState('reconnecting');
    b.releasePty('p1');
    await settle(5_000);
    expect(streams).toHaveLength(0);
    b.resize('p1', 80, 24); // shown again
    await settle(200);
    expect(streams).toHaveLength(1);
    await b.disconnect();
  });

  it('repaints from the tail when a session host announces the stream again', async () => {
    const s1 = fakeSession({ vmType: 'AxnHostVm' });
    const s2 = fakeSession({ vmType: 'AxnHostVm', invoke: tailInvoke('MISSED') });
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(s2);
    const b = backend();
    const out: string[] = [];
    b.onOutput('p1', (d) => out.push(decode(d)));
    await b.ramphastosSession();
    s1.fireStream(new FakeStream('pty:p1'));
    s1.fireState('reconnecting');
    s2.streams.set(1, new FakeStream('pty:p1', 1));
    await settle(2_000);
    expect(out).toEqual(['\x1bcMISSED']);
    await b.disconnect();
  });

  it('reports reconnecting, then unreachable — never idle or connected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('refused'); }));
    const s1 = fakeSession({ vm: () => ({ hostname: 'kado', ptys: [{ id: 'p1' }] }) });
    connectMock.mockResolvedValueOnce(s1).mockRejectedValue(new Error('connect failed'));
    const b = backend();
    const seen: string[] = [];
    b.remoteConsole.subscribe(() => {
      const c = b.remoteConsole.get();
      const line = `${c.hostName} ${c.state} ${c.errorKind ?? ''}`.trim();
      if (seen.at(-1) !== line) seen.push(line);
    });
    await b.ramphastosSession();
    await settle(10_000);
    s1.fireState('reconnecting');
    await settle(5_000);
    expect(seen).toEqual(['kado ready', 'kado reconnecting']);
    await settle(120_000);
    expect(seen).toEqual(['kado ready', 'kado reconnecting', 'kado closed unreachable']);
    await b.disconnect();
  });

  it('says the desktop is away when only the hub came back', async () => {
    listSessionsMock.mockResolvedValue([{ id: 'desk', online: true }]);
    const s1 = fakeSession();
    connectMock.mockResolvedValue(s1);
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    b.remoteConsole.subscribe(() => {});
    await b.ramphastosSession();
    listSessionsMock.mockResolvedValue([]);
    s1.fireState('reconnecting');
    await settle(20_000);
    expect(b.remoteConsole.get()).toMatchObject({ state: 'closed', errorKind: 'authority-offline' });
    await b.disconnect();
  });

  it('reconnects to the same desktop, also when another one is listed first', async () => {
    listSessionsMock.mockResolvedValue([{ id: 'desk', online: true }]);
    const s1 = fakeSession();
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(fakeSession());
    const b = new RemoteBackend({ url: 'ws://h/remote' });
    await b.ramphastosSession();
    listSessionsMock.mockResolvedValue([{ id: 'other', online: true }, { id: 'desk', online: true }]);
    s1.fireState('reconnecting');
    await settle(2_000);
    expect((connectMock.mock.calls[1][1] as { sessionId?: string }).sessionId).toBe('desk');
    await b.disconnect();
  });

  it('claims the viewport again after a reconnect', async () => {
    const log: string[] = [];
    const s1 = fakeSession();
    connectMock.mockResolvedValueOnce(s1).mockResolvedValue(fakeSession({ invoke: tailInvoke('T', log) }));
    const b = backend();
    await attach(b);
    b.resize('p1', 40, 20);
    await settle(200);
    expect(s1.invoke).toHaveBeenCalledWith('/vm/resizePty', ['p1', 40, 20, expect.any(String)]);
    s1.fireState('closed');
    await settle(5_000);
    expect(log.filter((l) => l.startsWith('claim'))).toEqual(['claim p1 40x20']);
    await b.disconnect();
  });

  it('sends a claim again that did not get through', async () => {
    const s = fakeSession();
    connectMock.mockResolvedValue(s);
    const b = backend();
    await attach(b);
    s.invoke.mockRejectedValueOnce(new Error('authority_offline'));
    b.resize('p1', 40, 20);
    await settle(200);
    b.resize('p1', 40, 20);
    await settle(200);
    expect(s.invoke.mock.calls.filter((c) => c[0] === '/vm/resizePty')).toHaveLength(2);
    await b.disconnect();
  });

  it('resume claims each terminal at its own size', async () => {
    const log: string[] = [];
    connectMock.mockResolvedValue(
      fakeSession({ invoke: tailInvoke('T', log), vm: () => ({ ptys: [{ id: 'p1' }, { id: 'p2' }] }) }),
    );
    const b = backend();
    await attach(b, 'p1');
    await attach(b, 'p2');
    b.resize('p1', 120, 40); // main terminal
    b.resize('p2', 50, 15); // sub-shell in a split pane
    await settle(200);
    b.setViewportPaused(true);
    await settle(200);
    log.length = 0;
    b.setViewportPaused(false);
    await settle(200);
    expect(log.filter((l) => l.startsWith('claim'))).toEqual(['claim p1 120x40', 'claim p2 50x15']);
    await b.disconnect();
  });

  it.each(['authority offline', 'authority replaced', 'lost'])(
    'a stream closed as "%s" does not end the terminal',
    async (reason) => {
      const streams: FakeStream[] = [];
      connectMock.mockResolvedValue(fakeSession({ invoke: tailInvoke('T'), openStream: recordStreams(streams) }));
      listSessionsMock.mockResolvedValue([{ id: 's1', online: true }]);
      const b = backend();
      const exits: string[] = [];
      b.onSessionExit((id) => exits.push(id));
      await attach(b);
      streams[0].serverClose(reason);
      // 'lost' is about this one stream — the desktop is there.
      if (reason === 'lost') expect(b.remoteConsole.get().errorKind).toBeUndefined();
      b.write('p1', 'typed meanwhile');
      await settle(30_000);
      expect(exits).toEqual([]);
      expect(streams.map((s) => s.writes)).toEqual([[], ['typed meanwhile']]);
      await b.disconnect();
    },
  );

  it('a terminal opened while the desktop is away does not count as exited', async () => {
    listSessionsMock.mockResolvedValue([{ id: 's1', online: false }]);
    connectMock.mockResolvedValue(fakeSession({ vm: () => ({ ptys: [] }) }));
    const b = backend();
    const exits: string[] = [];
    b.onSessionExit((id) => exits.push(id));
    const created = b.createSession('p1', { cols: 80, rows: 24 }).catch(() => 'failed');
    await settle(4_000);
    expect(await created).toBe('failed');
    expect(exits).toEqual([]);
    await b.disconnect();
  });

  it('disconnect closes its streams — the hub keeps them otherwise', async () => {
    const streams: FakeStream[] = [];
    connectMock.mockResolvedValue(fakeSession({ openStream: recordStreams(streams) }));
    const b = backend();
    await attach(b);
    await b.disconnect();
    expect(streams.map((s) => s.closed)).toEqual([true]);
  });

  it("disconnect leaves a session host's streams open — closing one ends its terminal", async () => {
    const s = fakeSession({ vmType: 'AxnHostVm' });
    connectMock.mockResolvedValue(s);
    const b = backend();
    await b.ramphastosSession();
    const stream = new FakeStream('pty:p1');
    s.fireStream(stream);
    await b.disconnect();
    expect(stream.closed).toBe(false);
  });

  it('stays disconnected when a connect attempt fails after disconnect()', async () => {
    let fail: (e: Error) => void = () => {};
    connectMock.mockImplementationOnce(() => new Promise((_r, rej) => { fail = rej; }));
    connectMock.mockResolvedValue(fakeSession());
    const b = backend();
    b.remoteConsole.retryNow!();
    await settle(10);
    await b.disconnect(); // "Local" picked while the host is unreachable
    fail(new Error('timeout'));
    await settle(60_000);
    expect(connectMock).toHaveBeenCalledTimes(1);
  });

  it('does not attach when disconnected during the session lookup', async () => {
    let answer: (s: { id: string; online: boolean }[]) => void = () => {};
    listSessionsMock.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    connectMock.mockResolvedValue(fakeSession());
    const b = backend();
    const attached = b.ramphastosSession().catch(() => 'superseded');
    await settle(0);
    await b.disconnect();
    answer([]);
    expect(await attached).toBe('superseded');
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('stays disconnected when a tail was still loading at disconnect()', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let failTail: (e: Error) => void = () => {};
    const s = fakeSession({
      invoke: vi.fn((path: string) =>
        path === '/vm/ptyTail' ? new Promise((_r, rej) => { failTail = rej; }) : Promise.resolve({ ok: true })),
    });
    connectMock.mockResolvedValueOnce(s).mockImplementation(async () => fakeSession());
    const b = backend();
    b.onOutput('p1', () => {})();
    await settle(10);
    await b.disconnect();
    failTail(new Error('connection_closed')); // what the library does to pending invokes
    await settle(60_000);
    expect(connectMock).toHaveBeenCalledTimes(1);
    vi.mocked(console.error).mockRestore();
  });

  it('numbers its invokes from a random start — the hub mixes up equal ids of two viewers', async () => {
    const [s1, s2] = [fakeSession(), fakeSession()];
    connectMock.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    const [a, b] = [backend(), backend()];
    await a.ramphastosSession();
    await b.ramphastosSession();
    expect(Math.abs(s1.invokeCounter - s2.invokeCounter)).toBeGreaterThan(1_000);
    await a.disconnect();
    await b.disconnect();
  });
});
