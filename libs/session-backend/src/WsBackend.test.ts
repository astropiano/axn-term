import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PTY_EXITED_CLOSE_CODE, WsBackend } from './WsBackend';

/** Minimal WebSocket stand-in: tests drive open/close by hand. */
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.serverClose(1000);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const decoder = new TextDecoder();

/** Next socket the backend constructs (it awaits getToken first). */
async function nextSocket(count: number): Promise<FakeWebSocket> {
  await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(count));
  return FakeWebSocket.instances[count - 1];
}

function setup() {
  const backend = new WsBackend({ url: 'ws://host/ws' });
  const exits: string[] = [];
  const subExits: string[] = [];
  const output: string[] = [];
  backend.onSessionExit((id) => exits.push(id));
  backend.onSubshellExit((id) => subExits.push(id));
  backend.onOutput('s1', (data) => output.push(decoder.decode(data)));
  return { backend, exits, subExits, output };
}

async function connect(backend: WsBackend): Promise<FakeWebSocket> {
  const created = backend.createSession('s1', { cols: 80, rows: 24 });
  const ws = await nextSocket(FakeWebSocket.instances.length + 1);
  ws.open();
  await created;
  return ws;
}

describe('WsBackend close handling', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fires session exit for the pty-exited close code', async () => {
    const { backend, exits, output } = setup();
    const ws = await connect(backend);
    ws.serverClose(PTY_EXITED_CLOSE_CODE, 'pty-exited');
    expect(exits).toEqual(['s1']);
    expect(output).toEqual([]);
  });

  it('keeps the session and writes a notice on a dropped connection', async () => {
    const { backend, exits, output } = setup();
    const ws = await connect(backend);
    ws.serverClose(1006);
    expect(exits).toEqual([]);
    expect(output).toHaveLength(1);
    expect(output[0]).toContain('connection lost');
  });

  it('treats a gateway restart (1012) or normal close as a lost connection', async () => {
    const { backend, exits, output } = setup();
    (await connect(backend)).serverClose(1012);
    (await connect(backend)).serverClose(1000);
    expect(exits).toEqual([]);
    expect(output).toHaveLength(2);
  });

  it('a failed connect does not delete the session', async () => {
    const { backend, exits, output } = setup();
    const created = backend.createSession('s1', { cols: 80, rows: 24 });
    const ws = await nextSocket(1);
    ws.onerror?.();
    ws.serverClose(1006);
    await expect(created).rejects.toThrow('WebSocket connection failed');
    expect(exits).toEqual([]);
    expect(output.join('')).toContain('connection lost');
  });

  it('a client-initiated close is neither an exit nor a lost connection', async () => {
    const { backend, exits, output } = setup();
    await connect(backend);
    backend.close('s1');
    expect(exits).toEqual([]);
    expect(output).toEqual([]);
  });

  it('sub-shells exit only on the pty-exited close code', async () => {
    const { backend, exits, subExits } = setup();
    await connect(backend);

    const lost = backend.createSubshell('t1', { parentId: 's1', cols: 80, rows: 24 });
    const lostWs = await nextSocket(2);
    lostWs.open();
    await lost;
    lostWs.serverClose(1006);
    expect(subExits).toEqual([]);

    const exited = backend.createSubshell('t2', { parentId: 's1', cols: 80, rows: 24 });
    const exitedWs = await nextSocket(3);
    exitedWs.open();
    await exited;
    exitedWs.serverClose(PTY_EXITED_CLOSE_CODE, 'pty-exited');
    expect(subExits).toEqual(['t2']);
    expect(exits).toEqual([]);
  });

  it('a session closed while its token is being fetched never opens a shell', async () => {
    let giveToken!: (t: string) => void;
    const backend = new WsBackend({
      url: 'ws://host/ws',
      getToken: () => new Promise<string>((r) => { giveToken = r; }),
    });
    const created = backend.createSession('s1', { cols: 80, rows: 24 }).catch(() => {});
    backend.close('s1'); // the user closes the tab again
    giveToken('tok');
    await new Promise((r) => setTimeout(r, 20));
    FakeWebSocket.instances.filter((w) => w.readyState === FakeWebSocket.CONNECTING).forEach((w) => w.open());
    await Promise.race([created, new Promise((r) => setTimeout(r, 20))]);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(backend.connStates()).toEqual({ open: [], connecting: [], lost: [] });
  });

  it('closing a session whose connection was lost clears its "lost" state', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    ws.serverClose(1006);
    expect(backend.connStates().lost).toEqual(['s1']);
    backend.close('s1');
    expect(backend.connStates().lost).toEqual([]);
  });

  it('a session opened again while the closed one still waits for its token gets its own shell', async () => {
    const tokens: ((t: string) => void)[] = [];
    const backend = new WsBackend({
      url: 'ws://host/ws',
      getToken: () => new Promise<string>((r) => tokens.push(r)),
    });
    const first = backend.createSession('s1', { cols: 80, rows: 24 });
    backend.close('s1');
    const second = backend.createSession('s1', { cols: 80, rows: 24 });
    tokens.forEach((give) => give('tok'));
    (await nextSocket(1)).open();
    expect([await first, await second]).toEqual([false, true]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(backend.connStates().open).toEqual(['s1']);
  });
});

