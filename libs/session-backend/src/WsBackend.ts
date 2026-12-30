import { answerControl, pathStatFromReply } from './types.ts';
import { ScreenWakeLock } from './wakeLock.ts';
import type {
  ControlCommandHandler,
  DirEntry,
  FsResult,
  PathStat,
  PtySpawnOptions,
  RemoteConnStates,
  SessionBackend,
  SubshellSpawnOptions,
  Unsubscribe,
} from './types';
import { watchdogSocketFactory, wsTarget } from './wsAuth.ts';

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface WsConn {
  ws: WebSocket;
  pending: Map<string, PendingRequest>;
  serverSessionId?: string;
  openPromise: Promise<void>;
  /** Set when the close was initiated by this client — not a PTY exit. */
  intentionalClose?: boolean;
  /** The host's `session` hello listed `flow-control`: it understands `pause`/`resume`. */
  flowControl?: boolean;
  /** Whether the shell wants this PTY's output held back right now. */
  paused?: boolean;
}

/**
 * Feature the session host lists in its `session` hello when it understands
 * `pause`/`resume`. Hosts without it treat an unknown control message as
 * terminal input, so the two are only ever sent after seeing it.
 */
export const FLOW_CONTROL_FEATURE = 'flow-control';

/**
 * Close code the session host sends (reason `pty-exited`) when the shell
 * process exits; the gateway forwards it unchanged. Every other close is a
 * lost connection, not a shell exit.
 */
export const PTY_EXITED_CLOSE_CODE = 4001;

/** Written (dim) into a session's terminal when its connection drops. */
const CONNECTION_LOST_NOTICE =
  '\r\n\x1b[2m[axn-term: connection lost — reload to reconnect]\x1b[0m\r\n';

/**
 * A control request the host never answers is rejected after this long, so
 * the pending map cannot grow without bound. Above the host's own fs (30 s)
 * and default exec (60 s) timeouts — those still answer with an error.
 */
export const REQUEST_TIMEOUT_MS = 90_000;
/** `exec` is bounded host-side (AXN_EXEC_TIMEOUT_SECONDS, may be raised). */
const EXEC_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** cwd/fg-process are polled every second — a stuck one must give way soon. */
const POLL_REQUEST_TIMEOUT_MS = 5_000;

export interface WsBackendOptions {
  /** WebSocket URL of the gateway/session-host `/ws` endpoint. */
  url: string;
  /** Optional auth token (e.g. Keycloak), sent as the `bearer.<token>` subprotocol. */
  getToken?: () => Promise<string | undefined> | string | undefined;
  /**
   * Socket constructor override — platforms where the WebView cannot reach
   * the host (e.g. pinned TLS on Android, where self-signed wss is refused)
   * provide a native socket with the WebSocket surface.
   */
  socketFactory?: (url: string, protocols?: string | string[]) => WebSocket;
}

/**
 * SessionBackend over the session-host WebSocket protocol: binary frames
 * carry PTY output (client input is sent binary as well), JSON text frames
 * carry control messages (`session`, `resize`, `pause`/`resume`, `fs-read`/
 * `fs-write`/`fs-stat`/`cwd` and their `*-result`s). Text frames are *only* control —
 * that separation keeps terminal output that happens to be JSON from being
 * sniffed as protocol. One WS connection == one PTY session.
 */
export class WsBackend implements SessionBackend {
  private conns = new Map<string, WsConn>();
  // connect() awaits getToken() before it can register the conn; a second
  // connect() for the same id in that window must join this one, not open
  // a second socket (and a second host PTY) that nothing ever closes.
  private connecting = new Map<string, Promise<boolean>>();
  // Output listeners are keyed by client id — independent of the conn
  // instance. A StrictMode remount can replace the conn under a listener;
  // per-conn storage left the replacement with no callbacks (dead output).
  private outputListeners = new Map<string, Set<(data: Uint8Array) => void>>();
  private assignedCbs = new Set<(clientId: string, serverId: string) => void>();
  private controlHandlers = new Set<ControlCommandHandler>();

