import { describe, expect, it, vi } from 'vitest';

// Fake the hub client: connect() resolves with a spied authority whose
// 'ready' state already fired — mirroring the real client, where ready
// lands inside connect() before callers can subscribe.
const connectMock = vi.fn();
/** Every FakeAuthority connect() created — lets tests inspect zombies. */
const created: FakeAuthority[] = [];
class FakeAuthority {
  sessionId?: string;
  streams = new Map<number, FakeStream>();
  state = 'ready';
  invokeCb?: (i: { path: string; args: unknown[] }) => unknown;
  streamCb?: (s: FakeStream) => void;
  publishSnapshot = vi.fn();
  publishPatch = vi.fn();
  disconnect = vi.fn(async () => {});
  onInvoke(cb: FakeAuthority['invokeCb']) {
    this.invokeCb = cb;
    return () => {};
  }
  onStream(cb: (s: FakeStream) => void) {
    this.streamCb = cb;
    return () => {};
  }
  onStreamRequest() {
    return () => {};
  }
  onReady() {
    return () => {};
  }
  errorCb?: (e: { body?: { code?: string; message?: string } }) => void;
  onError(cb: FakeAuthority['errorCb']) {
    this.errorCb = cb;
    return () => {};
  }
  stateCb?: (state: string) => void;
  onStateChange(cb: (state: string) => void) {
    this.stateCb = cb;
    return () => {};
  }
}
class FakeStream {
  closed = false;
  private dataCb?: (d: Uint8Array, seq: number) => void;
  private closeCb?: (r?: string) => void;
  constructor(public name: string) {}
  onData(cb: (d: Uint8Array, seq: number) => void) {
    this.dataCb = cb;
    return this;
  }
  onClose(cb: (r?: string) => void) {
    this.closeCb = cb;
    return this;
  }
  write() {}
  close(r?: string) {
    this.closed = true;
    this.closeCb?.(r);
  }
  emit(d: Uint8Array) {
    this.dataCb?.(d, 0);
  }
}
vi.mock('ramphastos-client', () => ({
  RamphastosAuthority: class {
    static connect(url: string, opts: Record<string, unknown>) {
      const a = new FakeAuthority();
      a.sessionId = opts.sessionId as string;
      created.push(a);
      // Propagate connectMock's resolution — mockRejectedValueOnce must
      // surface as a failed connect(), not an unhandled rejection.
      return Promise.resolve(connectMock(url, opts)).then(() => a);
    }
  },
  RamphastosStream: FakeStream,
}));

const { RemoteAuthority } = await import('./RemoteAuthority.ts');

type RA = InstanceType<typeof RemoteAuthority>;
const inner = (a: RA) => (a as unknown as { authority: FakeAuthority }).authority;

function fakeBackend() {
  return {
    write: vi.fn(),
    resize: vi.fn(),
    close: vi.fn(),
    onOutput: vi.fn((_id: string, _cb: (d: Uint8Array) => void) => () => {}),
    onSessionExit: vi.fn(() => () => {}),
    createSession: vi.fn(async () => true),
    createSubshell: vi.fn(async () => true),
    getCwd: vi.fn(async () => '/home/dev'),
    getDefaultShell: vi.fn(async () => '/bin/zsh'),
    exec: vi.fn(async () => 'out'),
  };
}

const enc = (s: string) => new TextEncoder().encode(s);
const patchesFor = (auth: FakeAuthority, path: string) =>
  auth.publishPatch.mock.calls
    .map((c) => c[0] as { path: string; value: unknown }[])
    .flat()
    .filter((o) => o.path === path);