describe('WsBackend control commands', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('answers a forwarded `axn-term session` line on the PTY connection, keyed by our id', async () => {
    const { backend, output } = setup();
    const ws = await connect(backend);
    const seen: { ptyId: string; line: string }[] = [];
    backend.onControlCommand((cmd) => {
      seen.push(cmd);
      return Promise.resolve({ ok: true, message: 'done' });
    });
    ws.onmessage?.({
      data: JSON.stringify({ type: 'control-command', requestId: 'r1', line: 'axn-session-summary hi' }),
    });
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(1));
    expect(seen).toEqual([{ ptyId: 's1', line: 'axn-session-summary hi' }]);
    expect(JSON.parse(ws.sent.at(-1) as string)).toEqual({
      type: 'control-reply',
      requestId: 'r1',
      ok: true,
      message: 'done',
    });
    // a control frame is never terminal output
    expect(output).toEqual([]);
  });

  it('refuses when no handler owns the PTY', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    backend.onControlCommand(() => Promise.resolve(null));
    ws.onmessage?.({ data: JSON.stringify({ type: 'control-command', requestId: 'r2', line: 'axn-x' }) });
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(1));
    expect(JSON.parse(ws.sent.at(-1) as string)).toMatchObject({ type: 'control-reply', requestId: 'r2', ok: false });
  });
});

describe('WsBackend connection lifecycle', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('concurrent connects for one id open a single socket', async () => {
    let releaseToken!: (token: string) => void;
    const token = new Promise<string>((resolve) => (releaseToken = resolve));
    const backend = new WsBackend({ url: 'ws://host/ws', getToken: () => token });

    const first = backend.createSession('s1', { cols: 80, rows: 24 });
    const second = backend.createSession('s1', { cols: 80, rows: 24 });
    releaseToken('t');
    const ws = await nextSocket(1);
    ws.open();

    expect(await first).toBe(true);
    expect(await second).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('a request the host never answers times out and leaves no pending entry', async () => {
    const { backend, output } = setup();
    const ws = await connect(backend);
    vi.useFakeTimers();

    const read = backend.readFile('s1', '/etc/hosts');
    const cwd = backend.getCwd('s1');
    vi.advanceTimersByTime(5_000);
    expect(await cwd).toBeNull();
    vi.advanceTimersByTime(90_000);
    await expect(read).rejects.toThrow('fs-read timed out');

    // A late answer is ignored rather than treated as output.
    const requestId = JSON.parse(ws.sent[1] as string).requestId;
    ws.onmessage?.({ data: JSON.stringify({ type: 'fs-read-result', requestId, ok: true }) });
    expect(output).toEqual([]);
  });

  it('an answered request clears its timeout', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    vi.useFakeTimers();

    const cwd = backend.getCwd('s1');
    const requestId = JSON.parse(ws.sent.at(-1) as string).requestId;
    ws.onmessage?.({ data: JSON.stringify({ type: 'cwd-result', requestId, ok: true, cwd: '/tmp' }) });
    expect(await cwd).toBe('/tmp');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('statPath answers null only for a path the host says is missing', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    const answer = (body: Record<string, unknown>) => {
      const requestId = JSON.parse(ws.sent.at(-1) as string).requestId;
      ws.onmessage?.({ data: JSON.stringify({ type: 'fs-stat-result', requestId, ...body }) });
    };

    const found = backend.statPath('s1', '/', 'a.md');
    answer({ ok: true, resolved: '/w/a.md', isFile: true, isDir: false });
    expect(await found).toEqual({ path: '/w/a.md', isFile: true, isDir: false });
    const dated = backend.statPath('s1', '/', 'a.md');
    answer({ ok: true, resolved: '/w/a.md', isFile: true, isDir: false, modifiedAt: 5, size: 7 });
    expect(await dated).toEqual({ path: '/w/a.md', isFile: true, isDir: false, modifiedAt: 5, size: 7 });

    const missing = backend.statPath('s1', '/', 'new.md');
    answer({ ok: false, error: 'no such file or directory', resolved: '/w/new.md' });
    expect(await missing).toBeNull();

    // A host-side failure is not "missing".
    const failed = backend.statPath('s1', '/', 'a.md');
    answer({ ok: false, error: 'helper timed out', resolved: '/w/a.md' });
    await expect(failed).rejects.toThrow('helper timed out');
  });

  it('statPath rejects when the request times out — an unanswered stat is not "missing"', async () => {
    // Regression: a timeout resolved null, and `axn-edit` then "created"
    // the file by writing it empty — truncating the existing one.
    const { backend } = setup();
    await connect(backend);
    vi.useFakeTimers();

    const stat = backend.statPath('s1', '/', 'a.md');
    const settled = expect(stat).rejects.toThrow('fs-stat timed out');
    vi.advanceTimersByTime(120_000);
    await settled;
  });
});

describe('WsBackend auth', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the token as the bearer subprotocol, never in the URL', async () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln-_x';
    const backend = new WsBackend({ url: 'ws://host/ws', getToken: () => jwt });
    void backend.createSession('s1', { cols: 80, rows: 24, cwd: '/tmp' });
    const ws = await nextSocket(1);
    expect(ws.protocols).toEqual(['axn.v1', `bearer.${jwt}`]);
    expect(ws.url).toBe('ws://host/ws?cwd=%2Ftmp');
  });

  it('offers no subprotocols without a token', async () => {
    const backend = new WsBackend({ url: 'ws://host/ws' });
    void backend.createSession('s1', { cols: 80, rows: 24 });
    const ws = await nextSocket(1);
    expect(ws.protocols).toBeUndefined();
  });
});

