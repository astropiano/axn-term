import { describe, expect, it, vi } from 'vitest';

const connectMock = vi.fn();
// Behaves like the real RamphastosStream: a local close() does not fire
// onClose (only a server close does), and a transport drop closes nothing.
class FakeStream {
  closed = false;
  writes: (Uint8Array | string)[] = [];
  private closeCb?: (r?: string) => void;
  private dataCb?: (d: Uint8Array) => void;
  constructor(public name: string) {}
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
    streams: new Map(),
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
      expect(s1.changeListeners()).toBe(1);

      b.remoteConsole.chooseSession!('s2');
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.disconnect).toHaveBeenCalled();
      expect(await b.ramphastosSession()).toBe(s2);
      expect(s1.changeListeners()).toBe(0);
      expect(s2.changeListeners()).toBe(1);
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
    // A refused request resolves undefined — never throws into the caller.
    invoke.mockImplementation(async (path) =>
      path === '/vm/openSession' ? { ok: false, error: 'openSession unsupported' } : { ok: true },
    );
    await expect(b.remoteConsole.openSession!({ name: 'x' })).resolves.toBeUndefined();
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