describe('RemoteAuthority', () => {
  it('reports the connected state — ready fired inside connect(), before subscriptions', async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    // Regression: lastConnState stayed 'idle' → the rail dot stayed gray.
    expect(a.remoteConsole.get().state).toBe('ready');
  });

  it('disconnects a connection that resolves after stop() — no zombie authority', async () => {
    // Regression: an effect teardown racing an in-flight connect() left
    // the resolved conn attached forever — stale model + dead subs
    // competing for _authorityConnId with the live instance corrupted
    // remote I/O (parallel authority conns to one session).
    let release: () => void = () => {};
    connectMock.mockImplementationOnce(
      () => new Promise<void>((res) => { release = res; }),
    );
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    const starting = a.start();
    await a.stop();
    release();
    await starting;
    const zombie = created[created.length - 1];
    expect(zombie.disconnect).toHaveBeenCalled();
    expect(inner(a)).toBeUndefined();
  });

  it('dedupes identical replace patches', async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    const auth = inner(a);
    const ptys = [{ id: 'p1', name: 'shell', cwd: '/x', kind: 'session' as const }];
    a.reflectPtys(ptys);
    a.reflectPtys(ptys);
    a.reflectPtys([...ptys]);
    expect(patchesFor(auth, '/ptys')).toHaveLength(1);
    a.reflectPtys([{ ...ptys[0], name: 'renamed' }]);
    expect(patchesFor(auth, '/ptys')).toHaveLength(2);
  });

  it('forwards viewer stream input to the backend (sync-back)', async () => {
    const backend = fakeBackend();
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const stream = new FakeStream('pty:p1@viewer-1');
    auth.streamCb!(stream);
    stream.emit(enc('hello\n'));
    expect(backend.write).toHaveBeenCalledWith('p1', 'hello\n');
  });

  it('keeps the last 64 KB for a late viewer, also of one larger chunk', async () => {
    const outputs: ((d: Uint8Array) => void)[] = [];
    const backend = { ...fakeBackend(), onOutput: vi.fn((_id: string, cb: (d: Uint8Array) => void) => { outputs.push(cb); return () => {}; }) };
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const tail = async () => {
      const r = (await inner(a).invokeCb!({ path: '/vm/ptyTail', args: ['p1'] })) as { data?: string };
      return atob(r.data ?? '');
    };
    const emit = (text: string) => outputs.forEach((cb) => cb(enc(text)));
    // The desktop batches output into chunks of up to 256 KB.
    emit('a'.repeat(200_000) + 'END');
    expect(await tail()).toHaveLength(64 * 1024);
    expect((await tail()).endsWith('aaaEND')).toBe(true);
    emit('more');
    expect(await tail()).toHaveLength(64 * 1024);
    expect((await tail()).endsWith('ENDmore')).toBe(true);
  });

  it('answers setPtyMeta/upsertWorkspace/setPluginState', async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }], [{ id: 'ws-a', name: 'old' }]);
    const invoke = auth.invokeCb!;

    const meta = (await invoke({
      path: '/vm/setPtyMeta',
      args: ['p1', 's-1', 'ws-a', 'renamed', null],
    })) as { ok: boolean };
    expect(meta.ok).toBe(true);
    const pty = a.remoteConsole.get().ptys.find((p) => p.id === 'p1');
    expect(pty?.name).toBe('renamed');
    expect(pty?.sessionId).toBe('s-1');

    const ws = (await invoke({ path: '/vm/upsertWorkspace', args: ['ws-a', 'new-name'] })) as { ok: boolean };
    expect(ws.ok).toBe(true);
    expect(patchesFor(auth, '/workspaces').at(-1)?.value).toContainEqual({
      id: 'ws-a',
      name: 'new-name',
    });

    const ps = (await invoke({
      path: '/vm/setPluginState',
      args: ['app:git-status', '{"x":1}'],
    })) as { ok: boolean };
    expect(ps.ok).toBe(true);
    expect(patchesFor(auth, '/pluginStates').at(-1)?.value).toContainEqual({
      key: 'app:git-status',
      data: '{"x":1}',
    });
    // empty data clears the entry
    await invoke({ path: '/vm/setPluginState', args: ['app:git-status', ''] });
    expect(patchesFor(auth, '/pluginStates').at(-1)?.value).toEqual([]);
  });

  it('surfaces a failed hello and retries instead of stranding at idle', async () => {
    // Regression: connect() threw on a denied hello → emitState never ran
    // → the rail showed 'idle' forever with no retry.
    vi.useFakeTimers();
    try {
      connectMock.mockClear();
      connectMock.mockRejectedValueOnce(new Error('hello denied'));
      connectMock.mockResolvedValueOnce(undefined);
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await expect(a.start()).rejects.toThrow('hello denied');
      expect(a.remoteConsole.get().state).toBe('failed');
      await vi.advanceTimersByTimeAsync(3000);
      expect(connectMock).toHaveBeenCalledTimes(2);
      expect(a.remoteConsole.get().state).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry after stop()', async () => {
    vi.useFakeTimers();
    try {
      connectMock.mockClear();
      connectMock.mockRejectedValueOnce(new Error('denied'));
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await expect(a.start()).rejects.toThrow();
      await a.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reclaims the session when a stale duplicate authority replaces the live conn', async () => {
    // Regression (empty mirror / authority_offline): an app effect re-run
    // can spawn a second RemoteAuthority while the first's connect() is
    // in flight; whichever hello lands last wins the session, so the
    // stale instance can supersede the live conn — and the client lib
    // closes a replaced transport without emitting 'closed'. The live
    // instance must re-hello and reclaim, else the mirror sits
    // authority-less with an empty replica for ~60s.
    vi.useFakeTimers();
    try {
      connectMock.mockClear();
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await a.start();
      const first = inner(a);
      expect(connectMock).toHaveBeenCalledTimes(1);
      first.errorCb!({ body: { code: 'authority_replaced', message: 'replaced' } });
      await vi.advanceTimersByTimeAsync(500);
      expect(connectMock).toHaveBeenCalledTimes(2);
      expect(inner(a)).not.toBe(first);
      expect(inner(a).publishSnapshot).toHaveBeenCalled();
      expect(a.remoteConsole.get().state).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stopped authority does not reclaim on authority_replaced', async () => {
    vi.useFakeTimers();
    try {
      connectMock.mockClear();
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await a.start();
      const first = inner(a);
      await a.stop();
      first.errorCb!({ body: { code: 'authority_replaced', message: 'replaced' } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connectMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('effective size is the SMALLEST claim, never the last — and relaxes on unclaim', async () => {
    // The mirrored PTY must fit every viewer: owner 200 + phone 40 → 40.
    // A later/wider claim must not grow it (that would clip the phone),
    // and releasing the small claim must restore the owner's geometry.
    const backend = fakeBackend();
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend,
      getPtySize: () => ({ cols: 200, rows: 50 }),
    });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const invoke = auth.invokeCb!;
    const resizes = () => backend.resize.mock.calls.map((c) => c.slice(1));

    await invoke({ path: '/vm/resizePty', args: ['p1', 40, 10, 'v-phone'] });
    expect(resizes()).toEqual([[40, 10]]);

    // A later, WIDER claim must not override — smallest still wins, and
    // an unchanged effective size must not rewrite the real PTY at all.
    await invoke({ path: '/vm/resizePty', args: ['p1', 120, 40, 'v-tablet'] });
    expect(resizes()).toEqual([[40, 10]]);

    // Drop the small claim → relax to min(200, 120) = 120.
    await invoke({ path: '/vm/unclaimViewport', args: ['p1', 'v-phone'] });
    expect(resizes()).toEqual([[40, 10], [120, 40]]);

    // Last claim out → back to the owner's live size.
    await invoke({ path: '/vm/unclaimViewport', args: ['p1', 'v-tablet'] });
    expect(resizes()).toEqual([[40, 10], [120, 40], [200, 50]]);
  });

  it('relaxes to the pre-claim size when no local terminal is mounted', async () => {
    // Regression: with nobody watching on the host, getPtySize is
    // undefined and the effective-size fallback read the published
    // cols/rows — which the authority itself had already shrunk via
    // reflectPtys feedback. Unclaiming then "relaxed" to the shrunk size:
    // the PTY stayed pinned at the phone's width forever.
    const backend = fakeBackend();
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend,
      getPtySize: () => undefined,
    });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const, cols: 200, rows: 50 }]);
    const invoke = auth.invokeCb!;
    const resizes = () => backend.resize.mock.calls.map((c) => c.slice(1));

    // Phone claims 40 → PTY shrinks.
    await invoke({ path: '/vm/resizePty', args: ['p1', 40, 10, 'v-phone'] });
    expect(resizes()).toEqual([[40, 10]]);

    // The shrunk size feeds back through the window-state reflect — this
    // must NOT become the relax target.
    a.reflectPtys([{ id: 'p1', kind: 'session' as const, cols: 40, rows: 10 }]);

    // Phone leaves → PTY grows back to the captured natural size.
    await invoke({ path: '/vm/unclaimViewport', args: ['p1', 'v-phone'] });
    expect(resizes()).toEqual([[40, 10], [200, 50]]);
  });

  it('owner resizes are claims too — a local relayout cannot fight a viewer', async () => {
    // Regression (the width flicker): the desktop xterm re-asserted its
    // size via a direct backend.resize on every fit/layout event while
    // applyEffectiveSize wrote min — two writers racing → 'sometimes
    // luckily the smallest wins'. Routed through claimOwnerSize the PTY
    // only ever takes min(all claims).
    const backend = fakeBackend();
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend,
      getPtySize: () => ({ cols: 200, rows: 50 }),
    });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const invoke = auth.invokeCb!;
    const resizes = () => backend.resize.mock.calls.map((c) => c.slice(1));

    // Owner lays out at 200, phone claims 40 → PTY stays 40.
    a.claimOwnerSize('p1', 200, 50);
    await invoke({ path: '/vm/resizePty', args: ['p1', 40, 10, 'v-phone'] });
    expect(resizes()).toEqual([[200, 50], [40, 10]]);

    // Owner re-asserts 200 (a fit/layout event) → deduped, no write at all.
    a.claimOwnerSize('p1', 200, 50);
    expect(resizes()).toEqual([[200, 50], [40, 10]]);

    // Owner grows to 250 → PTY still 40 — never above the smallest claim
    // (unchanged effective size: deduped, no write at all).
    a.claimOwnerSize('p1', 250, 60);
    expect(resizes()).toEqual([[200, 50], [40, 10]]);

    // Viewer leaves → owner size wins again.
    await invoke({ path: '/vm/unclaimViewport', args: ['p1', 'v-phone'] });
    expect(resizes()).toEqual([[200, 50], [40, 10], [250, 60]]);
  });

  it('pokePty repaints a claimed PTY — shrinks/restores the real size, never the claim', async () => {
    // The repaint nudge (shrink one row + restore = SIGWINCH) routed through
    // resize/claimOwnerSize is a no-op under claims: both writes clamp to
    // the SAME effective geometry, so the PTY never moves and the program
    // never repaints — post-remount screens on the host stay stale. The
    // poke resizes the REAL pty at the effective size directly.
    const backend = fakeBackend();
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend,
      getPtySize: () => ({ cols: 200, rows: 50 }),
    });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const invoke = auth.invokeCb!;
    const resizes = () => backend.resize.mock.calls.map((c) => c.slice(1));

    await invoke({ path: '/vm/resizePty', args: ['p1', 40, 10, 'v-phone'] });
    a.claimOwnerSize('p1', 200, 50);
    expect(resizes()).toEqual([[40, 10]]);

    // Owner-side poke: real PTY goes 40x10 → 40x9 → 40x10 — SIGWINCH fires
    // and the restore still lands at the claimed size.
    a.pokePty('p1');
    // A poke already in flight eats the second one (coalescing).
    a.pokePty('p1');
    await new Promise((r) => setTimeout(r, 120));
    expect(resizes()).toEqual([[40, 10], [40, 9], [40, 10]]);

    // A viewer's nudge lands via /vm/pokePty — same effective-size poke.
    await invoke({ path: '/vm/pokePty', args: ['p1'] });
    await new Promise((r) => setTimeout(r, 120));
    expect(resizes()).toEqual([[40, 10], [40, 9], [40, 10], [40, 9], [40, 10]]);

    // Unknown pty answers an error, not a poke.
    const res = (await invoke({ path: '/vm/pokePty', args: ['nope'] })) as { error?: string };
    expect(res.error).toBeTruthy();
  });

  it('tells every device the real size of a watched PTY, a poke not included', async () => {
    vi.useFakeTimers();
    try {
      const told: unknown[] = [];
      const a = new RemoteAuthority({
        url: 'ws://h', sessionId: 's1', backend: fakeBackend(),
        getPtySize: () => ({ cols: 200, rows: 50 }),
        onPtySize: (id, size) => told.push([id, size && `${size.cols}x${size.rows}`]),
      });
      await a.start();
      const auth = inner(a);
      a.reflectPtys([{ id: 'p1', kind: 'session' as const }, { id: 'p2', kind: 'session' as const }]);
      const invoke = auth.invokeCb!;
      const published = () => patchesFor(auth, '/ptySizes').map((p) => p.value);
      a.claimOwnerSize('p1', 200, 50);
      a.claimOwnerSize('p2', 200, 50);
      expect(told).toEqual([]);
      expect(published().filter((v) => Object.keys(v as object).length)).toEqual([]);

      await invoke({ path: '/vm/resizePty', args: ['p1', 40, 10, 'v-phone'] });
      await invoke({ path: '/vm/resizePty', args: ['p1', 120, 40, 'v-tablet'] });
      a.pokePty('p1');
      await vi.advanceTimersByTimeAsync(100);
      a.claimOwnerSize('p1', 250, 60);
      expect(told).toEqual([['p1', '40x10']]);
      expect(published().at(-1)).toEqual({ p1: { cols: 40, rows: 10 } });

      // The phone dies without a word, the tablet goes on.
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(10_000);
        await invoke({ path: '/vm/reportViewer', args: ['v-tablet'] });
      }
      expect(told.at(-1)).toEqual(['p1', '120x40']);
      expect(published().at(-1)).toEqual({ p1: { cols: 120, rows: 40 } });

      await invoke({ path: '/vm/unclaimViewport', args: ['p1', 'v-tablet'] });
      expect(told.slice(-2)).toEqual([['p1', '250x60'], ['p1', undefined]]);
      expect(published().at(-1)).toEqual({});
      await a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ptyTail serves the rolling output tail to EVERY attacher — second viewer is not black', async () => {
    // Regression (multi-viewer black pty): the capture buffer only filled
    // while ZERO streams were attached and the output pipe was released
    // when the last one closed — a phone attaching while a browser watched
    // (or any attach to a session whose host xterm isn't mounted, so
    // getScrollback has nothing) got no replay → black until new output.
    // PtyHost.TailSnapshot semantics: the tail fills from birth and
    // ptyTail answers it for every attacher.
    const backend = fakeBackend();
    const outputs = new Map<string, (d: Uint8Array) => void>();
    backend.onOutput = vi.fn((id: string, cb: (d: Uint8Array) => void) => {
      outputs.set(id, cb);
      return () => {};
    });
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    const auth = inner(a);
    const invoke = auth.invokeCb!;
    const tail = async () =>
      ((await invoke({ path: '/vm/ptyTail', args: ['p1'] })) as { data?: string }).data;
    const decode = (d?: string) => (d ? Buffer.from(d, 'base64').toString() : undefined);

    // Output BEFORE any viewer attaches is captured too (tail from birth).
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    outputs.get('p1')!(enc('pre-attach output\r\n'));
    expect(decode(await tail())).toBe('pre-attach output\r\n');

    // A second (third…) attach gets the same tail — not once per pty.
    expect(decode(await tail())).toBe('pre-attach output\r\n');

    // Live output keeps accumulating while a stream is attached.
    const stream = new FakeStream('pty:p1@v-1');
    auth.streamCb!(stream);
    outputs.get('p1')!(enc('live chunk\r\n'));
    expect(decode(await tail())).toBe('pre-attach output\r\nlive chunk\r\n');
  });

  it('sweeps stale viewers + their claims once the heartbeat TTL expires', async () => {
    // Regression: a dead conn never unclaims/reports again — without a
    // heartbeat TTL the roster (rail client count) and stale viewport
    // claims accumulated forever.
    vi.useFakeTimers();
    try {
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await a.start();
      const auth = inner(a);
      a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
      const invoke = auth.invokeCb!;
      const roster = () => Object.keys(a.remoteConsole.get().viewers ?? {});

      await invoke({ path: '/vm/reportViewer', args: ['v-1', 'phone', 'web'] });
      await invoke({ path: '/vm/resizePty', args: ['p1', 80, 24, 'v-1'] });
      expect(roster()).toContain('v-1');

      // Heartbeat keeps it alive through sweeps.
      await vi.advanceTimersByTimeAsync(20_000);
      await invoke({ path: '/vm/reportViewer', args: ['v-1', 'phone', 'web'] });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(roster()).toContain('v-1');

      // Silence > TTL → claim + roster entry expire.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(roster()).not.toContain('v-1');
      expect(a.remoteConsole.get().claims['p1'] ?? {}).not.toHaveProperty('v-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a streaming viewer past the TTL, drops it once the stream dies', async () => {
    vi.useFakeTimers();
    try {
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await a.start();
      const auth = inner(a);
      a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
      const roster = () => Object.keys(a.remoteConsole.get().viewers ?? {});

      // Older clients never heartbeat — a live stream proves liveness.
      const stream = new FakeStream('pty:p1@v-2');
      auth.streamCb!(stream);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(roster()).toContain('v-2');

      stream.close('gone');
      await vi.advanceTimersByTimeAsync(40_000);
      expect(roster()).not.toContain('v-2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the streams of a viewer that is gone, unless it is an older client', async () => {
    vi.useFakeTimers();
    try {
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await a.start();
      const auth = inner(a);
      a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
      const gone = new FakeStream('pty:p1@new');
      const old = new FakeStream('pty:p1@old');
      auth.streamCb!(gone);
      auth.streamCb!(old);
      await auth.invokeCb!({ path: '/vm/reportViewer', args: ['new', 'phone', 'web', true] });
      await auth.invokeCb!({ path: '/vm/reportViewer', args: ['old', 'phone', 'web'] });
      await vi.advanceTimersByTimeAsync(70_000);
      expect(gone.closed).toBe(false); // may be a hidden browser tab
      await vi.advanceTimersByTimeAsync(70_000);
      expect([gone.closed, old.closed]).toEqual([true, false]);
      expect(Object.keys(a.remoteConsole.get().viewers ?? {})).toEqual(['owner', 'old']);
      await a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes no output to a closed stream', async () => {
    let output: (d: Uint8Array) => void = () => {};
    const backend = {
      ...fakeBackend(),
      onOutput: vi.fn((_id: string, cb: (d: Uint8Array) => void) => { output = cb; return () => {}; }),
    };
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const stream = new FakeStream('pty:p1@v');
    const write = vi.spyOn(stream, 'write');
    inner(a).streamCb!(stream);
    stream.close('hidden');
    inner(a).streamCb!(stream); // the library reports closes here too
    output(enc('x'));
    expect(write).not.toHaveBeenCalled();
    await a.stop();
  });

  it('forgets its streams when the connection drops — a restarted hub reuses their ids', async () => {
    let output: (d: Uint8Array) => void = () => {};
    const backend = {
      ...fakeBackend(),
      onOutput: vi.fn((_id: string, cb: (d: Uint8Array) => void) => { output = cb; return () => {}; }),
    };
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    const stream = new FakeStream('pty:p1@v');
    const write = vi.spyOn(stream, 'write');
    auth.streams.set(1, stream);
    auth.streamCb!(stream);
    auth.stateCb!('reconnecting');
    auth.stateCb!('ready');
    output(enc('x'));
    expect(write).not.toHaveBeenCalled();
    expect(auth.streams.size).toBe(0);
    await a.stop();
  });

  it('gives the terminal its own size back when sharing stops', async () => {
    const backend = fakeBackend();
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    a.claimOwnerSize('p1', 200, 50); // the desktop's own terminal
    await inner(a).invokeCb!({ path: '/vm/resizePty', args: ['p1', 40, 20, 'phone'] });
    expect(backend.resize).toHaveBeenLastCalledWith('p1', 40, 20);
    await a.stop();
    expect(backend.resize).toHaveBeenLastCalledWith('p1', 200, 50);
  });

  it("a second browser tab closing keeps the first tab's claim", async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    const auth = inner(a);
    a.reflectPtys([{ id: 'p1', kind: 'session' as const }]);
    // Both tabs of one browser share the viewer id (localStorage).
    const [tab1, tab2] = [new FakeStream('pty:p1@browser'), new FakeStream('pty:p1@browser')];
    auth.streamCb!(tab1);
    auth.streamCb!(tab2);
    await auth.invokeCb!({ path: '/vm/resizePty', args: ['p1', 80, 24, 'browser'] });
    const claims = () => Object.keys(a.remoteConsole.get().claims['p1'] ?? {});
    tab2.close('hidden');
    expect(claims()).toContain('browser');
    tab1.close('hidden');
    expect(claims()).not.toContain('browser');
    await a.stop();
  });

  it('forgets a finished one-shot command after its output could be fetched', async () => {
    vi.useFakeTimers();
    try {
      let exit: (id: string, code: number | null) => void = () => {};
      const backend = {
        ...fakeBackend(),
        onSubshellExit: (cb: typeof exit) => { exit = cb; return () => {}; },
      };
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
      await a.start();
      const invoke = inner(a).invokeCb!;
      await invoke({ path: '/vm/createPty', args: ['x', 80, 24, 'true', '/'] });
      exit('x', 0);
      expect(await invoke({ path: '/vm/ptyTail', args: ['x'] })).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(await invoke({ path: '/vm/ptyTail', args: ['x'] })).toHaveProperty('error');
      await a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribes to exits once, however often it reconnects', async () => {
    vi.useFakeTimers();
    try {
      const live = new Set<object>();
      const backend = {
        ...fakeBackend(),
        onSessionExit: vi.fn(() => { const k = {}; live.add(k); return () => live.delete(k); }),
      };
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
      await a.start();
      for (let i = 0; i < 3; i++) {
        inner(a).stateCb!('closed');
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(backend.onSessionExit).toHaveBeenCalledTimes(4);
      expect(live.size).toBe(1);
      await a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects unknown commands and missing ptys', async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    const invoke = inner(a).invokeCb!;
    expect(((await invoke({ path: '/vm/nope', args: [] })) as { ok: boolean }).ok).toBe(false);
    expect(
      ((await invoke({ path: '/vm/setPtyMeta', args: ['ghost', 'x', null, null, null] })) as {
        ok: boolean;
      }).ok,
    ).toBe(false);
  });

  it('/vm/openSession asks the app to create a session and returns its id', async () => {
    // Viewer-driven session creation: the only legitimate "spawn" on a
    // client-authoritative host — the app opens a real session and the
    // next replica patch lands it on every device.
    const onOpenSession = vi.fn(async () => 'pty-9');
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend: fakeBackend(), onOpenSession,
    });
    await a.start();
    const invoke = inner(a).invokeCb!;
    const res = (await invoke({
      path: '/vm/openSession',
      args: ['dev session', '/repo', 'w1'],
    })) as { ok: boolean; id?: string };
    expect(res).toEqual({ ok: true, id: 'pty-9' });
    expect(onOpenSession).toHaveBeenCalledWith({
      name: 'dev session',
      cwd: '/repo',
      workspaceId: 'w1',
    });
  });

  it.each([
    ['{"shell":"fish","mainView":"agent","acpCommand":["vibe","--acp"]}',
      { shell: 'fish', mainView: 'agent', acpCommand: ['vibe', '--acp'] }],
    // Anything it does not understand is left out, never a failed request.
    ['{"shell":7,"mainView":"other","acpCommand":["vibe",1]}', {}],
    ['not json', {}],
    ['null', {}],
    [undefined, {}],
  ])('/vm/openSession passes on the view a viewer chose: %s', async (raw, view) => {
    const onOpenSession = vi.fn<(opts: unknown) => Promise<string>>(async () => 'pty-9');
    const a = new RemoteAuthority({
      url: 'ws://h', sessionId: 's1', backend: fakeBackend(), onOpenSession,
    });
    await a.start();
    const args = [null, null, 'w1', ...(raw === undefined ? [] : [raw])];
    expect(await inner(a).invokeCb!({ path: '/vm/openSession', args })).toEqual({ ok: true, id: 'pty-9' });
    expect(onOpenSession.mock.calls[0][0]).toEqual({ workspaceId: 'w1', ...view });
  });

  it('/vm/openSession answers ok:false when the app is not wired or declines', async () => {
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
    await a.start();
    const invoke = inner(a).invokeCb!;
    const res = (await invoke({ path: '/vm/openSession', args: [null, null, null] })) as {
      ok: boolean;
      error?: string;
    };
    expect(res.ok).toBe(false);
    expect(res.error).toBe('openSession unsupported');
  });

  describe('/vm/openSubShell', () => {
    const id = 'sh-01234567-89ab-cdef-0123-456789abcdef';
    const open = async (onOpenSubShell = vi.fn<(opts: unknown) => Promise<void>>(async () => {})) => {
      const onCloseSubShell = vi.fn();
      const backend = { ...fakeBackend(), onSubshellExit: vi.fn((_cb: (id: string, code: number | null) => void) => () => {}) };
      const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend, onOpenSubShell, onCloseSubShell });
      await a.start();
      const main = { id: 'p1', sessionId: 'sess-1', kind: 'session' as const };
      a.reflectPtys([main]);
      return {
        a, backend, main, onOpenSubShell, onCloseSubShell,
        ask: (...args: unknown[]) => inner(a).invokeCb!({ path: '/vm/openSubShell', args }),
      };
    };

    it('asks the app for the tab, in the size of the viewer', async () => {
      const { ask, onOpenSubShell } = await open();
      expect(await ask(id, 'sess-1', 'make', '/repo', 'build', 'claude', 44, 60)).toEqual({ ok: true });
      expect(onOpenSubShell).toHaveBeenCalledWith({
        id, sessionId: 'sess-1', command: 'make', cwd: '/repo', label: 'build', agent: 'claude', cols: 44, rows: 60,
      });
      await ask(id, 'sess-1', null, null, null, null, 'x', 1e9);
      expect(onOpenSubShell).toHaveBeenLastCalledWith({ id, sessionId: 'sess-1', cols: 80, rows: 1000 });
    });

    it.each([
      ['a foreign id', ['p2', 'sess-1'], /invalid sub-shell id/],
      ['an id that is no string', [7, 'sess-1'], /invalid sub-shell id/],
      ['an unknown session', [id, 'sess-9'], /no session 'sess-9'/],
      ['no session', [id], /no session/],
      ['a command that is no string', [id, 'sess-1', { rm: 1 }], /invalid arguments/],
      ['a cwd with a NUL', [id, 'sess-1', null, '/a\0b'], /invalid arguments/],
      ['an endless command', [id, 'sess-1', 'x'.repeat(200_000)], /invalid arguments/],
    ])('refuses %s', async (_what, args, error) => {
      const { ask, onOpenSubShell } = await open();
      expect(await ask(...args)).toEqual({ ok: false, error: expect.stringMatching(error) });
      expect(onOpenSubShell).not.toHaveBeenCalled();
    });

    it('refuses an id in use, but runs an exited sub-shell of the session again', async () => {
      const { a, ask, backend, main, onOpenSubShell } = await open();
      a.reflectPtys([main, { id, sessionId: 'sess-1', kind: 'subshell' }]);
      expect(await ask(id, 'sess-1')).toMatchObject({ ok: false, error: `'${id}' is already in use` });
      backend.onSubshellExit.mock.calls[0][0](id, 0);
      expect(await ask(id, 'sess-1', null, null, null, null, 44, 60)).toEqual({ ok: true });
      expect(onOpenSubShell).toHaveBeenCalledTimes(1);
      const ptys = patchesFor(inner(a), '/ptys').at(-1)!.value as { id: string; status: string }[];
      expect(ptys.find((p) => p.id === id)?.status).toBe('running');
    });

    it('hands the reason of the app back, and says up front whether it can', async () => {
      const { a, ask } = await open(vi.fn(async () => { throw new Error('session not found'); }));
      expect(await ask(id, 'sess-1')).toEqual({ ok: false, error: 'session not found' });
      const published = (x: RA) =>
        (x as unknown as { snapshot(): Record<string, unknown> }).snapshot().opensSubShells;
      expect(published(a)).toBe(true);
      const plain = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend: fakeBackend() });
      await plain.start();
      expect(published(plain)).toBe(false);
      expect(await inner(plain).invokeCb!({ path: '/vm/openSubShell', args: [id, 'sess-1'] }))
        .toEqual({ ok: false, error: 'openSubShell unsupported' });
    });

    it('/vm/closeSubShell closes the tab in the app', async () => {
      const { a, onCloseSubShell } = await open();
      expect(await inner(a).invokeCb!({ path: '/vm/closeSubShell', args: [id] })).toEqual({ ok: true });
      expect(onCloseSubShell).toHaveBeenCalledWith(id);
    });
  });

  it('rejects an interactive createPty on a mirrored host — no ghost spawns', async () => {
    // A viewer clicking a stale session row must never materialize a
    // detached PTY: interactive createPty (cmd absent — wire-encoded as
    // null) is refused; sessions are created in the shared model via
    // /vm/openSession.
    const backend = fakeBackend();
    const a = new RemoteAuthority({ url: 'ws://h', sessionId: 's1', backend });
    await a.start();
    const invoke = inner(a).invokeCb!;
    const res = (await invoke({
      path: '/vm/createPty',
      args: ['ghost', 80, 24, null, null],
    })) as { ok: boolean; error?: string };
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/shared model/);
    expect(backend.createSession).not.toHaveBeenCalled();
    expect(backend.createSubshell).not.toHaveBeenCalled();
  });
});
