import { RamphastosAuthority, RamphastosStream } from 'ramphastos-client';
import type { PathStat, PtySize, RemoteConsole, RemoteConsoleSnapshot, SessionBackend, SessionOpenRequest, SubShellOpenRequest, Unsubscribe } from './types';
import { scopeSessionId } from './remoteScope.ts';

/** One published terminal in the authority's replicated model. */
export interface PublishedPty {
  id: string;
  /** Display name (session title / tab label). */
  name?: string;
  /** `sh -c` command for one-shot PTYs; absent = interactive shell. */
  command?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  /** Owning workspace/session ids — extra context for richer consumers. */
  workspaceId?: string;
  sessionId?: string;
  kind?: 'session' | 'subshell' | 'detached';
  /**
   * App-level session status (idle/running/blocked/completed) — mirrors
   * render it verbatim. Kept apart from the PTY-lifecycle `status`, which
   * is only 'running' | 'exited'.
   */
  appStatus?: string;
  /** Foreground process name, for the panel's process column. */
  process?: string;
}

export interface RemoteAuthorityOptions {
  /**
   * Hub hosting client-authoritative sessions — e.g. the gateway's `/remote`
   * endpoint or a session-host `/ramphastos` for testing.
   */
  url: string;
  /** Bearer/token for hello.auth (never put in the hub URL). */
  getToken?: () => Promise<string | undefined> | string | undefined;
  /**
   * Stable session id the authority pins — remote clients attach to it.
   * Defaults to a hostname-derived id.
   */
  sessionId?: string;
  /** Connection identity, e.g. { app:'axn-term', kind:'desktop', window:'main' }. */
  meta?: Record<string, unknown>;
  /** Skip the SignalR negotiate POST — required through raw-WS proxies. */
  webSocketOnly?: boolean;
  backend: SessionBackend;
  /**
   * Scrollback source for `ptyTail` — the backend port has no history, so
   * the desktop supplies the live terminal's serialized buffer; viewers
   * replay it on attach instead of opening a black screen.
   */
  getScrollback?: (ptyId: string) => string | Uint8Array | undefined | Promise<string | Uint8Array | undefined>;
  /** What the live local terminal's container fits — the owner's own size
   *  claim, not the smaller size it is drawn in while a viewer is attached. */
  getPtySize?: (ptyId: string) => { cols: number; rows: number } | undefined;
  /** The real size of a PTY that others watch; undefined = nobody does. */
  onPtySize?: (ptyId: string, size: PtySize | undefined) => void;
  /**
   * Fired when a client writes shared state via `setPluginState` — lets the
   * host apply shared settings (e.g. `app:icons`) into its own config.
   * Local `setSharedState` writes do not re-fire it.
   */
  onSharedState?: (key: string, data: string | undefined) => void;
  /**
   * A viewer asks the authority to open a session in the shared model —
   * the mirrored equivalent of spawning a remote shell. The host app
   * creates the session (its reflect lands it in `ptys`/`sessions` for
   * every attached device). Absent → `/vm/openSession` answers
   * `{ok:false}` and callers fall back to whatever they can do locally.
   */
  onOpenSession?: (opts: SessionOpenRequest) => string | undefined | Promise<string | undefined>;
  /**
   * A viewer asks for a sub-shell tab in one of the published sessions. The
   * app adds it to its model and starts it; resolves once it runs, rejects
   * with the reason. Published as `opensSubShells`, so viewers know up front.
   */
  onOpenSubShell?: (opts: SubShellOpenRequest) => Promise<void>;
  /** A viewer closed a sub-shell tab. */
  onCloseSubShell?: (id: string) => void;
  /**
   * Allow remote clients to spawn PTYs (`createPty`). Off by default: a
   * mirroring authority's model comes from the host's window state, and a
   * remote-spawned PTY could never become a model entry — it only leaked
   * into /ptys as a ghost session no device owns. One-shot `exec` spawns
   * (a `cmd`) stay allowed but unpublished — they are stream-only.
   */
  remoteSpawn?: boolean;
}

type PtyStatus = 'running' | 'exited';

interface PtyEntry extends PublishedPty {
  status: PtyStatus;
  exitCode?: number | null;
  spawnedAt: string;
  /** Remote-spawned PTYs are not in window state — kept separately. */
  remote?: boolean;
  exitedAt?: number;
}

/**
 * The authority side of a client-authoritative session: this process owns
 * the PTYs and the model, publishes snapshots/patches upstream, answers
 * forwarded invokes against `backend`, and serves `pty:<id>` duplex streams
 * the server tunnels to remote clients.
 *
 * The published model deliberately mirrors AxnHostVm's shape
 * ({ ptys, defaultShell, defaultCwd, hostname } + the same /vm/* commands),
 * so RemoteBackend and any ramphastos consumer work unchanged against a
 * desktop authority and a hosted session alike.
 */
export class RemoteAuthority {
  private authority?: RamphastosAuthority;
  private ptys = new Map<string, PtyEntry>();
  private workspaces = new Map<string, string | undefined>();
  /** Per-client viewport claims: ptyId -> viewerId -> geometry. Every
   *  active client (desktop owner, web, phone) is an equal claimant; the
   *  effective PTY size is the smallest claim in the collection, and a
   *  client's claim is removed when it leaves the session. */
  private claims = new Map<string, Map<string, { cols: number; rows: number }>>();

