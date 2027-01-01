import { RamphastosError, RamphastosSession, RamphastosStream } from 'ramphastos-client';
import { answerControl, pathStatFromReply } from './types.ts';
import { watchdogSocketFactory, withWebSocketProtocols, wsTarget } from './wsAuth.ts';
import { SharedPtySizes } from './sharedPtySizes.ts';
import { listRemoteSessions, scopeSessionId, type RemoteSessionInfo } from './remoteScope.ts';
import type {
  ControlCommandHandler,
  DirEntry,
  FsResult,
  PathStat,
  PtySize,
  PtySpawnOptions,
  RemoteConsole,
  RemoteConsoleSnapshot,
  SessionBackend,
  SessionOpenRequest,
  SubShellOpenRequest,
  SubshellSpawnOptions,
  Unsubscribe,
} from './types';

export interface RemoteBackendOptions {
  /**
   * Ramphastos hub URL — session-host direct (`http://<host>:7682/ramphastos`)
   * or through the gateway (`ws(s)://<gateway>/ramphastos`).
   */
  url: string;
  /** Optional auth token for the hello handshake (`auth` field). */
  getToken?: () => Promise<string | undefined> | string | undefined;
  /**
   * Reattach/pin a session id — e.g. a persisted id so a reload keeps the
   * same projection. The assigned id is readable via `sessionId`.
   */
  sessionId?: string;
  /** "controller" (default, interactive) or "viewer" (watch-only). */
  role?: 'controller' | 'viewer';
  /** Display name this device reports into the /viewers roster. */
  viewerName?: string;
  /**
   * Set when `url` goes through a proxy that forwards WebSocket frames only
   * (the axn-term gateway) — skips the SignalR negotiate POST.
   */
  webSocketOnly?: boolean;
  /**
   * Socket impl for the hub connection — embedded hosts present a
   * self-signed cert the WebView can't verify, so native clients hand in
   * the pinned transport. Replaces `globalThis.WebSocket` while the
   * connection is built (same mechanism as `withWebSocketProtocols`).
   */
  webSocketImpl?: (url: string, protocols?: string[]) => WebSocket;
  /**
   * Fetch impl for `/remote/sessions` discovery — same pinning reason as
   * `webSocketImpl` (embedded host, self-signed https).
   */
  fetchImpl?: typeof fetch;
}

interface PtyEntry {
  stream?: RamphastosStream;
  intentionalClose?: boolean;
  /** Stream closed because the tab was hidden — re-pull when shown. */
  released?: boolean;
  /** Stream died with the transport or the authority — re-pull once back. */
  lost?: boolean;
  /** Tail replay + stream re-pull in flight; a newer run replaces it. */
  reacquiring?: object;
}

/** RIS — clears screen and scrollback before a re-acquire replays the tail. */
const RESET = '\x1bc';

/**
 * Auth-classified connect failures — a denied hello or a refused token
 * mint. Backoff retries can't fix them (the credential itself is dead),
 * so the status UI shows sign-in/re-pair instead of a futile retry.
 */
/** The authority died mid-session: invokes/stream-opens reject with an
 *  `authority_offline` code (RamphastosError body, result body, or its
 *  message). Distinct from transport loss — the hub conn is still up. */
function isAuthorityOfflineError(e: unknown): boolean {
  if (e instanceof RamphastosError && e.body.code === 'authority_offline') return true;
  const code =
    typeof e === 'object' && e !== null
      ? ((e as { code?: unknown; error?: unknown }).code ??
        (e as { error?: unknown }).error)
      : undefined;
  if (typeof code === 'string' && code === 'authority_offline') return true;
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  return /authority_offline|authority[ -]?offline/i.test(msg);
}

function classifyRemoteConnError(e: unknown): 'auth' | undefined {
  const msg = e instanceof Error ? e.message : String(e);
  return /forbidden|unauthorized|unauthenticated|\b40[13]\b|denied|rejected/i.test(msg)
    ? 'auth'
    : undefined;
}

/** A connect attempt overtaken by chooseSession/disconnect. */
class SupersededError extends Error {
  constructor() {
    super('remote connect superseded');
  }
}

/** Discovery answered, but nothing is mirrored for this account (yet). */
class NoMirrorError extends Error {}

/** Per-device viewer identity — stable across reloads (localStorage) so a
 *  refreshed page reattaches as the same roster/claims entry instead of
 *  ghosting the roster with a new id every load. */