describe('WsBackend output flow control', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const hello = (ws: FakeWebSocket, features?: unknown) =>
    ws.onmessage?.({ data: JSON.stringify({ type: 'session', sessionId: 'srv', features }) });
  /** Control messages sent after the resize the open handler sends. */
  const controls = (ws: FakeWebSocket) =>
    ws.sent
      .filter((m): m is string => typeof m === 'string')
      .map((m) => JSON.parse(m).type as string)
      .filter((type) => type !== 'resize');

  it('sends pause and resume to a host that announced flow control', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    hello(ws, ['flow-control']);

    backend.pause('s1');
    backend.resume('s1');

    expect(controls(ws)).toEqual(['pause', 'resume']);
    expect(ws.sent.at(-1)).toBe('{"type":"resume"}');
  });

  it('sends nothing to a host that did not announce it', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    hello(ws);

    backend.pause('s1');
    backend.resume('s1');

    // An old host would type an unknown control message into the shell.
    expect(controls(ws)).toEqual([]);
    expect(backend.serverSessionId('s1')).toBe('srv');
  });

  it('ignores a hello whose features are not a list', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    hello(ws, 'flow-control-ish');

    backend.pause('s1');

    expect(controls(ws)).toEqual([]);
  });

  it('a pause asked for before the hello is sent once the host announces it', async () => {
    const { backend } = setup();
    const ws = await connect(backend);

    backend.pause('s1');
    expect(controls(ws)).toEqual([]);
    hello(ws, ['flow-control']);

    expect(controls(ws)).toEqual(['pause']);
  });

  it('a pause lifted before the hello sends nothing', async () => {
    const { backend } = setup();
    const ws = await connect(backend);

    backend.pause('s1');
    backend.resume('s1');
    hello(ws, ['flow-control']);

    expect(controls(ws)).toEqual([]);
  });

  it('does not repeat a pause or a resume', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    hello(ws, ['flow-control']);

    backend.resume('s1');
    backend.pause('s1');
    backend.pause('s1');
    backend.resume('s1');
    backend.resume('s1');

    expect(controls(ws)).toEqual(['pause', 'resume']);
  });

  it('keeps sending input while paused', async () => {
    const { backend } = setup();
    const ws = await connect(backend);
    hello(ws, ['flow-control']);

    backend.pause('s1');
    backend.write('s1', '\x03');

    expect(decoder.decode(ws.sent.at(-1) as Uint8Array)).toBe('\x03');
  });

  it('a new connection starts unpaused', async () => {
    const { backend } = setup();
    const first = await connect(backend);
    hello(first, ['flow-control']);
    backend.pause('s1');
    first.serverClose(1006);

    const second = await connect(backend);
    hello(second, ['flow-control']);
    // The scheduler's resume for the dead connection's pause is a no-op.
    backend.resume('s1');

    expect(controls(second)).toEqual([]);
  });

  it('pause and resume for an unknown session do nothing', () => {
    const { backend } = setup();
    expect(() => {
      backend.pause('nope');
      backend.resume('nope');
    }).not.toThrow();
  });
});