  /** The PTY's natural size — geometry as last seen with NO claims
   *  clamping it. Captured when the first claim lands (published size is
   *  still pre-shrink then) and refreshed by reflectPtys while unclaimed.
   *  Without it, relaxing falls back to the published size — which the
   *  authority itself already shrank — and the PTY can never grow back
   *  when no local terminal reports a live size. */
  private baseSizes = new Map<string, { cols: number; rows: number }>();
  private streams = new Map<string, Set<RamphastosStream>>();
  /** Stream -> {ptyId, viewerId} so a stream close drops the right claim.
   *  A plain Map — entries are removed on close, and we iterate it to count
   *  a viewer's live streams for the /viewers roster. */
  private streamViewers = new Map<RamphastosStream, { id: string; viewer: string }>();
  /** Connected client roster — the /viewers model plane. A client proves
   *  liveness via reportViewer heartbeats (re-invoked every ~10s) plus
   *  claims and live streams; lastSeen past the TTL (~30s) with no live
   *  stream means the conn died without telling us — the entry expires. */
  private viewers = new Map<string, {
    name?: string; platform?: string; since: number; lastSeen: number;
    /** Pulls a stream closed as 'lost' again; older clients end the session. */
    repulls?: boolean;
  }>();
  /** Stale-viewer sweep interval — see `viewers`. */
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  /** Shared plugin-state plane — opaque JSON strings keyed `app:`/`sess:`. */
  private pluginStates = new Map<string, string>();
  private outputUnsubs = new Map<string, () => void>();
  /** Rolling output tail per PTY — always filled, served via `ptyTail`
   *  when no mounted xterm can serialize a scrollback (unmounted session,
   *  remote-spawned PTY). PtyHost.TailSnapshot's 64 KB equivalent — the
   *  late-attacher repaint for every viewer, not just the first. */
  private outputBuffers = new Map<string, { chunks: Uint8Array[]; bytes: number }>();
  private static readonly OUTPUT_TAIL_MAX = 64 * 1024;
  /** Last payload published per replace-path — identical patches are
   *  skipped instead of waking every viewer on each upstream save. */
  private lastPublished = new Map<string, string>();
  private backendUnsubs: (() => void)[] = [];
  private started = false;
  private reconnecting = false;
  /** Retry state for a failed start() — a denied hello must surface and
   *  retry (fresh token per attempt), not strand the console at 'idle'. */
  private stopped = false;
  private startRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private startRetryDelay = 3000;
  private stateCbs = new Set<(state: string) => void>();
  private lastConnState = 'idle';
  private consoleCbs = new Set<() => void>();
  private consoleSnapshot: RemoteConsoleSnapshot = {
    role: 'authority', state: 'idle', ptys: [], claims: {},
  };
  private defaultShell = '/bin/sh';
  private readonly opts: RemoteAuthorityOptions;

  constructor(opts: RemoteAuthorityOptions) {
    this.opts = opts;
  }

  get sessionId(): string | undefined {
    return this.authority?.sessionId;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    const token = await this.opts.getToken?.();
    // The authority only ever talks to the /remote hub, which authorizes the
    // hello envelope (`auth`), not the upgrade — so the token stays out of
    // the URL and no subprotocol is offered (older gateways select none).
    const url = this.opts.url;

    let authority: RamphastosAuthority;
    try {
      authority = await RamphastosAuthority.connect(url, {
        auth: token,
        // Tenant-scoped session id: '<sub>/<id>' makes ownership self-proving
        // on the gateway — survives restarts, needs no shared state.
        sessionId: scopeSessionId(this.opts.sessionId, token),
        webSocketOnly: this.opts.webSocketOnly,
        meta: { app: 'axn-term', ...this.opts.meta },
      });
    } catch (e) {
      // A denied hello (stale token, issuer drift, gateway restart) used to
      // strand the console at 'idle' forever — no visible failure, no
      // retry. Surface it and retry with a fresh token; stop() cancels.
      this.started = false;
      if (this.stopped) throw e;
      this.emitState('failed');
      this.startRetryTimer ??= setTimeout(() => {
        this.startRetryTimer = undefined;
        // reconnect()'s loop owns retries while it's active.
        if (!this.stopped && !this.reconnecting) void this.start().catch(() => {});
      }, this.startRetryDelay);
      this.startRetryDelay = Math.min(this.startRetryDelay * 2, 30_000);
      throw e;
    }
    // stop() ran while connect() was still in flight — nothing held a
    // reference to the new conn, so it would attach upstream and live on
    // as a zombie authority (stale model, dead subscriptions, competing
    // for _authorityConnId with the live instance — the parallel-authority
    // failure that corrupted remote I/O). Disconnect it and bail.
    if (this.stopped) {
      this.started = false;
      await authority.disconnect().catch(() => {});
      return;
    }
    this.startRetryDelay = 3000;
    this.authority = authority;

    // Subscribe before ANY further await — a fast authority_replaced (a
    // stale duplicate instance winning the attach race, then disconnecting
    // itself) can arrive in microseconds; the client lib closes a replaced
    // transport without emitting 'closed', so the onError channel is the
    // only signal — an empty listener set drops it and leaves the session
    // authority-less with an empty replica while we read 'connected'.
    authority.onInvoke((invoke) => this.handleInvoke(invoke.path, invoke.args));
    authority.onStreamRequest((req) => this.handleStreamRequest(req.stream));
    authority.onStream((s) => this.onStreamAnnounced(s));
    authority.onReady(() => this.publishSnapshot());
    authority.onError((e) => {
      if (e.body?.code === 'authority_replaced' && this.started && this.authority === authority)
        void this.reconnect();
    });
    this.subscribeBackendExit();

    // The connection's token was baked into the URL at connect() time and
    // JWTs expire — a dropped transport (gateway restart, network blip)
    // must trigger a FULL reconnect with a fresh token, not a reuse of the
    // dead connection. Without this the server reports authority_offline
    // forever while our status stays stale-'connected'.
    let reconnectGrace: ReturnType<typeof setTimeout> | undefined;
    authority.onStateChange?.((state) => {
      this.emitState(state);
      if (state === 'ready') {
        if (reconnectGrace) { clearTimeout(reconnectGrace); reconnectGrace = undefined; }
        return;
      }
      if (!this.started || this.authority !== authority) return;
      this.forgetStreams(authority);
      // 'closed' is the terminal state — reconnect now.
      if (state === 'closed') { void this.reconnect(); return; }
      // 'reconnecting' can livelock: SignalR keeps the transport up while
      // our re-hello is denied (expired JWT baked into hello.auth) — the
      // retries exhaust and the session stays offline forever. If a grace
      // period passes without 'ready', drop the whole connection and
      // reconnect with a fresh token.
      if (state === 'reconnecting' && !reconnectGrace) {
        reconnectGrace = setTimeout(() => {
          reconnectGrace = undefined;
          if (this.started && this.authority === authority) void this.reconnect();
        }, 12000);
      }
    });

    this.defaultShell = (await this.opts.backend.getDefaultShell?.()) ?? '/bin/sh';

    // The replace can land while connect() was still resolving — before any
    // listener existed — and the lib intentionalClose's the transport while
    // _state stays 'ready', so publishes drop silently on a dead conn
    // forever. Reconcile against the actual transport state; the field is
    // lib-internal (TS-private, runtime-readable) — if it changes shape the
    // check degrades to the old behaviour, it never misfires.
    const conn = (authority as unknown as { conn?: { state?: string } }).conn;
    if (conn && conn.state !== 'Connected') {
      void this.reconnect();
      return;
    }

    // 'ready' fired inside connect() — before our subscription landed — so
    // seed the console state here; without this it sits at 'idle' forever
    // and the rail dot never turns green.
    this.emitState(authority.state);

    // (Re-)publish after every (re)connect — onReady fires on first
    // connect and after each reconnect+resume.
    this.publishSnapshot();

    // The roster/claims are only as live as the clients that feed them —
    // without a sweep a dead conn's entries linger forever.
    this.sweepTimer ??= setInterval(() => this.sweepViewers(), 10_000);
  }