function loadViewerId(): string {
  const KEY = 'axn-term:viewer-id';
  try {
    const existing = localStorage.getItem(KEY);
    if (existing) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

/**
 * SessionBackend over Ramphastos: one multiplexed SignalR connection to a
 * session host (server-authoritative `AxnHostVm`) or, later, a mirrored
 * desktop session — the wire is identical either way.
 *
 * Mapping: `createSession` → `createPty` command (idempotent — reattaches to
 * a live remote PTY); PTY IO rides the server-announced `pty:<id>` duplex
 * stream (write upstream = keystrokes, frames downstream = output); the
 * fs/exec/cwd/fg/tty surface maps to per-pty commands.
 */
export class RemoteBackend implements SessionBackend {
  private session?: RamphastosSession;
  private connectPromise?: Promise<RamphastosSession>;
  private ptys = new Map<string, PtyEntry>();

  private outputListeners = new Map<string, Set<(data: Uint8Array) => void>>();
  private anyOutputCbs = new Set<(sessionId: string, data: Uint8Array) => void>();
  // Input typed before the pty stream lands: queued per-pty, flushed on
  // adoptStream. Unbounded only while detached — a reconnecting client
  // still types and every keystroke must reach the PTY.
  private pendingWrites = new Map<string, string[]>();
  private closedCbs = new Map<string, Set<() => void>>();
  private sessionExitCbs = new Set<(ptyId: string) => void>();
  private subshellExitCbs = new Set<(ptyId: string, exitCode: number | null) => void>();
  private subshells = new Set<string>();
  /** Sub-shells the authority is starting for us — not to be attached yet. */
  private opening = new Map<string, Promise<void>>();
  /** Those whose first stream waits for the tail. */
  private untailed = new Set<string>();
  /** Sub-shells opened from here whose exit was not reported yet. */
  private openedHere = new Set<string>();
  /** Sub-shells whose exit was reported here — a new spawn runs them again. */
  private exitedHere = new Set<string>();
  private hostOpensSubShells?: boolean;
  private parents = new Map<string, string>();
  private remoteSpawned = new Set<string>();
  /** This device's identity in the per-session width-claims/roster
   *  collections — persisted so a page reload reattaches as the same
   *  viewer instead of ghosting the roster with a fresh id each time. */
  private viewerId = loadViewerId();
  /** Liveness ping — the authority expires viewers that stop reporting. */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private streamWaiters = new Map<string, { resolve: (s: RamphastosStream) => void; reject: (e: Error) => void }[]>();
  /** pty id → session a pull is running on (one pull per id per session). */
  private pulls = new Map<string, RamphastosSession>();
  /** Bumped by chooseSession/disconnect — an older attempt is dropped. */
  private connectGen = 0;
  /** Bumped by disconnect — what was still running must not reconnect. */
  private disconnects = 0;
  /** Streams of the dropped session (wire id → name). The hub keeps a
   *  viewer's streams when it leaves and announces them on the next attach. */
  private leftovers = new Map<number, string>();

  private opts: RemoteBackendOptions;

  constructor(opts: RemoteBackendOptions) {
    this.opts = opts;
  }

  /** The session id the hub assigned (or reattached to). */
  get sessionId(): string | undefined {
    return this.session?.sessionId;
  }

  /**
   * The connected RamphastosSession — exposes the replicated model (vm())
   * for mirror-state stores driving remote-session UIs.
   */
  ramphastosSession(): Promise<RamphastosSession> {
    return this.connect();
  }

  /** WsBackend parity: the server-side id IS the client-supplied pty id. */
  serverSessionId(clientId: string): string | undefined {
    return this.ptys.has(clientId) ? clientId : undefined;
  }

  // ---- remote console (viewer-side mirror of RemoteAuthority's) ----

  private consoleCbs = new Set<() => void>();
  private consoleUnsub: (() => void) | undefined;
  private consoleSession: RamphastosSession | undefined;
  private consoleSnapshot: RemoteConsoleSnapshot = {
    role: 'viewer', state: 'idle', ptys: [], claims: {},
  };
  /** Reconnect bookkeeping — a dropped transport retries with backoff. */
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  /** Viewport-claim coalescing — see queueClaim. */
  private claimPending = new Map<string, { cols: number; rows: number }>();
  private claimSent = new Map<string, { cols: number; rows: number }>();
  private claimTimer?: ReturnType<typeof setTimeout>;
  private connErrorKind?: 'unreachable' | 'ws-broken' | 'auth' | 'authority-offline';
  /** Mirrored sessions this account owns (filled by discovery). */
  private availableSessions: RemoteSessionInfo[] = [];
  /** Console state while no session is attached. */
  private downState: 'idle' | 'reconnecting' | 'closed' = 'idle';
  private downSince = 0;
  private attachedAt = 0;
  /** Polls discovery while the authority is offline — the transport is
   *  fine, only the desktop went away, so reconnect machinery doesn't
   *  apply. Fires when the mirrored session reports online again. */
  private authorityProbe?: ReturnType<typeof setInterval>;
  /** The unscoped session id we're attached to (for probe matching). */
  private attachedSessionId?: string;

  /**
   * Viewer-side read of the shared `/viewportClaims` + published ptys —
   * same shape the desktop authority's RemoteConsole exposes, so one
   * console UI renders on host and clients alike.
   */
  readonly remoteConsole: RemoteConsole = {
    get: () => this.consoleSnapshot,
    subscribe: (cb) => {
      this.consoleCbs.add(cb);
      this.ensureConsoleFeed();
      return () => this.consoleCbs.delete(cb);
    },
    setViewportPaused: (paused) => this.setViewportPaused(paused),
    retryNow: () => this.retryNow(),
    chooseSession: (id) => this.chooseSession(id),
    openSession: (opts) => this.requestSessionOpen(opts),
    opensSubShells: () => this.opensSubShells(),
    openSubShell: (opts) => this.requestSubShell(opts),
    closeSubShell: (id) => {
      void this.invoke('closeSubShell', id).catch(() => {});
    },
  };

  private ensureConsoleFeed(): void {
    if (this.consoleSession && this.consoleSession === this.session) return;
    void this.connect().then((session) => {
      if (session === this.session && this.consoleCbs.size) this.bindConsole(session);
    }).catch((e) => {
      if (!this.consoleCbs.size) return;
      this.connErrorKind = classifyRemoteConnError(e) ?? this.connErrorKind;
      this.scheduleReconnect();
      this.refreshConsole();
    });
  }

  /** Feed the console from `session` — rebinding drops the old feed. */
  private bindConsole(session: RamphastosSession): void {
    if (this.consoleSession === session) return;
    this.unbindConsole();
    this.consoleSession = session;
    const unModel = session.onChange(() => this.refreshConsole());
    const unState = session.onStateChange?.(() => this.refreshConsole()) ?? (() => {});
    this.consoleUnsub = () => { unModel(); unState(); };
    this.refreshConsole();
  }

  private unbindConsole(): void {
    this.consoleUnsub?.();
    this.consoleUnsub = undefined;
    this.consoleSession = undefined;
  }

  private refreshConsole(): void {
    const session = this.session;
    const vm = session?.vm() as Record<string, unknown> | undefined;
    const ptys = Array.isArray(vm?.ptys) ? (vm!.ptys as Record<string, unknown>[]) : [];
    const claims =
      (vm?.viewportClaims as RemoteConsoleSnapshot['claims'] | undefined) ?? {};
    // The authority's attention digest rides the shared plugin-state plane
    // (`app:attention`) — surfaced here for the per-remote rail dot.
    let attention: RemoteConsoleSnapshot['attention'];
    for (const ps of (vm?.pluginStates as { key?: string; data?: string }[] | undefined) ?? []) {
      if (ps?.key !== 'app:attention' || typeof ps.data !== 'string' || !ps.data) continue;
      try {
        const items = (JSON.parse(ps.data) as { items?: { level?: string }[] }).items ?? [];
        attention = {
          count: items.length,
          hasCritical: items.some((i) => i.level === 'critical' || !i.level),
        };
      } catch { /* opaque */ }
    }
    // Keep naming the host we lost — "Connecting to <host>".
    const known = session ? undefined : this.consoleSnapshot;
    this.consoleSnapshot = {
      role: 'viewer',
      state: session?.state ?? this.downState,
      hostName: (vm?.hostname as string | undefined) ?? known?.hostName,
      hostDevice: (vm?.device as string | undefined) ?? known?.hostDevice,
      selfViewerId: this.viewerId,
      ptys: ptys.map((p) => ({
        id: String(p.id),
        name: p.name === undefined ? undefined : String(p.name),
        sessionId: p.sessionId === undefined ? undefined : String(p.sessionId),
        cols: typeof p.cols === 'number' ? p.cols : undefined,
        rows: typeof p.rows === 'number' ? p.rows : undefined,
      })),
      claims,
      viewers:
        (vm?.viewers as RemoteConsoleSnapshot['viewers'] | undefined) ?? {},
      paused: this.viewportPaused,
      errorKind: this.connErrorKind,
      retrying: this.reconnectTimer !== undefined,
      sessions: this.availableSessions.length
        ? this.availableSessions.map((s) => ({ id: s.id, online: s.online }))
        : undefined,
      sessionId: session?.sessionId ?? this.opts.sessionId,
      authorityUrl: this.opts.url,
      attention,
    };
    for (const cb of this.consoleCbs) cb();
  }

  /** Backoff reconnect: 1s → 30s cap + jitter. A failed attempt probes the
   *  hub over HTTP to classify the failure (server down vs WS path broken),
   *  then reschedules. `retryNow` skips the wait (overlay button). */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const base = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.tryConnect();
    }, base + Math.random() * 500);
  }

  private tryConnect(): void {
    const disconnects = this.disconnects;
    void this.connect()
      .then(() => this.refreshConsole())
      .catch(async (e) => {
        // No mirror (any more) is not a failure of the connection.
        const kind =
          e instanceof NoMirrorError
            ? this.attachedSessionId ? 'authority-offline' : undefined
            : classifyRemoteConnError(e) ?? (await this.probe());
        if (disconnects !== this.disconnects || this.session) return;
        // A short drop is not an outage — keep reconnecting for a while.
        const brief = this.downState === 'reconnecting' && Date.now() - this.downSince < 8_000;
        if (!brief || kind === 'auth') {
          this.connErrorKind = kind;
          this.downState = kind ? 'closed' : 'idle';
        }
        this.refreshConsole();
        this.scheduleReconnect();
      });
  }

  private retryNow(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    // Really now — an in-flight connect is reused, a waiting backoff is
    // skipped (rescheduling the timer would just wait it out again).
    this.tryConnect();
  }

  /** HTTP reachability of the hub — a response (even 4xx) means the server
   *  is up and the WS path is broken; nothing means the hub is down. */
  private async probe(): Promise<'unreachable' | 'ws-broken'> {
    try {
      const http = this.opts.url.replace(/^ws/, 'http');
      await fetch(http, { signal: AbortSignal.timeout(3_000) });
      return 'ws-broken';
    } catch {
      return 'unreachable';
    }
  }

  /** The desktop left while the hub transport stayed up: every stream pull
   *  and invoke fails `authority_offline` and terminals freeze silently.
   *  Surface it as a conn state and poll discovery until the session's
   *  authority reports online again — reconnect() is the wrong tool (the
   *  transport is fine and re-attach hits the same dead authority). */
  private markAuthorityOffline(): void {
    if (this.connErrorKind === 'authority-offline') return;
    this.connErrorKind = 'authority-offline';
    this.refreshConsole();
    if (this.authorityProbe) return;
    this.authorityProbe = setInterval(() => void this.probeAuthority(), 5_000);
    void this.probeAuthority();
  }

  /** Discovery ids are account-scoped (`sub/name`) — a pinned attach may
   *  hold the bare name; match either form. */
  private findSessionRecord(id: string | undefined): RemoteSessionInfo | undefined {
    if (!id) return undefined;
    return this.availableSessions.find((s) => s.id === id || s.id.endsWith(`/${id}`));
  }

  private async probeAuthority(): Promise<void> {
    const id = this.attachedSessionId;
    if (!id) return;
    try {
      const token = await this.opts.getToken?.();
      const sessions = await listRemoteSessions(
        this.opts.url,
        token,
        this.opts.fetchImpl ?? fetch,
      );
      this.availableSessions = sessions;
      const record = this.findSessionRecord(id);
      if (record?.online) {
        this.authorityRecovered();
        return;
      }
      // Our record vanished entirely (hub dropped it): it can never come
      // back online. When exactly one other session is online there is no
      // ambiguity about where to go — hop instead of waiting on a corpse.
      if (!record) {
        const online = sessions.filter((s) => s.online);
        if (online.length === 1) this.chooseSession(online[0].id);
      }
    } catch {
      // Hub unreachable too — keep polling; the transport watchdog owns
      // that state and the probe can't distinguish authority vs hub down.
    }
  }

  private authorityRecovered(): void {
    if (this.authorityProbe) {
      clearInterval(this.authorityProbe);
      this.authorityProbe = undefined;
    }
    if (this.connErrorKind === 'authority-offline') this.connErrorKind = undefined;
    const session = this.session;
    if (session) {
      // Streams died with the authority — mark for re-pull.
      this.dropStreams(session, true);
      this.resumeStreams(session);
    }
    this.refreshConsole();
  }

  private stopAuthorityProbe(): void {
    if (this.authorityProbe) clearInterval(this.authorityProbe);
    this.authorityProbe = undefined;
    if (this.connErrorKind === 'authority-offline') this.connErrorKind = undefined;
  }

  /** Attach to a different mirrored session (console picker). */
  private chooseSession(id: string): void {
    const old = this.session;
    this.opts.sessionId = id;
    this.session = undefined;
    this.attachedSessionId = undefined;
    this.stopAuthorityProbe();
    this.connectPromise = undefined;
    this.connectGen++;
    // The old desktop's streams, waiters and queued input don't carry over.
    this.dropStreams(old, false);
    this.leftovers.clear();
    for (const [, waiters] of this.streamWaiters)
      for (const w of waiters) w.reject(new Error('remote session switched'));
    this.streamWaiters.clear();
    this.pendingWrites.clear();
    this.tailsFetched.clear();
    this.unbindConsole();
    if (old) void old.disconnect().catch(() => {});
    this.consoleSnapshot = { ...this.consoleSnapshot, hostName: undefined, hostDevice: undefined };
    this.downState = 'reconnecting';
    this.downSince = Date.now();
    this.refreshConsole();
    this.tryConnect();
  }

  /**
   * Ask the authority to open a session in the shared model — the mirrored
   * equivalent of spawning a shell: the host creates it, every attached
   * device sees it via the next replica patch.
   */
  private async requestSessionOpen(opts: SessionOpenRequest): Promise<string> {
    const session = await this.connect();
    const { name, cwd, workspaceId, ...view } = opts;
    const viewJson = JSON.stringify(view);
    const res = await invoke(
      session,
      'openSession',
      name,
      cwd,
      workspaceId,
      ...(viewJson === '{}' ? [] : [viewJson]),
    );
    if (typeof res.id === 'string') return res.id;
    throw new Error(typeof res.error === 'string' ? res.error : 'session not opened');
  }

  /** The last answer stays while the connection is down. */
  private opensSubShells(): boolean | undefined {
    if (this.session)
      this.hostOpensSubShells =
        this.session.vmType === 'client' ? this.session.vm().opensSubShells === true : undefined;
    return this.hostOpensSubShells;
  }

  private requestSubShell(opts: SubShellOpenRequest): Promise<void> {
    const { id, sessionId, command, cwd, label, agent, cols, rows } = opts;
    const request = (async () => {
      const session = await this.connect();
      const res = await invoke(
        session, 'openSubShell', id, sessionId, command, cwd, label, agent, cols, rows,
      );
      if (res.ok !== true)
        throw new Error(typeof res.error === 'string' ? res.error : 'sub-shell not opened');
      if (!this.replicaHasPty(session, id)) await this.waitForReplicaPty(session, id, 3_000);
      if (!this.replicaHasPty(this.session ?? session, id))
        throw new Error(`the host doesn't publish sub-shell '${id}'`);
    })();
    this.opening.set(id, request);
    this.openedHere.add(id);
    this.untailed.add(id);
    this.tailsFetched.add(id);
    request.then(
      () => this.opening.delete(id),
      () => {
        this.opening.delete(id);
        this.openedHere.delete(id);
        this.untailed.delete(id);
        this.tailsFetched.delete(id);
        this.pendingWrites.delete(id);
      },
    );
    return request;
  }

  private async connect(): Promise<RamphastosSession> {
    if (!this.connectPromise) {
      const gen = ++this.connectGen;
      this.connectPromise = this.openSession(gen);
    }
    const p = this.connectPromise;
    let s: RamphastosSession;
    try {
      s = await p;
    } catch (e) {
      // A failed attempt must not stick — otherwise every later connect()
      // returns this same cached rejection and no retry ever reaches the
      // network: one denied hello (expired JWT, gateway restart) would
      // brick the backend until a full page reload.
      if (this.connectPromise === p) this.connectPromise = undefined;
      // Overtaken by chooseSession — follow the newer attempt.
      if (e instanceof SupersededError && this.connectPromise) return this.connect();
      throw e;
    }
    if (s.state === 'closed') {
      // Race: the session died between resolve and return — retry once
      // with a fresh connection rather than handing back a corpse.
      if (this.connectPromise === p) this.connectPromise = undefined;
      if (this.session === s) this.session = undefined;
      return this.connect();
    }
    return s;
  }

  private async openSession(gen: number): Promise<RamphastosSession> {
    const token = await this.opts.getToken?.();
    // Browsers can't set WS headers — through the gateway (webSocketOnly)
    // the upgrade carries the token as the `bearer.<jwt>` subprotocol, never
    // in the URL. A session host reached directly does not authenticate the
    // upgrade (and selects no subprotocol), so it gets none. The token also
    // rides hello.auth for endpoints that authorize at the envelope level.
    const target = this.opts.webSocketOnly ? wsTarget(this.opts.url, token) : { url: this.opts.url };
    const url = target.url;
    // Discovery is server-side truth for "which mode am I": the account's
    // mirrored desktops always refresh the picker list — even when this
    // attach is pinned (chooseSession can switch live). An unpinned
    // attach has nothing to fall back to, so its lookup failures surface
    // the real fetch/CORS/HTTP cause instead of 'no sessions'.
    let sessionId = this.opts.sessionId;
    try {
      this.availableSessions = await listRemoteSessions(
        this.opts.url,
        token,
        this.opts.fetchImpl ?? fetch,
      );
    } catch (e) {
      if (!sessionId)
        throw new Error(
          `remote session discovery failed: ${e instanceof Error ? e.message : e}`,
        );
    }
    if (gen !== this.connectGen) throw new SupersededError();
    // A reconnect stays with its desktop. Else prefer a live authority —
    // offline mirrors stay listed (the desktop may return) but attaching
    // to a dead one fails every stream open with authority_offline.
    sessionId ??= this.findSessionRecord(this.attachedSessionId)?.id
      ?? this.availableSessions.find((s) => s.online)?.id
      ?? this.availableSessions[0]?.id;
    if (!sessionId) {
      // Not terminal — 'no mirror yet' is a pending state: keep polling
      // on the reconnect backoff so a desktop publishing later attaches
      // on its own, while this attempt still reports the honest reason.
      this.scheduleReconnect();
      throw new NoMirrorError(
        'no mirrored sessions for this account — is the desktop remote-enabled and signed in?',
      );
    }
    // Watchdog wraps every socket the impl produces — including SignalR's
    // reconnect sockets, since the impl is captured once per connection. A
    // half-open CONNECTING socket would otherwise hang connectPromise
    // forever, making retryNow a no-op. The fallback factory must bind the
    // real constructor now — withWebSocketProtocols swaps the global.
    const RealWebSocket = globalThis.WebSocket;
    const impl = watchdogSocketFactory(
      this.opts.webSocketImpl ?? ((u, p) => new RealWebSocket(u, p)),
    );
    this.attachedSessionId = sessionId;
    const session = await withWebSocketProtocols(target.protocols, () => RamphastosSession.connect(url, {
      auth: token,
      role: this.opts.role ?? 'controller',
      // Tenant-scoped: viewers attach to their own account's namespace.
      sessionId: scopeSessionId(sessionId, token),
      webSocketOnly: this.opts.webSocketOnly,
    }), impl);
    if (gen !== this.connectGen) {
      // chooseSession/disconnect ran meanwhile — don't leak this one.
      void session.disconnect().catch(() => {});
      throw new SupersededError();
    }
    // The hub correlates invokes of all viewers by this id alone — counting
    // from 1 on every device mixes up their answers. TS-private in the lib.
    const counter = session as unknown as { invokeCounter?: number };
    if (typeof counter.invokeCounter === 'number')
      counter.invokeCounter = Math.floor(Math.random() * 2 ** 48);
    session.onStream((s) => this.handleStreamAnnounce(s, session));
    // Streams announced during the handshake (host Attach declares
    // pty:* before our onStream subscription lands) sit in
    // session.streams unadopted — adopt them now so waitForStream
    // finds them instead of timing out.
    for (const s of session.streams.values()) this.handleStreamAnnounce(s, session);
    this.session = session;
    this.reconnectAttempt = 0;
    this.attachedAt = Date.now();
    this.stopAuthorityProbe();
    this.connErrorKind = undefined;
    // The last argument tells the authority that this client pulls a stream
    // again when it is closed as 'lost' — older ones take it for an exit.
    const report = () =>
      void this.session?.invoke('/vm/reportViewer', [
        this.viewerId,
        this.opts.viewerName ??
          (typeof navigator !== 'undefined' ? `browser — ${navigator.platform}` : 'client'),
        'web',
        true,
      ]).catch(() => {});
    report();
    // Heartbeat — the authority expires roster entries/claims that go
    // stale, so the client count tracks actually-live devices. Without
    // this a dead conn ghosts the roster forever.
    this.heartbeatTimer ??= setInterval(report, 10_000);
    // A restarted desktop publishes its terminals a beat after it attached.
    const readSizes = () => {
      const vm = session.vm() as { ptys?: unknown; ptySizes?: Record<string, PtySize> };
      // No model yet: what we knew stays true until it is here.
      if (vm.ptys) this.ptySizes.replace(vm.ptySizes ?? {});
    };
    readSizes();
    const unModel = session.onChange(() => {
      if (this.session !== session) return;
      readSizes();
      this.resumeStreams(session);
    });
    // A dropped transport must not be reused — clear the cached promise
    // so the next call reconnects (and re-fetches the token). Only the
    // current session may touch shared state: a replaced one (picker
    // switch, disconnect) closing late must not kill the new one.
    session.onStateChange?.((state) => {
      if (state === 'closed') unModel();
      if (this.session !== session) return;
      if (state !== 'closed' && state !== 'reconnecting') return;
      this.session = undefined;
      this.connectPromise = undefined;
      // Stop pinging a dead session — the next connect() reports again.
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
      // The library keeps dead streams open on transport loss — drop them
      // so the next session re-pulls instead of writing into the old conn.
      this.dropStreams(session, true);
      // The console feed rebinds when the next session connects.
      this.unbindConsole();
      this.downState = 'reconnecting';
      this.downSince = Date.now();
      this.refreshConsole();
      if (state === 'closed') {
        this.scheduleReconnect();
        return;
      }
      // The library would reconnect this session in place: with the token of
      // the first connect, without the output sent meanwhile, and with stream
      // ids that mean nothing to a hub that was restarted. Start over instead.
      void session.disconnect().catch(() => {});
      // Without a delay, unless the hub drops us right after every attach.
      if (Date.now() - this.attachedAt < 5_000) this.scheduleReconnect();
      else this.retryNow();
    });
    if (this.consoleCbs.size) this.bindConsole(session);
    this.resumeStreams(session);
    // Attached to a record whose authority is already gone — the transport
    // is 'ready' but every invoke/stream would dead-end. Surface it now:
    // the probe flips the state back the moment the desktop republishes.
    if (this.findSessionRecord(this.attachedSessionId)?.online === false)
      this.markAuthorityOffline();
    return session;
  }

  /** Forget every pty stream ref; `lost` marks live ones for re-pull. */
  private dropStreams(session: RamphastosSession | undefined, lost: boolean): void {
    for (const entry of this.ptys.values()) {
      if (lost && !entry.released && (entry.stream || entry.reacquiring)) entry.lost = true;
      delete entry.reacquiring;
      if (entry.stream) this.closeOwnStream(session, entry.stream);
      delete entry.stream;
    }
    this.pulls.clear();
    this.claimSent.clear();
    this.controlStream = undefined;
  }

  /** No stream, but a view waits for one — pulled as soon as it can be. */
  private markLost(id: string): void {
    const entry = this.ptys.get(id) ?? {};
    if (!entry.stream && !entry.released) entry.lost = true;
    this.ptys.set(id, entry);
  }

  /** Tell the hub we are done with a stream we opened — it outlives our
   *  connection. Closing one the host opened would end its terminal. */
  private closeOwnStream(session: RamphastosSession | undefined, stream: RamphastosStream): void {
    if (session?.vmType !== 'client') return;
    this.leftovers.set(stream.streamId, stream.name);
    stream.close('lost');
  }

  /** Re-pull what the old session carried or was waiting for. */
  private resumeStreams(session: RamphastosSession): void {
    // Server-authoritative hosts re-announce pty streams on attach.
    if (session.vmType !== 'client') return;
    for (const [id, entry] of this.ptys) {
      if (entry.lost && !entry.reacquiring && this.replicaHasPty(session, id)) this.reacquire(id);
    }
    for (const id of this.streamWaiters.keys()) {
      if (this.pulls.get(id) !== session && this.replicaHasPty(session, id)) this.pullStream(id);
    }
    for (const id of this.pendingWrites.keys()) {
      if (!this.streamWaiters.has(id) && !this.ptys.get(id)?.reacquiring && this.replicaHasPty(session, id))
        void this.waitForStream(id).catch(() => {});
    }
  }

  /** Is `id` a PTY the authority's model currently publishes? */
  private replicaHasPty(session: RamphastosSession, id: string): boolean {
    return this.replicaPty(session, id) !== undefined;
  }

  private replicaPty(session: RamphastosSession, id: string) {
    return (
      (session.vm().ptys as
        | { id?: unknown; sessionId?: string; status?: string; exitCode?: number | null }[]
        | undefined) ?? []
    ).find((p) => p?.id === id);
  }

  /**
   * Wait for a replica patch to publish `id` (post-reconnect the model
   * lands a tick after the session list was rendered). Resolves silently
   * either way — callers re-check `replicaHasPty`.
   */
  private waitForReplicaPty(
    session: RamphastosSession,
    id: string,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise((resolve) => {
      let un = () => {};
      const done = () => {
        clearTimeout(timer);
        un();
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      un = session.onChange(() => {
        if (this.session !== session || this.replicaHasPty(session, id)) done();
      });
    });
  }

  // ---- stream bookkeeping ----

  private handleStreamAnnounce(stream: RamphastosStream, session: RamphastosSession): void {
    // A replaced session's late announce must not displace live streams.
    if (this.session && this.session !== session) return;
    if (stream.name === 'control') {
      this.adoptControlStream(stream);
      return;
    }
    const { id, viewer } = ptyStreamRef(stream.name);
    if (id === undefined) return;
    if (this.leftovers.get(stream.streamId) === stream.name) {
      this.leftovers.delete(stream.streamId);
      // A restarted hub counts from 1 again, so this can also be the grant of
      // our new pull — that one is adopted by now.
      queueMicrotask(() => {
        if (this.ptys.get(id)?.stream !== stream) stream.close('lost');
      });
      return;
    }
    // `pty:<id>@<viewer>` was opened by one client, but the server announces it
    // to all. Only the one we are pulling is ours: another viewer hiding its
    // tab closes its stream, not the terminal. Our viewer id alone does not
    // tell — every tab of this browser has the same one.
    if (viewer !== undefined && !(viewer === this.viewerId && this.pulls.has(id) && !stream.closed)) return;

    if (stream.closed) {
      this.handleStreamClosed(id, stream.closeReason);
      return;
    }
    this.adoptStream(id, stream);
  }

  // `axn-term session …` (host ControlBroker): requests arrive as JSON on
  // the duplex `control` stream, answers go back the same way.
  private controlHandlers = new Set<ControlCommandHandler>();
  private controlStream?: RamphastosStream;

  onControlCommand(cb: ControlCommandHandler): Unsubscribe {
    this.controlHandlers.add(cb);
    return () => this.controlHandlers.delete(cb);
  }

  private adoptControlStream(stream: RamphastosStream): void {
    if (this.controlStream === stream || stream.closed) return;
    this.controlStream = stream;
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    stream.onData((data) => {
      let req: { requestId?: unknown; ptyId?: unknown; line?: unknown };
      try {
        req = JSON.parse(decoder.decode(data));
      } catch {
        return;
      }
      const { requestId, ptyId, line } = req;
      if (typeof requestId !== 'string' || typeof ptyId !== 'string' || typeof line !== 'string') return;
      void answerControl(this.controlHandlers, { ptyId, line }).then((reply) =>
        stream.write(encoder.encode(JSON.stringify({ requestId, ...reply }))),
      );
    });
    stream.onClose(() => {
      if (this.controlStream === stream) this.controlStream = undefined;
    });
  }

  private adoptStream(id: string, stream: RamphastosStream): void {
    const entry = this.ptys.get(id) ?? {};
    // The grant announce reaches this client via onStream too — adopting
    // twice would double-wire onData/onClose.
    if (entry.stream === stream) return;
    // A stream grant means the authority is back — drop the probe/flag and
    // re-pull the rest without waiting for the next poll tick.
    if (this.connErrorKind === 'authority-offline') this.authorityRecovered();
    // A server-authoritative host announces the stream again by itself; what
    // was printed meanwhile comes from its tail.
    if (entry.lost && this.session?.vmType !== 'client')
      void this.fetchTail(id, true).catch(() => {});
    entry.stream = stream;
    delete entry.released;
    delete entry.lost;
    this.ptys.set(id, entry);
    // The claim went with the old stream.
    const size = this.viewSizes.get(id);
    if (size && !this.viewportPaused) this.queueClaim(id, size.cols, size.rows);

    const waiters = this.streamWaiters.get(id);
    if (waiters) {
      this.streamWaiters.delete(id);
      for (const w of waiters) w.resolve(stream);
    }

    const queued = this.pendingWrites.get(id);
    if (queued) {
      this.pendingWrites.delete(id);
      for (const d of queued) stream.write(d);
    }

    // A replaced stream (hidden, transport lost, re-pulled) is ignored.
    const current = () => this.ptys.get(id)?.stream === stream;
    stream.onData((data) => {
      if (!current()) return;
      for (const cb of this.outputListeners.get(id) ?? []) cb(data);
      for (const cb of this.anyOutputCbs) cb(id, data);
    });
    stream.onClose((reason) => {
      if (current()) this.handleStreamClosed(id, reason);
    });
  }

  private handleStreamClosed(id: string, reason?: string): void {
    const entry = this.ptys.get(id);
    if (!entry) return;
    entry.stream = undefined;
    if (!entry.intentionalClose && /^(authority |lost$)/.test(reason ?? '')) {
      // Only the stream ended, the terminal is still there.
      entry.lost = true;
      this.claimSent.delete(id);
      if (reason === 'lost') this.reacquire(id);
      else this.markAuthorityOffline();
      return;
    }
    this.pendingWrites.delete(id);
    this.tailsFetched.delete(id);
    for (const cb of this.closedCbs.get(id) ?? []) cb();
    if (entry.intentionalClose) return;

    // Server-initiated close = the terminal ended. reason "exited:<code>"
    // carries the process exit code; "closed" is another client's closePty.
    const code = reason?.startsWith('exited:') ? Number.parseInt(reason.slice(7), 10) : null;
    if (this.subshells.has(id)) {
      this.openedHere.delete(id);
      if (reason?.startsWith('exited')) this.exitedHere.add(id);
      this.subshells.delete(id);
      this.parents.delete(id);
      for (const cb of this.subshellExitCbs) cb(id, Number.isNaN(code) ? null : code);
    } else {
      for (const cb of this.sessionExitCbs) cb(id);
    }
  }

  private waitForStream(id: string): Promise<RamphastosStream> {
    const existing = this.ptys.get(id)?.stream;
    // A CLOSED stream is no stream: the hub doesn't echo stream-close back
    // to the closer, so entry.stream can hold a dead object — resolving it
    // here would skip the re-pull and leave every write queued forever
    // (the "typing on the phone does nothing" failure).
    if (existing && !existing.closed) return Promise.resolve(existing);
    const promise = new Promise<RamphastosStream>((resolve, reject) => {
      const waiter = {
        resolve: (s: RamphastosStream) => { clearTimeout(timer); resolve(s); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); },
      };
      // A timed-out waiter leaves the list, so the next wait pulls again.
      const timer = setTimeout(() => {
        const list = this.streamWaiters.get(id);
        const i = list?.indexOf(waiter) ?? -1;
        if (i >= 0) list!.splice(i, 1);
        if (list && !list.length) this.streamWaiters.delete(id);
        reject(new Error(`stream pty:${id} never acquired`));
      }, 10_000);
      const waiters = this.streamWaiters.get(id) ?? [];
      waiters.push(waiter);
      this.streamWaiters.set(id, waiters);
    });
    // Authority-backed (client-authoritative) sessions are demand-driven:
    // nothing is announced until a client opens the stream — pull it.
    // Server-authoritative sessions announce pty:* streams eagerly, so a
    // pull there would create a second, idle stream — skip it.
    const session = this.session;
    if (session?.vmType === 'client' && this.pulls.get(id) !== session) {
      this.pullStream(id);
    }
    return promise;
  }

  /**
   * Pull a pty stream from the authority. The request can race the remote
   * spawn — the authority rejects 'pty:<id>' while its createPty is still
   * in flight — so a transient stream_rejected is retried a few times
   * before giving up to the waiter's timeout.
   */
  private pullStream(id: string, attempt = 0): void {
    const session = this.session;
    if (!session) return;
    this.pulls.set(id, session);
    const done = () => {
      if (this.pulls.get(id) === session) this.pulls.delete(id);
    };
    // Published before it runs — input sent already would be lost. Then what
    // it printed so far, before the live output.
    const first =
      this.opening.get(id) ??
      (this.untailed.delete(id) ? this.fetchTail(id).catch(() => {}) : undefined);
    if (first) {
      first.then(() => this.session === session && this.pullStream(id), done);
      return;
    }
    session.openStream(`pty:${id}@${this.viewerId}`, { direction: 'duplex' })
      .then((s) => {
        done();
        // Session replaced meanwhile — resumeStreams pulls on the new one.
        if (this.session === session) this.adoptStream(id, s);
      })
      .catch((e) => {
        if (this.session !== session) return done();
        if (isAuthorityOfflineError(e)) {
          // Retrying can't help — the desktop is gone. The probe re-pulls.
          done();
          this.markAuthorityOffline();
          return;
        }
        if (attempt < 5 && this.streamWaiters.has(id) && !this.ptys.get(id)?.stream) {
          setTimeout(() => this.pullStream(id, attempt + 1), 250);
        } else {
          done();
          console.error(`[remote] openStream pty:${id} failed`, e);
        }
      });
  }

  // ---- SessionBackend ----

  async createSession(clientId: string, opts: PtySpawnOptions): Promise<boolean> {
    const session = await this.connect().catch((e) => {
      console.error(`[remote] connect failed for ${clientId}`, e);
      throw e;
    });
    // Attach-only on mirrored (client-authoritative) sessions: interactive
    // PTYs come from the host's own model — a createPty invoke for an id
    // the replica doesn't know either gets rejected ("sessions are created
    // in the shared model") or spawns a detached ghost no device renders.
    // An unknown id is a stale session row or a replica still catching up
    // after reconnect — wait a beat for the patch, then fail honestly.
    if (session.vmType === 'client') {
      if (!this.replicaHasPty(session, clientId)) {
        await this.waitForReplicaPty(session, clientId, 3_000);
      }
      if (!this.replicaHasPty(session, clientId)) {
        // Discovery knows whether the authority went away — if so the
        // overlay/probe own the recovery path, not a spawn retry.
        if (this.findSessionRecord(this.attachedSessionId)?.online === false)
          this.markAuthorityOffline();
        // Self-heal: a row pointing at a pty the host never had is dead
        // weight — report it like a real pty exit so the app drops it
        // instead of leaving a permanently-failing session behind.
        // Not while the desktop is away: its terminals come back with it.
        if (this.session !== session || this.connErrorKind === 'authority-offline')
          this.markLost(clientId);
        else this.sessionExitCbs.forEach((cb) => cb(clientId));
        throw new Error(
          `the host doesn't publish session '${clientId}' — it closed or the mirror is stale`,
        );
      }
      this.ptys.set(clientId, this.ptys.get(clientId) ?? {});
      await this.waitForStream(clientId);
      return false;
    }
    const result = await invoke(session, 'createPty', clientId, opts.cols, opts.rows,
      opts.shell ? `exec ${opts.shell}` : undefined, opts.cwd,
      clientId, undefined, undefined, 'session', opts.sandboxContainer);
    if (result.ok !== true) {
      if (isAuthorityOfflineError(result.error)) this.markAuthorityOffline();
      const err = new Error(String(result.error ?? 'createPty failed'));
      console.error(`[remote] createPty ${clientId} rejected`, result);
      throw err;
    }
    this.ptys.set(clientId, this.ptys.get(clientId) ?? {});
    await this.waitForStream(clientId);
    if (result.spawned === true) this.remoteSpawned.add(clientId);
    return result.spawned === true;
  }

  write(clientId: string, data: string): void {
    const entry = this.ptys.get(clientId);
    const stream = entry?.stream && !entry.stream.closed ? entry.stream : undefined;
    if (stream) {
      try {
        stream.write(data);
        return;
      } catch (e) {
        console.warn(`[remote] write to pty:${clientId} failed — re-pulling`, e);
        delete entry!.stream;
      }
    }
    // Stream not adopted yet (attach in flight / reconnect) — queue instead
    // of dropping the keystroke.
    const q = this.pendingWrites.get(clientId) ?? [];
    q.push(data);
    this.pendingWrites.set(clientId, q);
    if (entry?.released || entry?.lost) {
      this.reacquire(clientId);
    } else if (!entry?.reacquiring) {
      void this.waitForStream(clientId).catch((e: Error) =>
        console.warn(`[remote] input for pty:${clientId} stays queued: ${e.message}`),
      );
    }
  }

  private readonly ptySizes = new SharedPtySizes();
  onPtySize(clientId: string, cb: (size: PtySize | undefined) => void): Unsubscribe {
    return this.ptySizes.on(clientId, cb);
  }

  /** Size of each terminal shown here — claimed again on resume/reconnect. */
  private viewSizes = new Map<string, { cols: number; rows: number }>();
  private lastCols = 0;
  private lastRows = 0;
  private viewportPaused = false;

  /**
   * Viewer released the pty from view — closing its stream lets the
   * authority relax the geometry back to the desktop's size. Remote-spawned
   * PTYs are skipped: closing their stream would kill them outright.
   */
  releasePty(clientId: string, opts?: { keepOutput?: boolean }): void {
    // Drop this device's width claim even when no stream was attached —
    // the authority recomputes the session's effective (smallest) size.
    this.clearClaim(clientId);
    void this.session?.invoke('/vm/unclaimViewport', [clientId, this.viewerId]);
    if (opts?.keepOutput || this.remoteSpawned.has(clientId)) return;
    // Only pull-based (client-authoritative) streams can be re-acquired.
    if (this.session && this.session.vmType !== 'client') return;
    const entry = this.ptys.get(clientId);
    const s = entry?.stream;
    if (!entry || !(s || entry.lost || entry.reacquiring)) return;
    delete entry.stream;
    delete entry.lost;
    delete entry.reacquiring;
    entry.released = true;
    s?.close('hidden');
  }

  /**
   * Re-pull a released/lost stream: replay the tail first (with a reset,
   * the terminal still shows the stale screen), then open the stream.
   */
  private reacquire(clientId: string): void {
    const entry = this.ptys.get(clientId);
    if (!entry || entry.reacquiring) return;
    delete entry.released;
    delete entry.lost;
    const run = (entry.reacquiring = {});
    // Ended early by dropStreams, releasePty and disconnect.
    const current = () => entry.reacquiring === run && this.ptys.get(clientId) === entry;
    this.tailsFetched.add(clientId);
    void this.fetchTail(clientId, true, current)
      .catch((e) => console.error(`[remote] ptyTail ${clientId} failed`, e))
      .then(() => (current() ? this.ensureStream(clientId) : undefined))
      .catch(() => {})
      .finally(() => {
        if (!current()) return;
        delete entry.reacquiring;
        if (!entry.stream) entry.lost = true;
      });
  }

  /**
   * Repaint nudge on a shared PTY: a plain resize only edits this device's
   * claim, and clamped to the same effective size the real PTY never moves
   * — the authority's /vm/pokePty does the actual shrink/restore instead.
   * Fire-and-forget: authorities predating the command answer 'unknown
   * path' and the nudge is simply skipped (same as before it existed).
   */
  nudgePty(clientId: string): boolean {
    if (!this.session) return false;
    void this.session.invoke('/vm/pokePty', [clientId]).catch(() => {});
    return true;
  }

  resize(clientId: string, cols: number, rows: number): void {
    // Shown again after releasePty — get the live stream back.
    if (this.ptys.get(clientId)?.released) this.reacquire(clientId);
    this.lastCols = cols;
    this.lastRows = rows;
    this.viewSizes.set(clientId, { cols, rows });
    if (this.viewportPaused) return;
    this.queueClaim(clientId, cols, rows);
  }

  /**
   * Viewport-claim coalescing. Every xterm onResize lands here — during a
   * rotation or layout storm that is one invoke per intermediate geometry,
   * each forcing a host SIGWINCH + full repaint. Only the settled size
   * matters: claims sit in claimPending for a trailing-edge window, a new
   * claim replaces the pending one, and a claim identical to the last one
   * sent is dropped entirely.
   */
  private queueClaim(clientId: string, cols: number, rows: number): void {
    const sent = this.claimSent.get(clientId);
    if (sent?.cols === cols && sent?.rows === rows) {
      this.claimPending.delete(clientId);
      return;
    }
    this.claimPending.set(clientId, { cols, rows });
    this.claimTimer ??= setTimeout(() => this.flushClaims(), 150);
  }

  private flushClaims(): void {
    this.claimTimer = undefined;
    const pending = [...this.claimPending];
    this.claimPending.clear();
    for (const [clientId, c] of pending) {
      const sent = this.claimSent.get(clientId);
      if (!this.session || (sent?.cols === c.cols && sent?.rows === c.rows)) continue;
      this.claimSent.set(clientId, c);
      this.session.invoke('/vm/resizePty', [clientId, c.cols, c.rows, this.viewerId]).catch(() => {
        if (this.claimSent.get(clientId) === c) this.claimSent.delete(clientId);
      });
    }
  }

  /** Forget one pty's pending/sent claims — it was released or closed. */
  private clearClaim(clientId: string): void {
    this.claimPending.delete(clientId);
    this.claimSent.delete(clientId);
    this.viewSizes.delete(clientId);
  }

  setViewportPaused(paused: boolean): void {
    this.viewportPaused = paused;
    // pauseViewport drops every claim we hold — pending flushes must not
    // resurrect them, and claimSent must forget them so a resume at the
    // same geometry still re-asserts.
    if (paused) {
      this.claimPending.clear();
      this.claimSent.clear();
    }
    this.refreshConsole();
    void this.session?.invoke(
      paused ? '/vm/pauseViewport' : '/vm/resumeViewport',
      paused ? [this.viewerId] : [this.viewerId, this.lastCols || 80, this.lastRows || 24],
    );
    // resumeViewport is a no-op upstream — re-assert claims for the ptys
    // still shown so the effective size doesn't wait for a fit/resize
    // event to land. Only those: discovery creates entries for every
    // published pty and a hidden tab keeps its stream — claiming them all
    // would pin every remote session at this device's geometry.
    if (!paused) {
      for (const [clientId, entry] of this.ptys) {
        const size = this.viewSizes.get(clientId);
        if (size && !entry.released && entry.stream) this.queueClaim(clientId, size.cols, size.rows);
      }
    }
  }

  close(clientId: string): void {
    const entry = this.ptys.get(clientId);
    if (!entry) return;
    entry.intentionalClose = true;
    this.clearClaim(clientId);
    void this.session?.invoke('/vm/closePty', [clientId]);
    for (const [childId, parentId] of this.parents) {
      if (parentId === clientId) this.close(childId);
    }
  }

  // PTYs whose tail was already replayed to listeners — one fetch each.
  private tailsFetched = new Set<string>();

  onOutput(clientId: string, cb: (data: Uint8Array) => void): Unsubscribe {
    let set = this.outputListeners.get(clientId);
    if (!set) this.outputListeners.set(clientId, (set = new Set()));
    set.add(cb);
    const entry = this.ptys.get(clientId);
    if (entry?.released || entry?.lost) {
      // Re-attach after a hide/drop — fresh tail + stream.
      this.reacquire(clientId);
      return () => set.delete(cb);
    }
    // Late attach: replay the server-side tail so a pre-existing PTY paints
    // its scrollback before live frames (streams carry no history). The
    // stream open is sequenced AFTER the tail — firing both concurrently
    // lets live frames paint first and the snapshot land on top, which
    // freezes the dumped screen and duplicates its overlapping lines.
    const disconnects = this.disconnects;
    const openStream = () => {
      // Attaching to a pre-existing PTY on an authority session: no stream
      // was ever announced — pull it so the listener actually gets data.
      if (disconnects === this.disconnects && !this.ptys.get(clientId)?.stream)
        void this.ensureStream(clientId).catch(() => {
          if (disconnects === this.disconnects) this.markLost(clientId);
        });
    };
    if (!this.tailsFetched.has(clientId)) {
      this.tailsFetched.add(clientId);
      void this.fetchTail(clientId)
        .catch((e) => {
          console.error(`[remote] ptyTail ${clientId} failed`, e);
          this.tailsFetched.delete(clientId);
        })
        .finally(openStream);
    } else {
      openStream();
    }
    return () => set.delete(cb);
  }

  /**
   * Wait for the connection, then invoke ptyTail. Listeners register while
   * the hub session is still connecting — an immediate invoke would reject
   * with 'not connected' and the replay would never happen (black terminal).
   */
  private async fetchTail(clientId: string, reset = false, current = () => true): Promise<void> {
    const session = await this.connect();
    const r = await invoke(session, 'ptyTail', clientId);
    const b64 = r.data as string | undefined;
    if (!b64 || !current()) return;
    const bin = (reset ? RESET : '') + atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    for (const l of this.outputListeners.get(clientId) ?? []) l(bytes);
  }

  /** Pull the pty stream once connected (authority sessions are
   * demand-driven; server-authoritative sessions announce eagerly). */
  private async ensureStream(clientId: string): Promise<void> {
    const session = await this.connect();
    if (session.vmType === 'client' && !this.ptys.get(clientId)?.stream)
      await this.waitForStream(clientId);
  }

  /** Notified when a session's stream closes (PTY exited or closed). */
  onSessionClosed(clientId: string, cb: () => void): Unsubscribe {
    let set = this.closedCbs.get(clientId);
    if (!set) this.closedCbs.set(clientId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  onSessionAssigned(_cb: (clientId: string, serverId: string) => void): Unsubscribe {
    return () => {};
  }

  async getCwd(clientId: string): Promise<string | null> {
    try {
      const r = await this.invoke('ptyCwd', clientId);
      return r.ok === true ? (r.cwd as string) : null;
    } catch {
      return null;
    }
  }

  async getForegroundProcess(clientId: string): Promise<string | null> {
    try {
      const r = await this.invoke('ptyFgProcess', clientId);
      return r.ok === true ? ((r.process as string) ?? null) : null;
    } catch {
      return null;
    }
  }

  async getTty(clientId: string): Promise<string | null> {
    try {
      const r = await this.invoke('ptyTty', clientId);
      return r.ok === true ? ((r.tty as string) ?? null) : null;
    } catch {
      return null;
    }
  }

  async getDefaultShell(): Promise<string> {
    const session = await this.connect();
    return (session.vm().defaultShell as string) ?? '/bin/sh';
  }

  async statPath(clientId: string, _cwd: string, path: string): Promise<PathStat | null> {
    return pathStatFromReply(await this.invoke('fsStat', clientId, path));
  }

  async readFile(clientId: string, path: string): Promise<FsResult> {
    const r = await this.invoke('fsRead', clientId, path);
    return {
      ok: r.ok === true,
      contents: r.contents as string,
      error: r.error as string,
      resolved: r.resolved as string,
    };
  }

  async writeFile(clientId: string, path: string, contents: string): Promise<FsResult> {
    const r = await this.invoke('fsWrite', clientId, path, contents);
    return { ok: r.ok === true, error: r.error as string, resolved: r.resolved as string };
  }

  async exec(clientId: string, command: string, cwd?: string): Promise<string> {
    const r = await this.invoke('exec', clientId, undefined, command, cwd);
    if (r.ok !== true) throw new Error(String(r.error ?? 'exec failed'));
    return ((r.stdout as string) ?? '').trimEnd();
  }

  /** Which of `names` resolve on the peer's PATH (`command -v`). */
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
      // A peer that cannot exec reports nothing — detection skips it.
    }
    return result;
  }

  async execGit(clientId: string, cwd: string, args: string[]): Promise<string> {
    const r = await this.invoke('exec', clientId, ['git', ...args], undefined, cwd);
    if (r.ok !== true) throw new Error(String(r.error ?? 'git failed'));
    return (r.stdout as string) ?? '';
  }

  async listDir(clientId: string, path: string): Promise<DirEntry[]> {
    const r = await this.invoke('fsList', clientId, path);
    if (r.ok !== true) throw new Error(String(r.error ?? 'fs-list failed'));
    return r.entries as DirEntry[];
  }

  async mkdir(clientId: string, path: string): Promise<void> {
    const r = await this.invoke('fsMkdir', clientId, path);
    if (r.ok !== true) throw new Error(String(r.error ?? 'fs-mkdir failed'));
  }

  async fsExists(clientId: string, path: string): Promise<boolean> {
    try {
      const r = await this.invoke('fsStat', clientId, path);
      return r.ok === true;
    } catch {
      return false;
    }
  }

  async readBytes(clientId: string, path: string): Promise<Uint8Array> {
    const r = await this.invoke('fsRead', clientId, path, 'base64');
    if (r.ok !== true) throw new Error(String(r.error ?? 'fs-read failed'));
    const binary = atob(r.contents as string);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /** A sub-shell is another PTY; `cmd`/`cwd` steer the spawn like /ws. */
  async createSubshell(ptyId: string, opts: SubshellSpawnOptions): Promise<boolean> {
    this.subshells.add(ptyId);
    this.parents.set(ptyId, opts.parentId);
    try {
      const session = await this.connect();
      // Mirrored session: the tab's pty is already in the replica — attach.
      // An unknown id is a spawn request, and mirroring is attach-only —
      // on the authority it becomes a detached ghost no model publishes.
      if (session.vmType === 'client') {
        const known = this.replicaPty(session, ptyId);
        if (this.opening.has(ptyId)) {
          await this.opening.get(ptyId);
        } else if (this.exitedHere.has(ptyId) && known?.status === 'exited' && this.opensSubShells()) {
          await this.requestSubShell({
            id: ptyId, sessionId: known.sessionId ?? '', cols: opts.cols, rows: opts.rows,
          });
        }
        this.exitedHere.delete(ptyId);
        if (!this.replicaHasPty(this.session ?? session, ptyId))
          throw new Error(
            `the host doesn't publish sub-shell '${ptyId}' — mirrored sessions are attach-only`,
          );
        this.ptys.set(ptyId, this.ptys.get(ptyId) ?? {});
        const stream = await this.waitForStream(ptyId);
        // A short command can be done before its stream was open to say so.
        const now = this.replicaPty(this.session ?? session, ptyId);
        if (this.openedHere.has(ptyId) && now?.status === 'exited') {
          this.handleStreamClosed(ptyId, `exited:${now.exitCode ?? ''}`);
          stream.close('hidden');
        }
        return false;
      }
      const result = await invoke(session, 'createPty', ptyId, opts.cols, opts.rows,
        opts.command, opts.cwd,
        // kind=subshell; sessionId = owning session (resolve through the
        // parents chain in case the parent is itself a promoted subshell)
        this.sessionIdOf(opts.parentId), undefined, undefined, 'subshell', opts.sandboxContainer);
      if (result.ok !== true) {
        const err = new Error(String(result.error ?? 'createPty failed'));
        console.error(`[remote] createPty ${ptyId} rejected`, result);
        throw err;
      }
      this.ptys.set(ptyId, this.ptys.get(ptyId) ?? {});
      await this.waitForStream(ptyId);
      if (result.spawned === true) this.remoteSpawned.add(ptyId);
      return result.spawned === true;
    } catch (e) {
      this.subshells.delete(ptyId);
      this.parents.delete(ptyId);
      throw e;
    }
  }

  /** The session id a PTY belongs to: itself for mains, resolved through
   * the parents map for sub-shells (promoted sub-shell chains walk up). */
  private sessionIdOf(ptyId: string): string {
    let id = ptyId;
    const seen = new Set<string>();
    while (this.parents.has(id) && !seen.has(id)) {
      seen.add(id);
      id = this.parents.get(id)!;
    }
    return id;
  }

  setSubshellParent(subshellId: string, parentId: string | null): void {
    if (parentId === null) {
      this.parents.delete(subshellId);
      this.subshells.delete(subshellId);
      // Promoted to a main session — re-kind on the authority too, else
      // other devices keep rendering it as a tab under the old parent.
      void this.invoke('setPtyMeta', subshellId, subshellId, null, null, 'session')
        .catch(() => {});
    } else {
      this.parents.set(subshellId, parentId);
      void this.invoke('setPtyMeta', subshellId, this.sessionIdOf(parentId), null, null, 'subshell')
        .catch(() => {});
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

  private invoke(command: string, ...args: unknown[]): Promise<Record<string, unknown>> {
    const session = this.session;
    if (!session) return Promise.reject(new Error('not connected'));
    return invoke(session, command, ...args).catch((e: unknown) => {
      if (isAuthorityOfflineError(e)) this.markAuthorityOffline();
      throw e;
    });
  }

  /** Drop the connection (all PTYs detach — the remote side keeps running). */
  async disconnect(): Promise<void> {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.stopAuthorityProbe();
    // Detach first: the session's own 'closed' event must not reconnect.
    const session = this.session;
    this.session = undefined;
    this.connectPromise = undefined;
    this.connectGen++;
    this.disconnects++;
    this.unbindConsole();
    this.downState = 'idle';
    this.dropStreams(session, false);
    this.leftovers.clear();
    this.ptys.clear();
    this.tailsFetched.clear();
    clearTimeout(this.claimTimer);
    this.claimTimer = undefined;
    this.claimPending.clear();
    this.viewSizes.clear();
    this.ptySizes.replace({});
    // Leave gracefully: drop this device's viewport claims BEFORE the conn
    // dies — the transport keeps streams alive for reconnect, so without an
    // explicit unclaim the remote PTYs stay pinned at our geometry until
    // the liveness TTL sweeps them (~30s of a wrongly-shrunk host).
    if (session) {
      // Bounded: a dying transport must not delay teardown — worst case
      // the liveness TTL sweeps the claims as before.
      await Promise.race([
        session.invoke('/vm/pauseViewport', [this.viewerId]).catch(() => {}),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
    }
    await session?.disconnect();
  }
}

type ResultBody = Record<string, unknown> & { ok?: unknown };

async function invoke(
  session: RamphastosSession,
  command: string,
  ...args: unknown[]
): Promise<ResultBody> {
  const value = await session.invoke(`/vm/${command}`, args.map((a) => a ?? null));
  return (value ?? {}) as ResultBody;
}

/** `pty:<id>` (the host's own stream) or `pty:<id>@<viewer>` (a client's). */
function ptyStreamRef(streamName: string): { id?: string; viewer?: string } {
  if (!streamName.startsWith('pty:')) return {};
  const [id, viewer] = streamName.slice(4).split('@');
  return { id, viewer };
}