  onControlCommand(cb: ControlCommandHandler): Unsubscribe {
    this.controlHandlers.add(cb);
    return () => this.controlHandlers.delete(cb);
  }
  private closedCbs = new Map<string, Set<() => void>>();
  // Sub-shell bookkeeping: a sub-shell is just another /ws conn whose PTY was
  // spawned with a command/cwd override; parent linkage is client-side so
  // closing a session also closes its sub-shells.
  private subshells = new Set<string>();
  private parents = new Map<string, string>();
  private sessionExitCbs = new Set<(ptyId: string) => void>();
  private subshellExitCbs = new Set<(ptyId: string, exitCode: number | null) => void>();
  private anyOutputCbs = new Set<(sessionId: string, data: Uint8Array) => void>();
  private encoder = new TextEncoder();
  /** Sessions whose conn dropped without a PTY exit — 'lost' until reopened. */
  private lostSessions = new Set<string>();
  private connChangeCbs = new Set<() => void>();
  private connStatesSnap: RemoteConnStates = { open: [], connecting: [], lost: [] };
  private wakeLock: ScreenWakeLock | null = null;
  /** Assigned only where the Screen Wake Lock API exists. */
  setStayAwake?: (ptyId: string, on: boolean) => Promise<boolean>;

  constructor(private opts: WsBackendOptions) {
    // A remote session's PTY lives on the host — this keeps THIS device's
    // screen awake while it runs, the browser's only sleep inhibition.
    if (ScreenWakeLock.supported()) {
      this.wakeLock = new ScreenWakeLock();
      this.setStayAwake = (ptyId, on) => this.wakeLock!.set(ptyId, on);
    }
  }

  /** Per-session channel states — refreshed snapshot per change (#185-safe). */
  connStates(): RemoteConnStates {
    return this.connStatesSnap;
  }

  onConnChange(cb: () => void): Unsubscribe {
    this.connChangeCbs.add(cb);
    return () => this.connChangeCbs.delete(cb);
  }

  private emitConnChange(): void {
    const open: string[] = [];
    const connecting: string[] = [...this.connecting.keys()];
    for (const [id, conn] of this.conns) {
      if (conn.ws.readyState === WebSocket.OPEN) open.push(id);
      else connecting.push(id);
    }
    this.connStatesSnap = {
      open,
      connecting,
      lost: [...this.lostSessions],
    };
    for (const cb of this.connChangeCbs) cb();
  }

  /** Server-assigned session id (arrives via the `session` control message). */
  serverSessionId(clientId: string): string | undefined {
    return this.conns.get(clientId)?.serverSessionId;
  }

  /** Notified when the backend assigns a server session id for a client id. */
  onSessionAssigned(cb: (clientId: string, serverId: string) => void): Unsubscribe {
    this.assignedCbs.add(cb);
    return () => this.assignedCbs.delete(cb);
  }