  /** Connection-state passthrough for status UIs ('ready'|'reconnecting'|'closed'). */
  onStateChange(cb: (state: string) => void): Unsubscribe {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  private emitState(state: string): void {
    this.lastConnState = state;
    for (const cb of this.stateCbs) cb(state);
    this.refreshConsole();
  }

  /**
   * The shared viewport/viewer state a remote console renders — claims +
   * the published PTY list + this host's identity. RemoteBackend exposes
   * the viewer-side counterpart, so the same console UI works on both.
   */
  readonly remoteConsole: RemoteConsole = {
    get: () => this.consoleSnapshot,
    subscribe: (cb) => {
      this.consoleCbs.add(cb);
      return () => this.consoleCbs.delete(cb);
    },
  };

  private refreshConsole(): void {
    const claims: Record<string, Record<string, { cols: number; rows: number }>> = {};
    for (const [id, m] of this.claims) {
      const row: Record<string, { cols: number; rows: number }> = Object.fromEntries(m);
      // The owner's live size is a claimant too — merge it under a stable
      // key so UI comparing claims (the constrained-by chip) sees it. The
      // shared plane keeps remote claims only (patchClaims).
      const own = this.ownerSizes.get(id);
      if (own) row['owner'] = own;
      claims[id] = row;
    }
    this.consoleSnapshot = {
      role: 'authority',
      state: this.lastConnState,
      hostName: hostname(),
      hostDevice: 'desktop',
      selfViewerId: 'owner',
      ptys: [...this.ptys.values()].map(publicEntry).map((p) => ({
        id: String(p.id),
        name: p.name === undefined ? undefined : String(p.name),
        sessionId: p.sessionId === undefined ? undefined : String(p.sessionId),
        cols: typeof p.cols === 'number' ? p.cols : undefined,
        rows: typeof p.rows === 'number' ? p.rows : undefined,
      })),
      claims,
      viewers: Object.fromEntries([
        ['owner', { name: hostname(), platform: 'desktop' }],
        ...[...this.viewers].map(
          ([id, v]) => [id, { name: v.name, platform: v.platform }] as const,
        ),
      ]),
    };
    for (const cb of this.consoleCbs) cb();
  }

  /**
   * Tear down the dead connection and start() again with a fresh token —
   * exponential backoff, bounded retries, then give up (status reflects
   * it via onStateChange).
   */
  private async reconnect(): Promise<void> {
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      this.emitState('reconnecting');
      for (let i = 0; this.started; i++) {
        await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** Math.min(i, 5), 15000)));
        if (!this.started) return;
        try {
          this.started = false;
          const stale = this.authority;
          this.authority = undefined;
          if (stale) this.forgetStreams(stale);
          // Kill the zombie transport before re-helloing — the server
          // rejects a second authority for an owned session.
          await stale?.disconnect().catch(() => {});
          await this.start();
          return;
        } catch (e) {
          this.emitState(`reconnect-failed:${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  /**
   * Feed the terminals the local app knows about — called whenever the
   * app's session/window model changes (desktop: on every stateStore.save).
   * Diffs against the published set and patches upstream.
   */
  reflectPtys(ptys: PublishedPty[], workspaces?: { id: string; name?: string }[]): void {
    if (workspaces) {
      this.workspaces.clear();
      for (const w of workspaces) this.workspaces.set(w.id, w.name);
      this.patchReplace('/workspaces', this.workspaceEntries());
    }
    const seen = new Set<string>();
    for (const p of ptys) {
      seen.add(p.id);
      const existing = this.ptys.get(p.id);
      if (existing) {
        const live = this.opts.getPtySize?.(existing.id);
        const cols = p.cols ?? live?.cols ?? existing.cols;
        const rows = p.rows ?? live?.rows ?? existing.rows;
        Object.assign(existing, { name: p.name, command: p.command, cwd: p.cwd ?? existing.cwd, workspaceId: p.workspaceId, sessionId: p.sessionId, kind: p.kind ?? existing.kind, appStatus: p.appStatus, process: p.process, cols, rows });
        // Unclaimed reflects carry the PTY's real (unclamped) geometry;
        // claimed ones carry the effective size — the live owner terminal
        // (never itself clamped) is the only trustworthy natural size then.
        if (!this.claims.has(p.id) && cols !== undefined && rows !== undefined)
          this.baseSizes.set(p.id, { cols, rows });
        else if (live) this.baseSizes.set(p.id, live);
      } else {
        this.ptys.set(p.id, {
          ...p,
          status: 'running',
          spawnedAt: new Date().toISOString(),
        });
        if (p.cols && p.rows) this.baseSizes.set(p.id, { cols: p.cols, rows: p.rows });
        // Capture the output tail from birth (PtyHost semantics) — output
        // before the first viewer attaches still repaints a later one.
        this.subscribeOutput(p.id);
      }
    }
    for (const id of [...this.ptys.keys()]) {
      const entry = this.ptys.get(id)!;
      // Remote-spawned PTYs aren't represented in window state — they leave
      // the model only when their PTY actually exits/closes.
      if (!seen.has(id) && !entry.remote) this.removePty(id, 'closed');
    }
    this.patchPtys();
  }

  /** Drop the connection; local PTYs keep running. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = undefined;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const unsub of this.backendUnsubs) unsub();
    this.backendUnsubs = [];
    for (const unsub of this.outputUnsubs.values()) unsub();
    this.outputUnsubs.clear();
    this.streams.clear();
    this.streamViewers.clear();
    this.viewers.clear();
    // Nobody watches any more — the terminals get their own size back.
    for (const id of [...this.claims.keys()]) {
      this.claims.delete(id);
      this.applyEffectiveSize(id);
    }
    this.publishSizes();
    this.appliedSizes.clear();
    await this.authority?.disconnect();
    this.authority = undefined;
  }

  // ---- model ----

  private snapshot(): Record<string, unknown> {
    const viewportClaims: Record<string, Record<string, { cols: number; rows: number }>> = {};
    for (const [id, m] of this.claims) viewportClaims[id] = Object.fromEntries(m);
    return {
      device: 'desktop',
      hostname: hostname(),
      defaultCwd: '/',
      defaultShell: this.defaultShell,
      opensSubShells: !!this.opts.onOpenSubShell,
      ptys: [...this.ptys.values()].filter((e) => !e.remote).map(publicEntry),
      workspaces: this.workspaceEntries(),
      viewportClaims,
      ptySizes: this.sharedSizes(),
      pluginStates: [...this.pluginStates].map(([key, data]) => ({ key, data })),
      viewers: Object.fromEntries(
        [...this.viewers].map(([id, v]) => [id, { name: v.name, platform: v.platform }]),
      ),
    };
  }

  private publishSnapshot(): void {
    const snap = this.snapshot();
    // The snapshot is the new baseline — seed the dedupe map from it so
    // post-reconnect patches aren't skipped (or duplicated) on stale data.
    for (const [k, v] of Object.entries(snap)) {
      this.lastPublished.set(`/${k}`, JSON.stringify(v));
    }
    this.authority?.publishSnapshot(snap);
  }

  private workspaceEntries(): { id: string; name?: string }[] {
    return [...this.workspaces].map(([id, name]) => ({ id, name }));
  }

  /**
   * Whole-value replace with dedupe: every upstream save calls reflectPtys
   * and status/progress churn used to publish an identical /ptys patch on
   * each ~2s flush — every replica onChange then reloaded the mirror and
   * blanked locally-derived fields (the repo row flicker on the panel).
   */
  /**
   * Write a shared plugin-state entry — the local half of `setPluginState`,
   * callable by the host itself (e.g. publishing `app:icons` on settings
   * change). Does not fire `onSharedState` — that is for client writes.
   */
  setSharedState(key: string, data: string | undefined): void {
    if (data === undefined || data === '') this.pluginStates.delete(key);
    else this.pluginStates.set(key, data);
    this.patchReplace(
      '/pluginStates',
      [...this.pluginStates].map(([key, data]) => ({ key, data })),
    );
  }

  private patchReplace(path: string, value: unknown): void {
    const json = JSON.stringify(value);
    if (this.lastPublished.get(path) === json) return;
    this.lastPublished.set(path, json);
    this.authority?.publishPatch([{ op: 'replace', path, value }]);
  }

  private patchPtys(): void {
    // Whole-array replace — the set is small and the diff bookkeeping of
    // index-addressed ops buys nothing here.
    // remote-spawned entries are stream-only — never published, so the
    // shared model mirrors the host's sessions and nothing else.
    this.patchReplace('/ptys', [...this.ptys.values()].filter((e) => !e.remote).map(publicEntry));
    this.refreshConsole();
  }

  private removePty(id: string, reason: string): void {
    this.ptys.delete(id);
    this.outputBuffers.delete(id);
    this.outputUnsubs.get(id)?.();
    this.outputUnsubs.delete(id);
    this.closeStreams(id, reason);
    this.claims.delete(id);
    this.ownerSizes.delete(id);
    this.baseSizes.delete(id);
    this.appliedSizes.delete(id);
    this.poking.delete(id);
  }

  /** Smallest geometry among all claims plus the owner's live size. */
  private effectiveSize(id: string): { cols: number; rows: number } | undefined {
    const e = this.ptys.get(id);
    const own = this.ownerSizes.get(id)
      ?? this.opts.getPtySize?.(id)
      ?? this.baseSizes.get(id)
      ?? (e?.cols && e.rows ? { cols: e.cols, rows: e.rows } : undefined);
    const m = this.claims.get(id);
    if ((!m || m.size === 0) && !own) return undefined;
    let cols = own?.cols ?? Infinity;
    let rows = own?.rows ?? Infinity;
    for (const c of m?.values() ?? []) {
      cols = Math.min(cols, c.cols);
      rows = Math.min(rows, c.rows);
    }
    return { cols, rows };
  }

  /** Last geometry actually written to the real PTY — a claim burst whose
   *  effective size doesn't move (all claims above the current minimum, or
   *  a flap that lands on the same value) must not syscall per event. */
  private appliedSizes = new Map<string, { cols: number; rows: number }>();

  private applyEffectiveSize(id: string): void {
    const size = this.effectiveSize(id);
    if (!size) return;
    const cur = this.appliedSizes.get(id);
    if (cur?.cols === size.cols && cur?.rows === size.rows) return;
    this.appliedSizes.set(id, size);
    this.opts.backend.resize(id, size.cols, size.rows);
    this.publishSizes();
  }

  /** Real size of every PTY of the model somebody watches. Viewers of a
   *  claim-less stream (viewport paused) draw it in that size too. */
  private sharedSizes(): Record<string, PtySize> {
    const sizes: Record<string, PtySize> = {};
    for (const [id, e] of this.ptys) {
      if (e.remote || (!this.claims.has(id) && !this.streams.has(id))) continue;
      const size = this.effectiveSize(id);
      if (size) sizes[id] = size;
    }
    return sizes;
  }

  private toldSizes: Record<string, PtySize> = {};
  /** Tell every device, the owner's own views included, what to draw in. */
  private publishSizes(): void {
    const before = this.toldSizes;
    const sizes = (this.toldSizes = this.sharedSizes());
    for (const [id, size] of Object.entries(sizes))
      if (before[id]?.cols !== size.cols || before[id].rows !== size.rows) this.opts.onPtySize?.(id, size);
    for (const id of Object.keys(before)) {
      if (sizes[id]) continue;
      // A buffer without a view has no size of its own to return to.
      const own = this.effectiveSize(id);
      if (own) this.opts.onPtySize?.(id, own);
      this.opts.onPtySize?.(id, undefined);
    }
    this.patchReplace('/ptySizes', sizes);
  }

  /** Owner-side geometry: the local terminal's size is ONE claimant like
   * any viewer — never a direct PTY write. The desktop's xterm re-asserts
   * its size on every fit/layout event; routed through here the PTY still
   * takes min(all claims), so local resizes can no longer fight remote
   * claims (the width flicker where 'sometimes the smallest wins'). */
  private ownerSizes = new Map<string, { cols: number; rows: number }>();
  claimOwnerSize(id: string, cols: number, rows: number): void {
    // Remote-spawned PTYs take the caller's geometry directly — no claims.
    if (this.ptys.get(id)?.remote) { this.opts.backend.resize(id, cols, rows); return; }
    const cur = this.ownerSizes.get(id);
    if (cur?.cols === cols && cur?.rows === rows) return;
    this.ownerSizes.set(id, { cols, rows });
    this.baseSizes.set(id, { cols, rows });
    this.applyEffectiveSize(id);
  }

  private dropClaim(id: string, viewer: string): void {
    const m = this.claims.get(id);
    if (!m?.delete(viewer)) return;
    if (!m.size) this.claims.delete(id);
    this.applyEffectiveSize(id);
    this.patchClaims();
  }

  private readonly poking = new Set<string>();
  /** Force the foreground program to repaint: shrink the REAL pty one row
   * below the effective size and restore. A claim-clamped resize never
   * moves a shared PTY (same value → no SIGWINCH), so owner and viewer
   * nudges both route through here instead of fighting the claims map.
   * Back-to-back pokes coalesce — the restore resizes to whatever the
   * effective size is THEN (a claim landing mid-poke still wins). */
  pokePty(id: string): void {
    const size = this.effectiveSize(id) ?? this.baseSizes.get(id);
    if (!size || size.rows < 2 || this.poking.has(id)) return;
    this.poking.add(id);
    this.opts.backend.resize(id, size.cols, size.rows - 1);
    setTimeout(() => {
      this.poking.delete(id);
      const cur = this.effectiveSize(id) ?? size;
      this.opts.backend.resize(id, cur.cols, cur.rows);
    }, 80);
  }

  private patchClaims(): void {
    const value: Record<string, Record<string, { cols: number; rows: number }>> = {};
    for (const [id, m] of this.claims) value[id] = Object.fromEntries(m);
    this.patchReplace('/viewportClaims', value);
    this.publishSizes();
    this.refreshConsole();
  }

  private patchViewers(): void {
    this.patchReplace(
      '/viewers',
      Object.fromEntries(
        [...this.viewers].map(([id, v]) => [id, { name: v.name, platform: v.platform }]),
      ),
    );
    this.refreshConsole();
  }

  private touchViewer(viewer: string, name?: string, platform?: string, repulls?: boolean): void {
    if (viewer === 'anon') return;
    const cur = this.viewers.get(viewer);
    if (cur) {
      cur.lastSeen = Date.now();
      if (name !== undefined) cur.name = name;
      if (platform !== undefined) cur.platform = platform;
      cur.repulls ||= repulls;
    } else {
      const now = Date.now();
      this.viewers.set(viewer, { name, platform, since: now, lastSeen: now, repulls });
    }
    this.patchViewers();
  }

  /** Stale-viewer sweep: a conn that dies without unclaiming (app killed,
   *  tab closed, network drop before stream-close lands) leaves claims and
   *  a roster entry behind. Heartbeats (reportViewer) refresh lastSeen; a
   *  live stream also proves liveness — older clients never heartbeat but
   *  stay listed while they hold one. Everything else past the TTL expires:
   *  claims (they pin the effective viewport) and the roster entry. The hub
   *  never closes the streams of a viewer that is gone, so they are closed
   *  here — later, a browser slows the heartbeat of a hidden tab to 1/min. */
  private sweepViewers(): void {
    const cutoff = Date.now() - 30_000;
    const gone = Date.now() - 120_000;
    for (const [id, e] of this.ptys)
      if (e.remote && e.exitedAt !== undefined && e.exitedAt < cutoff) this.removePty(id, 'closed');
    let claimsChanged = false;
    let rosterChanged = false;
    for (const [viewer, v] of this.viewers) {
      if (v.lastSeen >= cutoff) continue;
      // Claims pin the effective viewport — they expire on a stale
      // heartbeat no matter what. A lingering stream proves output
      // subscription, not an active viewport: a dead client whose socket
      // the server hasn't reaped yet must not keep the host's PTY pinned
      // at its geometry forever.
      for (const [id, m] of this.claims) {
        if (!m.delete(viewer)) continue;
        if (!m.size) this.claims.delete(id);
        this.applyEffectiveSize(id);
        claimsChanged = true;
      }
      const streams = [...this.streamViewers].filter(([, ref]) => ref.viewer === viewer);
      if (streams.length && !(v.repulls && v.lastSeen < gone)) continue;
      for (const [s] of streams) {
        s.close('lost');
        this.onStreamClosed(s);
      }
      this.viewers.delete(viewer);
      rosterChanged = true;
    }
    if (claimsChanged) this.patchClaims();
    if (rosterChanged) this.patchViewers();
  }

  /** Drop a viewer from the roster once it holds no stream and no claim. */
  private pruneViewer(viewer: string): void {
    for (const ref of this.streamViewers.values()) if (ref.viewer === viewer) return;
    for (const m of this.claims.values()) if (m.has(viewer)) return;
    if (this.viewers.delete(viewer)) this.patchViewers();
  }

  // ---- streams (demand-driven: nothing flows while nobody watches) ----

  /**
   * Clients pull `pty:<id>` streams — granting echoes a stream-open which
   * the server announces back to us via onStream. No PTY bytes cross the
   * wire until a remote actually opens a stream.
   */
  private handleStreamRequest(name: string): boolean | { direction: 'duplex' } {
    const id = streamPtyRef(name).id;
    return id !== undefined && this.ptys.has(id)
      ? { direction: 'duplex' }
      : false;
  }

  private onStreamAnnounced(s: RamphastosStream): void {
    // The library reports a close here too, after onClose.
    if (s.closed) return;
    const ref = streamPtyRef(s.name);
    if (ref.id === undefined) return;
    const { id, viewer } = ref;
    if (!this.ptys.has(id)) {
      s.close('gone');
      return;
    }
    this.streamViewers.set(s, { id, viewer });
    if (viewer) this.touchViewer(viewer);
    let set = this.streams.get(id);
    if (!set) { set = new Set(); this.streams.set(id, set); }
    set.add(s);
    // No server-side replay here — the client fetches `ptyTail` (scrollback
    // or the rolling output tail) and paints it BEFORE live frames;
    // writing the buffer into the stream as well would double-paint.
    s.onData((data) => this.opts.backend.write(id, decodeUtf8(data)));
    s.onClose((reason) => this.onStreamClosed(s, reason));
    this.subscribeOutput(id);
    this.publishSizes();
  }

  private subscribeOutput(id: string): void {
    if (this.outputUnsubs.has(id)) return; // survives stream re-opens
    this.outputUnsubs.set(
      id,
      this.opts.backend.onOutput(id, (data) => {
        // Rolling tail regardless of who's watching — ptyTail only serves
        // scrollback while the host's xterm is mounted, so this buffer is
        // the ONLY replay a second viewer (browser + phone) or an
        // unmounted-session attach can paint; without it they open black.
        let buf = this.outputBuffers.get(id);
        if (!buf) this.outputBuffers.set(id, (buf = { chunks: [], bytes: 0 }));
        // One batch of output can be larger than the whole tail: keep its end.
        const max = RemoteAuthority.OUTPUT_TAIL_MAX;
        const kept = data.length > max ? data.slice(-max) : data;
        buf.chunks.push(kept);
        buf.bytes += kept.length;
        while (buf.bytes > max) {
          const oldest = buf.chunks[0];
          const cut = Math.min(buf.bytes - max, oldest.length);
          if (cut === oldest.length) buf.chunks.shift();
          else buf.chunks[0] = oldest.subarray(cut);
          buf.bytes -= cut;
        }
        const set = this.streams.get(id);
        if (set?.size)
          for (const s of set) {
            // A zombie stream (socket dead, close not yet reaped) must not
            // starve the other viewers' fanout — drop it and keep going.
            try { s.write(data); } catch { s.close('lost'); }
          }
      }),
    );
  }

  /** The hub closed all streams when it lost us, and a restarted one numbers
   *  them from 1 again — an old stream would answer to a new one's id. */
  private forgetStreams(authority: RamphastosAuthority): void {
    authority.streams.clear();
    this.streams.clear();
    this.streamViewers.clear();
  }

  /** Our own close is not reported back — the bookkeeping goes here. */
  private closeStreams(id: string, reason: string): void {
    const set = this.streams.get(id);
    this.streams.delete(id);
    for (const s of set ?? []) {
      this.streamViewers.delete(s);
      s.close(reason);
    }
    this.publishSizes();
  }

  private onStreamClosed(s: RamphastosStream, _reason?: string): void {
    const ref = this.streamViewers.get(s);
    this.streamViewers.delete(s);
    if (!ref) return;
    const { id, viewer } = ref;
    const set = this.streams.get(id);
    set?.delete(s);
    if (!set?.size) this.streams.delete(id);
    // The output pipe stays: with zero viewers the rolling tail keeps
    // filling, so the next attach replays the session's recent output —
    // releasing it here would leave every detached-until-now window black.
    const entry = this.ptys.get(id);
    // Only PTYs this authority spawned may die with their stream — a
    // mirrored PTY belongs to the local session; a viewer detach, page
    // reload, or reconnect must never kill it (AxnHostVm's hosted semantic
    // does not transfer to the desktop mirror).
    if (entry?.remote && !set?.size) {
      this.opts.backend.close(id);
      return;
    }
    // This client's claim leaves the collection — the PTY relaxes to the
    // smallest width still claimed (or the owner's own geometry). Two tabs of
    // one browser share the viewer id: it leaves with the last of them.
    if (viewer && ![...(set ?? [])].some((o) => this.streamViewers.get(o)?.viewer === viewer)) {
      this.dropClaim(id, viewer);
      this.pruneViewer(viewer);
    }
    this.publishSizes();
  }

  private subscribeBackendExit(): void {
    const backend = this.opts.backend;
    // Runs again on every reconnect.
    for (const unsub of this.backendUnsubs) unsub();
    this.backendUnsubs = [
      backend.onSessionExit?.((ptyId) => this.onPtyExited(ptyId, null)) ?? (() => {}),
      backend.onSubshellExit?.((ptyId, code) => this.onPtyExited(ptyId, code)) ?? (() => {}),
    ];
  }

  private onPtyExited(id: string, code: number | null): void {
    const entry = this.ptys.get(id);
    if (!entry) return;
    entry.status = 'exited';
    entry.exitCode = code;
    entry.exitedAt = Date.now();
    this.patchPtys();
    // Keep the entry — viewers see the dead terminal until it is removed
    // (state save for sessions; closePty or the sweep for remote-spawned,
    // whose output may still be fetched).
    this.claims.delete(id);
    this.closeStreams(id, code !== null ? `exited:${code}` : 'exited');
    this.outputUnsubs.get(id)?.();
    this.outputUnsubs.delete(id);
  }

  // ---- forwarded invokes (same /vm/* vocabulary as AxnHostVm) ----

  private async handleInvoke(path: string, args: unknown[]): Promise<unknown> {
    const command = path.replace(/^\/?(vm\/)?/, '');
    const a = args.map((x) => (x === null ? undefined : x));
    const backend = this.opts.backend;
    switch (command) {
      case 'createPty':
        return this.createPty(
          String(a[0]),
          num(a[1]) ?? 80,
          num(a[2]) ?? 24,
          a[3] === undefined ? undefined : String(a[3]),
          a[4] === undefined ? undefined : String(a[4]),
        );
      case 'closePty': {
        const id = String(a[0]);
        const entry = this.ptys.get(id);
        if (!entry) return noSuchPty(id);
        // A remote close kills only what it spawned — a mirrored PTY is
        // owned by the local session; "closing" it remotely detaches and
        // removes it from the mirror until the next model reflect.
        if (entry.remote) backend.close(id);
        this.removePty(id, 'closed');
        this.patchPtys();
        return { ok: true };
      }
      case 'resizePty': {
        const id = String(a[0]);
        const r = this.requirePty(id);
        if ('error' in r) return r;
        const cols = num(a[1]) ?? 80;
        const rows = num(a[2]) ?? 24;
        // Remote-owned PTYs take the viewer's geometry directly.
        if (r.remote) {
          backend.resize(id, cols, rows);
          r.cols = cols;
          r.rows = rows;
          this.patchPtys();
          return { ok: true };
        }
        // Mirrored PTY: this is a viewport claim, not a size command. The
        // PTY takes the smallest geometry across all active claimants.
        const viewer = a[3] === undefined ? 'anon' : String(a[3]);
        this.touchViewer(viewer);
        let m = this.claims.get(id);
        if (!m) {
          m = new Map();
          this.claims.set(id, m);
          // First claim — snapshot the pre-shrink size as the relax target.
          const natural = this.opts.getPtySize?.(id) ?? (r.cols && r.rows ? { cols: r.cols, rows: r.rows } : undefined);
          if (natural) this.baseSizes.set(id, natural);
        }
        m.set(viewer, { cols, rows });
        this.applyEffectiveSize(id);
        this.patchClaims();
        return { ok: true };
      }
      case 'unclaimViewport': {
        // A client left the session (hidden/paused) — remove its claim.
        const id = String(a[0]);
        const viewer = a[1] === undefined ? 'anon' : String(a[1]);
        this.dropClaim(id, viewer);
        return { ok: true };
      }
      case 'pauseViewport': {
        // Drop every claim held by this client.
        const viewer = a[0] === undefined ? 'anon' : String(a[0]);
        for (const id of [...this.claims.keys()]) this.dropClaim(id, viewer);
        return { ok: true };
      }
      case 'pokePty': {
        // A viewer wants the foreground program to repaint — poke the
        // REAL pty at the effective size (resizePty would only update the
        // claim and, clamped to the same geometry, fire no SIGWINCH).
        const r = this.requirePty(String(a[0]));
        if ('error' in r) return r;
        this.pokePty(String(a[0]));
        return { ok: true };
      }
      case 'resumeViewport':
        return { ok: true };
      case 'reportViewer': {
        // A client announces itself: name + platform for the /viewers roster.
        const viewer = a[0] === undefined ? 'anon' : String(a[0]);
        this.touchViewer(
          viewer,
          a[1] === undefined ? undefined : String(a[1]),
          a[2] === undefined ? undefined : String(a[2]),
          a[3] === true,
        );
        return { ok: true };
      }
      case 'setPtyMeta': {
        // Session-model fields (rename, workspace move, re-parenting after
        // a sub-shell promotion). Undefined args leave the field untouched —
        // AxnHostVm's command vocabulary, mirrored for client-authoritative
        // sessions; without it every phone-side edit answers 'unknown
        // command' and never syncs back.
        const id = String(a[0]);
        const entry = this.ptys.get(id);
        if (!entry) return noSuchPty(id);
        if (a[1] !== undefined) entry.sessionId = String(a[1]);
        if (a[2] !== undefined) entry.workspaceId = String(a[2]);
        if (a[3] !== undefined) entry.name = String(a[3]);
        if (a[4] !== undefined) entry.kind = String(a[4]) as PtyEntry['kind'];
        this.patchPtys();
        return { ok: true };
      }
      case 'openSession': {
        // Viewer-driven session creation — the only way to "spawn" on a
        // client-authoritative host: the app opens a real session, its
        // model reflect publishes it to every device.
        if (!this.opts.onOpenSession) return { ok: false, error: 'openSession unsupported' };
        const id = await this.opts.onOpenSession({
          name: a[0] === undefined ? undefined : String(a[0]),
          cwd: a[1] === undefined ? undefined : String(a[1]),
          workspaceId: a[2] === undefined ? undefined : String(a[2]),
          ...sessionViewOf(a[3]),
        });
        return id ? { ok: true, id } : { ok: false, error: 'session not opened' };
      }
      case 'openSubShell':
        return this.openSubShell(a);
      case 'closeSubShell':
        if (!this.opts.onCloseSubShell) return { ok: false, error: 'closeSubShell unsupported' };
        this.opts.onCloseSubShell(String(a[0]));
        return { ok: true };
      case 'upsertWorkspace': {
        // Shared workspace names — rename on one device lands everywhere.
        const id = String(a[0]);
        const name = a[1] === undefined ? undefined : String(a[1]);
        this.workspaces.set(id, name ?? this.workspaces.get(id));
        this.patchReplace('/workspaces', this.workspaceEntries());
        return { ok: true };
      }
      case 'setPluginState': {
        // Generic shared plane — opaque JSON strings keyed `app:`/`sess:`.
        // Absent/empty data clears the entry (AxnHostVm semantics).
        const key = String(a[0]);
        const data = a[1] === undefined ? undefined : String(a[1]);
        this.setSharedState(key, data);
        this.opts.onSharedState?.(key, data);
        return { ok: true };
      }
      case 'ptyTail': {
        const r = this.requirePty(String(a[0]));
        if ('error' in r) return r;
        const data = await this.opts.getScrollback?.(String(a[0]));
        let bytes =
          typeof data === 'string' ? new TextEncoder().encode(data) : data;
        if (!bytes?.length) {
          // No mounted-xterm scrollback (unmounted session, remote-spawned
          // PTY) — the rolling output tail is the attach repaint, exactly
          // AxnHostVm's PtyTail → PtyHost.TailSnapshot.
          const buf = this.outputBuffers.get(String(a[0]));
          if (buf?.bytes) {
            bytes = new Uint8Array(buf.bytes);
            let off = 0;
            for (const c of buf.chunks) { bytes.set(c, off); off += c.length; }
          }
        }
        return { ok: true, data: bytes?.length ? toB64(bytes) : undefined };
      }
      case 'ptyCwd': {
        const r = this.requirePty(String(a[0]));
        if ('error' in r) return r;
        return { ok: true, cwd: (await backend.getCwd?.(String(a[0]))) ?? r.cwd ?? null };
      }
      case 'ptyTty': {
        const r = this.requirePty(String(a[0]));
        if ('error' in r) return r;
        return { ok: true, tty: (await backend.getTty?.(String(a[0]))) ?? null };
      }
      case 'ptyFgProcess': {
        const r = this.requirePty(String(a[0]));
        if ('error' in r) return r;
        return { ok: true, process: (await backend.getForegroundProcess?.(String(a[0]))) ?? null };
      }
      case 'fsRead': {
        const id = String(a[0]);
        const path = await this.resolvePath(id, String(a[1]));
        if (path === undefined) return noSuchPty(id);
        if (a[2] === 'base64') {
          if (!backend.readBytes) return { ok: false, error: 'binary reads unsupported' };
          try {
            const bytes = await backend.readBytes(id, path);
            return { ok: true, contents: toB64(bytes), resolved: path };
          } catch (e) {
            return { ok: false, error: String(e), resolved: path };
          }
        }
        return backend.readFile ? backend.readFile(id, path) : { ok: false, error: 'fs unsupported', resolved: path };
      }
      case 'fsWrite': {
        const id = String(a[0]);
        const path = await this.resolvePath(id, String(a[1]));
        if (path === undefined) return noSuchPty(id);
        return backend.writeFile
          ? backend.writeFile(id, path, String(a[2] ?? ''))
          : { ok: false, error: 'fs unsupported', resolved: path };
      }
      case 'fsStat': {
        const id = String(a[0]);
        const entry = this.ptys.get(id);
        if (!entry) return noSuchPty(id);
        const cwd = (await backend.getCwd?.(id)) ?? entry.cwd ?? '/';
        // "not found" is the one error a client reads as "does not exist" —
        // a stat that could not be answered must not be reported as that.
        let stat: PathStat | null;
        try {
          stat = backend.statPath ? await backend.statPath(id, cwd, String(a[1])) : null;
        } catch (e) {
          return { ok: false, error: `stat failed: ${String(e)}` };
        }
        return stat
          ? {
              ok: true, resolved: stat.path, isFile: stat.isFile, isDir: stat.isDir,
              modifiedAt: stat.modifiedAt, size: stat.size,
            }
          : { ok: false, error: 'not found' };
      }
      case 'fsList': {
        const id = String(a[0]);
        const path = await this.resolvePath(id, String(a[1]));
        if (path === undefined) return noSuchPty(id);
        if (!backend.listDir) return { ok: false, error: 'fs unsupported' };
        try {
          return { ok: true, entries: await backend.listDir(id, path) };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      }
      case 'fsMkdir': {
        const id = String(a[0]);
        const path = await this.resolvePath(id, String(a[1]));
        if (path === undefined) return noSuchPty(id);
        if (!backend.mkdir) return { ok: false, error: 'fs unsupported' };
        try {
          await backend.mkdir(id, path);
          return { ok: true, resolved: path };
        } catch (e) {
          return { ok: false, error: String(e), resolved: path };
        }
      }
      case 'exec': {
        const id = String(a[0]);
        const entry = this.ptys.get(id);
        if (!entry) return noSuchPty(id);
        const argv = a[1] as string[] | undefined;
        const command = a[2] as string | undefined;
        const cwd = (a[3] as string | undefined) ?? entry.cwd;
        if (!backend.exec && !backend.execGit) return { ok: false, error: 'exec unsupported' };
        try {
          const stdout =
            command !== undefined
              ? await backend.exec!(id, command, cwd)
              : argv && argv[0] === 'git' && backend.execGit
                ? await backend.execGit(id, cwd ?? '/', argv.slice(1))
                : await backend.exec!(id, (argv ?? []).map(shellQuote).join(' '), cwd);
          return { ok: true, stdout };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      }
      default:
        return { ok: false, error: `unknown command '${command}'` };
    }
  }

  private async createPty(
    id: string,
    cols: number,
    rows: number,
    cmd?: string,
    cwd?: string,
  ): Promise<Record<string, unknown>> {
    if (this.ptys.has(id)) return { ok: true, spawned: false, id };
    if (cmd === undefined && !this.opts.remoteSpawn) {
      // Mirroring means mirroring — a remote interactive spawn could never
      // land in the host's model; reject instead of inventing a ghost.
      return { ok: false, error: 'mirrored host — sessions are created in the shared model' };
    }
    const backend = this.opts.backend;
    try {
      // One-shot commands spawn as detached sub-shell PTYs; interactive
      // terminals as ordinary sessions. Either way the desktop owns the
      // process — the remote side gets a live pty:<id> stream.
      if (cmd !== undefined && backend.createSubshell) {
        await backend.createSubshell(id, { parentId: id, command: cmd, cwd, cols, rows });
      } else {
        await backend.createSession(id, { cols, rows, cwd });
      }
    } catch (e) {
      return { ok: false, error: String(e) };
    }
    this.ptys.set(id, {
      id, command: cmd, cwd, cols, rows,
      status: 'running', remote: true, kind: 'detached',
      spawnedAt: new Date().toISOString(),
    });
    // Subscribe immediately — output emitted before a viewer attaches is
    // buffered and replayed on stream open instead of being lost.
    this.subscribeOutput(id);
    this.patchPtys();
    return { ok: true, spawned: true, id };
  }

  /** `/vm/openSubShell`: id, session, command, cwd, label, agent, cols, rows. */
  private async openSubShell(a: unknown[]): Promise<Record<string, unknown>> {
    const refuse = (error: string) => ({ ok: false, error });
    if (!this.opts.onOpenSubShell) return refuse('openSubShell unsupported');
    const [id, sessionId, ...texts] = a.slice(0, 6);
    if (typeof id !== 'string' || !SUB_SHELL_ID.test(id)) return refuse('invalid sub-shell id');
    if (texts.some((v) => v !== undefined && !isSpawnText(v))) return refuse('invalid arguments');
    const [command, cwd, label, agent] = texts as (string | undefined)[];
    const known = this.ptys.get(id);
    const rerun =
      known?.kind === 'subshell' && known.sessionId === sessionId && known.status === 'exited';
    if (known && !rerun) return refuse(`'${id}' is already in use`);
    const session = [...this.ptys.values()].find(
      (e) => e.kind === 'session' && !e.remote && e.sessionId === sessionId,
    );
    if (!session?.sessionId) return refuse(`no session '${String(sessionId)}'`);
    if (rerun) {
      known.status = 'running';
      this.outputBuffers.delete(id);
      this.subscribeOutput(id);
    }
    try {
      await this.opts.onOpenSubShell({
        id, sessionId: session.sessionId, command, cwd, label, agent,
        cols: spawnSize(a[6], 80), rows: spawnSize(a[7], 24),
      });
    } catch (e) {
      if (rerun) known.status = 'exited';
      return refuse(e instanceof Error ? e.message : String(e));
    }
    if (rerun) this.patchPtys();
    return { ok: true };
  }

  /** Resolve a possibly-relative path against the PTY's live cwd. */
  private async resolvePath(id: string, path: string): Promise<string | undefined> {
    const entry = this.ptys.get(id);
    if (!entry) return undefined;
    if (path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)) return path;
    const cwd = (await this.opts.backend.getCwd?.(id)) ?? entry.cwd;
    return cwd ? `${cwd.replace(/\/$/, '')}/${path}` : path;
  }

  private requirePty(id: string): PtyEntry | { error: string } {
    const entry = this.ptys.get(id);
    return entry ?? { error: `no live pty '${id}'` };
  }
}

function publicEntry(e: PtyEntry): Record<string, unknown> {
  const o: Record<string, unknown> = {
    id: e.id, name: e.name, command: e.command, cwd: e.cwd,
    cols: e.cols ?? 80, rows: e.rows ?? 24,
    status: e.status, exitCode: e.exitCode ?? null,
    workspaceId: e.workspaceId, sessionId: e.sessionId, kind: e.kind,
    appStatus: e.appStatus, process: e.process,
    spawnedAt: e.spawnedAt,
  };
  // undefined is not a JSON value — drop it so the server's patch applier
  // never sees it.
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/** `pty:<id>@<viewer>` -> parts (viewer optional for older clients). */
const streamPtyRef = (name: string): { id?: string; viewer: string } => {
  if (!name.startsWith('pty:')) return { viewer: '' };
  const ref = name.slice(4);
  const at = ref.lastIndexOf('@');
  return at >= 0
    ? { id: ref.slice(0, at), viewer: ref.slice(at + 1) }
    : { id: ref, viewer: '' };
};

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const SUB_SHELL_ID = /^sh-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Something a process can be started with (Linux caps one argument at 128 KiB). */
const isSpawnText = (v: unknown): v is string =>
  typeof v === 'string' && v.length < 128 * 1024 && !v.includes('\0');

const spawnSize = (v: unknown, fallback: number): number =>
  Math.min(1000, Math.max(2, Math.floor(num(v) ?? fallback)));

const noSuchPty = (id: string) => ({ ok: false, error: `no live pty '${id}'` });

const decodeUtf8 = (data: Uint8Array): string => new TextDecoder().decode(data);

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function shellQuote(arg: string): string {
  return /^[a-zA-Z0-9_\-./:=]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function hostname(): string {
  // Browser/tauri runtimes don't expose os.hostname(); the meta/device
  // identity carries the real name — this is a display fallback.
  return 'desktop';
}

/** The view part of a `/vm/openSession` request — a JSON string, absent from
 *  older viewers. Anything malformed falls back to the desktop's defaults. */
function sessionViewOf(raw: unknown): Pick<SessionOpenRequest, 'shell' | 'mainView' | 'acpCommand'> {
  let view: Record<string, unknown> | null = null;
  try {
    view = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown> | null) : null;
  } catch {
    // malformed
  }
  const { shell, mainView, acpCommand } = view ?? {};
  return {
    ...(typeof shell === 'string' ? { shell } : {}),
    ...(mainView === 'shell' || mainView === 'agent' ? { mainView } : {}),
    ...(Array.isArray(acpCommand) && acpCommand.length > 0 && acpCommand.every((x) => typeof x === 'string')
      ? { acpCommand: acpCommand as string[] }
      : {}),
  };
}