  /** Notified when a session's connection closes. */
  onSessionClosed(clientId: string, cb: () => void): Unsubscribe {
    let set = this.closedCbs.get(clientId);
    if (!set) this.closedCbs.set(clientId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  async createSession(clientId: string, opts: PtySpawnOptions): Promise<boolean> {
    return this.connect(clientId, opts);
  }

  private async connect(
    clientId: string,
    opts: PtySpawnOptions & { command?: string },
  ): Promise<boolean> {
    const inFlight = this.connecting.get(clientId);
    if (inFlight) {
      await inFlight;
      return false;
    }
    const existing = this.conns.get(clientId);
    if (existing && existing.ws.readyState <= WebSocket.OPEN) {
      await existing.openPromise;
      return false;
    }
    const attempt = this.openConn(clientId, opts);
    this.connecting.set(clientId, attempt);
    this.emitConnChange();
    try {
      return await attempt;
    } finally {
      if (this.connecting.get(clientId) === attempt) {
        this.connecting.delete(clientId);
        this.emitConnChange();
      }
    }
  }

  private async openConn(
    clientId: string,
    opts: PtySpawnOptions & { command?: string },
  ): Promise<boolean> {

    let url = this.opts.url;
    const params = new URLSearchParams();
    const token = await this.opts.getToken?.();
    if (opts.command) params.set('cmd', opts.command);
    if (opts.cwd) params.set('cwd', opts.cwd);
    if (opts.sandboxContainer) params.set('container', opts.sandboxContainer);
    const qs = params.toString();
    if (qs) url += `${url.includes('?') ? '&' : '?'}${qs}`;

    // The token rides Sec-WebSocket-Protocol, never the URL (access logs).
    const target = wsTarget(url, token);
    const ws = watchdogSocketFactory(
      this.opts.socketFactory ??
        ((u, p) => (p ? new WebSocket(u, p) : new WebSocket(u))),
    )(target.url, target.protocols);
    // PTY output arrives as binary — deliver bytes, never Blob objects.
    ws.binaryType = 'arraybuffer';
    const conn: WsConn = {
      ws,
      pending: new Map(),
      openPromise: Promise.resolve(),
    };
    let rejectOpen: (e: Error) => void = () => {};
    conn.openPromise = new Promise<void>((resolve, reject) => {
      rejectOpen = reject;
      ws.onopen = () => {
        this.lostSessions.delete(clientId);
        ws.send(JSON.stringify({ type: 'resize', cols: opts.cols, rows: opts.rows }));
        this.emitConnChange();
        resolve();
      };
      ws.onerror = () => reject(new Error('WebSocket connection failed'));
    });
    ws.onmessage = (event) => this.handleMessage(clientId, conn, event);
    ws.onclose = (event) => {
      // A close before open (watchdog kill, refused upgrade) must settle the
      // promise too — onerror isn't guaranteed on a manual CONNECTING close.
      rejectOpen(new Error('WebSocket closed during handshake'));
      for (const p of conn.pending.values()) p.reject(new Error('session closed'));
      conn.pending.clear();
      // A remount may already have created a replacement conn — only treat
      // this close as the session's death when the conn is still current.
      if (this.conns.get(clientId) !== conn) return;
      this.conns.delete(clientId);
      for (const cb of this.closedCbs.get(clientId) ?? []) cb();
      // Client-initiated closes (unmount, page unload, explicit close) are
      // not exits.
      if (conn.intentionalClose) {
        void this.wakeLock?.set(clientId, false);
        this.emitConnChange();
        return;
      }
      // Only the session host's PTY_EXITED_CLOSE_CODE (forwarded by the
      // gateway) means the shell exited. Anything else — network drop,
      // gateway restart, failed connect — keeps the session and tells the
      // user in its terminal instead of deleting it.
      if (event.code !== PTY_EXITED_CLOSE_CODE) {
        this.lostSessions.add(clientId);
        this.emitConnChange();
        const notice = this.encoder.encode(CONNECTION_LOST_NOTICE);
        for (const cb of this.outputListeners.get(clientId) ?? []) cb(notice);
        return;
      }
      this.emitConnChange();
      // PTY exit: session conns surface `session-exited`, sub-shell conns
      // `subshell-exited` (exit code unknown over WS). Its wake-lock claim
      // dies with it.
      void this.wakeLock?.set(clientId, false);
      if (this.subshells.has(clientId)) {
        this.subshells.delete(clientId);
        this.parents.delete(clientId);
        for (const cb of this.subshellExitCbs) cb(clientId, null);
      } else {
        for (const cb of this.sessionExitCbs) cb(clientId);
      }
    };
    this.conns.set(clientId, conn);
    await conn.openPromise;
    return true;
  }

  write(clientId: string, data: string): void {
    const ws = this.conns.get(clientId)?.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(this.encoder.encode(data));
  }

  resize(clientId: string, cols: number, rows: number): void {
    const ws = this.conns.get(clientId)?.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    }
  }

  /**
   * Output flow control: the host stops sending this PTY's output to this
   * connection until `resume` (input keeps flowing — Ctrl-C gets through).
   * Does nothing against a host that never announced `flow-control`.
   */
  pause(clientId: string): void {
    this.setPaused(clientId, true);
  }

  resume(clientId: string): void {
    this.setPaused(clientId, false);
  }

  private setPaused(clientId: string, paused: boolean): void {
    const conn = this.conns.get(clientId);
    if (!conn || (conn.paused ?? false) === paused) return;
    conn.paused = paused;
    this.sendFlow(conn);
  }

  private sendFlow(conn: WsConn): void {
    if (!conn.flowControl || conn.ws.readyState !== WebSocket.OPEN) return;
    conn.ws.send(JSON.stringify({ type: conn.paused ? 'pause' : 'resume' }));
  }

  close(clientId: string): void {
    const conn = this.conns.get(clientId);
    if (!conn) return;
    conn.intentionalClose = true;
    conn.ws.close();
    // Closing a session also closes its sub-shell PTYs (client-side parent
    // tracking — the desktop backend does this via parent_id links).
    for (const [childId, parentId] of this.parents) {
      if (parentId === clientId) this.close(childId);
    }
  }

  onOutput(clientId: string, cb: (data: Uint8Array) => void): Unsubscribe {
    let set = this.outputListeners.get(clientId);
    if (!set) this.outputListeners.set(clientId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  private request(
    clientId: string,
    type: string,
    extra: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const conn = this.conns.get(clientId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('session not connected'));
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(requestId);
        reject(new Error(`${type} timed out`));
      }, timeoutMs);
      conn.pending.set(requestId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        conn.ws.send(JSON.stringify({ type, requestId, ...extra }));
      } catch (e) {
        clearTimeout(timer);
        conn.pending.delete(requestId);
        reject(e);
      }
    });
  }

  async readFile(clientId: string, path: string): Promise<FsResult> {
    const msg = await this.request(clientId, 'fs-read', { path });
    return {
      ok: msg.ok === true,
      contents: msg.contents as string,
      error: msg.error as string,
      resolved: msg.resolved as string,
    };
  }

  async writeFile(clientId: string, path: string, contents: string): Promise<FsResult> {
    const msg = await this.request(clientId, 'fs-write', { path, contents });
    return { ok: msg.ok === true, error: msg.error as string, resolved: msg.resolved as string };
  }

  async statPath(clientId: string, _cwd: string, path: string): Promise<PathStat | null> {
    return pathStatFromReply(await this.request(clientId, 'fs-stat', { path }));
  }

  async getCwd(clientId: string): Promise<string | null> {
    try {
      const msg = await this.request(clientId, 'cwd', {}, POLL_REQUEST_TIMEOUT_MS);
      return msg.ok === true ? (msg.cwd as string) : null;
    } catch {
      return null;
    }
  }

  async getForegroundProcess(clientId: string): Promise<string | null> {
    try {
      const msg = await this.request(clientId, 'fg-process', {}, POLL_REQUEST_TIMEOUT_MS);
      return msg.ok === true ? ((msg.process as string) ?? null) : null;
    } catch {
      return null;
    }
  }

  /** `sh -c` in the session host, resolved against the PTY's live cwd. */
  async exec(clientId: string, command: string, cwd?: string): Promise<string> {
    const msg = await this.request(clientId, 'exec', { command, cwd }, EXEC_REQUEST_TIMEOUT_MS);
    if (msg.ok !== true) throw new Error((msg.error as string) ?? 'exec failed');
    return ((msg.stdout as string) ?? '').trimEnd();
  }

  /** Which of `names` resolve on the session host's PATH (`command -v`). */
  async resolveProcess(clientId: string, names: string[]): Promise<Record<string, boolean>> {
    const probe = names.filter((n) => /^[A-Za-z0-9._-]+$/.test(n));
    const result = Object.fromEntries(names.map((n) => [n, false]));
    if (probe.length === 0) return result;
    try {
      const out = await this.exec(
        clientId,
        `for c in ${probe.join(' ')}; do command -v "$c" >/dev/null 2>&1 && echo "$c"; done`,
      );
      for (const line of out.split('\n')) {
        const name = line.trim();
        if (name in result) result[name] = true;
      }
    } catch {
      // A host that cannot exec reports nothing — detection skips it.
    }
    return result;
  }

  /** `git` argv (no shell) in `cwd`. */
  async execGit(clientId: string, cwd: string, args: string[]): Promise<string> {
    const msg = await this.request(
      clientId,
      'exec',
      { argv: ['git', ...args], cwd },
      EXEC_REQUEST_TIMEOUT_MS,
    );
    if (msg.ok !== true) throw new Error((msg.error as string) ?? 'git failed');
    return (msg.stdout as string) ?? '';
  }

  async listDir(clientId: string, path: string): Promise<DirEntry[]> {
    const msg = await this.request(clientId, 'fs-list', { path });
    if (msg.ok !== true) throw new Error((msg.error as string) ?? 'fs-list failed');
    return msg.entries as DirEntry[];
  }

  async mkdir(clientId: string, path: string): Promise<void> {
    const msg = await this.request(clientId, 'fs-mkdir', { path });
    if (msg.ok !== true) throw new Error((msg.error as string) ?? 'fs-mkdir failed');
  }

  async fsExists(clientId: string, path: string): Promise<boolean> {
    try {
      const msg = await this.request(clientId, 'fs-stat', { path });
      return msg.ok === true;
    } catch {
      return false;
    }
  }

  async readBytes(clientId: string, path: string): Promise<Uint8Array> {
    const msg = await this.request(clientId, 'fs-read', { path, encoding: 'base64' });
    if (msg.ok !== true) throw new Error((msg.error as string) ?? 'fs-read failed');
    const binary = atob(msg.contents as string);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /**
   * A sub-shell is a second /ws conn; `?cmd=`/`?cwd=` tell the session host
   * to spawn a different command/directory for this PTY.
   */
  async createSubshell(ptyId: string, opts: SubshellSpawnOptions): Promise<boolean> {
    this.subshells.add(ptyId);
    this.parents.set(ptyId, opts.parentId);
    try {
      return await this.connect(ptyId, {
        cols: opts.cols,
        rows: opts.rows,
        command: opts.command,
        cwd: opts.cwd,
        sandboxContainer: opts.sandboxContainer,
      });
    } catch (e) {
      this.subshells.delete(ptyId);
      this.parents.delete(ptyId);
      throw e;
    }
  }

  /**
   * Client-side reparent: only affects which conn's close cascades to this
   * sub-shell. The remote PTY graph has no parent links.
   */
  setSubshellParent(subshellId: string, parentId: string | null): void {
    if (parentId === null) {
      this.parents.delete(subshellId);
      this.subshells.delete(subshellId);
    } else {
      this.parents.set(subshellId, parentId);
    }
  }

  onSessionExit(cb: (ptyId: string) => void): Unsubscribe {
    this.sessionExitCbs.add(cb);
    return () => this.sessionExitCbs.delete(cb);
  }

  onSubshellExit(cb: (ptyId: string, exitCode: number | null) => void): Unsubscribe {
    this.subshellExitCbs.add(cb);
    return () => this.subshellExitCbs.delete(cb);
  }

  onAnyOutput(cb: (sessionId: string, data: Uint8Array) => void): Unsubscribe {
    this.anyOutputCbs.add(cb);
    return () => this.anyOutputCbs.delete(cb);
  }

  private handleMessage(clientId: string, conn: WsConn, event: MessageEvent): void {
    // Binary frame = PTY output. It bypasses JSON sniffing entirely, so a
    // program printing {"type":"control-command",…} just shows up as text —
    // output can neither be swallowed as protocol nor inject a command.
    if (event.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(event.data);
      for (const cb of this.outputListeners.get(clientId) ?? []) cb(bytes);
      for (const cb of this.anyOutputCbs) cb(clientId, bytes);
      return;
    }
    if (typeof event.data !== 'string') return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'session' && typeof msg.sessionId === 'string') {
        conn.serverSessionId = msg.sessionId;
        if (Array.isArray(msg.features) && msg.features.includes(FLOW_CONTROL_FEATURE)) {
          conn.flowControl = true;
          // A pause asked for before the hello arrived takes effect now.
          if (conn.paused) this.sendFlow(conn);
        }
        for (const cb of this.assignedCbs) cb(clientId, msg.sessionId);
        return;
      }
      // `axn-term session …` from inside this PTY (host ControlBroker): the
      // frame arrives on this PTY's own connection, so it is ours by id.
      if (msg.type === 'control-command' && typeof msg.requestId === 'string' && typeof msg.line === 'string') {
        const requestId = msg.requestId;
        void answerControl(this.controlHandlers, { ptyId: clientId, line: msg.line }).then((reply) => {
          if (conn.ws.readyState === WebSocket.OPEN) {
            conn.ws.send(JSON.stringify({ type: 'control-reply', requestId, ...reply }));
          }
        });
        return;
      }
      if (typeof msg.type === 'string' && msg.type.endsWith('-result') && msg.requestId) {
        const p = conn.pending.get(msg.requestId);
        if (p) {
          conn.pending.delete(msg.requestId);
          p.resolve(msg);
        }
        return;
      }
    } catch {
      // not JSON — PTY output below
    }
    // Unmatched text: treated as output for backward compatibility with
    // session hosts that still send PTY output as text frames.
    const bytes = this.encoder.encode(event.data);
    for (const cb of this.outputListeners.get(clientId) ?? []) cb(bytes);
    for (const cb of this.anyOutputCbs) cb(clientId, bytes);
  }
}


