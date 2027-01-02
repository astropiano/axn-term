import type {
  DirEntry,
  FsResult,
  DiskSpaceReport,
  MemoryStats,
  PathStat,
  PtySpawnOptions,
  SessionBackend,
  SubshellSpawnOptions,
  Unsubscribe,
} from './types';

/**
 * SessionBackend multiplexer: routes every session-scoped call to the
 * backend bound to that PTY id, so remote sessions (a `WsBackend` to a
 * paired host) coexist with local ones behind one backend instance.
 *
 * Routes resolve two ways, in order:
 *  1. `routes` — explicit ptyId → backend bindings. Written when a
 *     sub-shell is spawned through `createSubshell` (it inherits its
 *     parent's backend) or by the resolver, cleared on `close`.
 *  2. `resolve(ptyId)` — a callback the session layer installs; it maps a
 *     PTY id to its owning session and from `session.remote` to the remote
 *     backend (or to an "unavailable" stub when the pairing is gone).
 *     Session-derived, so restored remote sessions re-route on reload.
 *
 * Unrouted ids fall back to `local`. Methods without a session id
 * (`getDefaultShell`, `getShells`, `getMemoryStats`, `spawnProcess`,
 * `setViewportPaused`) always go to `local` — a remote host's answer has
 * no per-session channel anyway.
 *
 * Optional methods exist on the multiplexer only when the local backend or
 * a joined remote supports them — `backend.x?.()` capability probes keep
 * their meaning; a session whose backend lacks the method answers the
 * fallback (null/false/reject) per call.
 *
 * The broadcast-style subscriptions (`onSessionExit`, `onSubshellExit`,
 * `onAnyOutput`, `onControlCommand`) fan in across local + every
 * registered remote so a remote PTY exit reaches the same listeners.
 */
export class RoutingBackend implements SessionBackend {
  /**
   * ptyId → backend, set by the session layer (it alone knows which
   * session — and therefore which remote host — a PTY belongs to).
   */
  resolve?: (ptyId: string) => SessionBackend | undefined;
  private readonly routes = new Map<string, SessionBackend>();
  private readonly remotes = new Set<SessionBackend>();

  private readonly exitCbs = new Set<(ptyId: string) => void>();
  private readonly subshellExitCbs = new Set<(ptyId: string, code: number | null) => void>();
  private readonly anyOutputCbs = new Set<(sessionId: string, data: Uint8Array) => void>();
  private readonly controlCbs = new Set<Parameters<NonNullable<SessionBackend['onControlCommand']>>[0]>();

  constructor(private readonly local: SessionBackend) {
    this.attach(local);
    // Always defined — remote viewers release viewport claims even when
    // the local backend can't (mirrored ptys must unclaim on unmount or
    // they pin the host's geometry forever). Local ptys resolve to a
    // backend without the method — a harmless no-op.
    this.releasePty = (id, opts) => this.for(id).releasePty?.(id, opts);
    // Always defined — the boolean IS the capability signal: remotes can
    // poke even when local can't (the false return restores the caller's
    // raw-resize fallback, so presence alone changes nothing).
    this.nudgePty = (id) => this.for(id).nudgePty?.(id) ?? false;
    this.onPtySize = (id, cb) => this.for(id).onPtySize?.(id, cb) ?? (() => {});
    this.offer(local);
    if (local.getDefaultShell) this.getDefaultShell = () => local.getDefaultShell!();
    if (local.getShells) this.getShells = () => local.getShells!();
    if (local.getMemoryStats) this.getMemoryStats = () => local.getMemoryStats!();
    if (local.getDiskSpace) this.getDiskSpace = () => local.getDiskSpace!();
    if (local.setViewportPaused) this.setViewportPaused = (p) => local.setViewportPaused?.(p);
    if (local.spawnProcess) this.spawnProcess = (c, a, w) => local.spawnProcess!(c, a, w);
  }

  /** Define the per-session optional methods `backend` brings to the pool. */
  private offer(backend: SessionBackend): void {
    if (backend.writeWhenRaw)
      this.writeWhenRaw ??= (id, data, timeoutMs) =>
        this.for(id).writeWhenRaw?.(id, data, timeoutMs) ?? Promise.resolve(false);
    if (backend.pause) this.pause ??= (id) => this.for(id).pause?.(id);
    if (backend.resume) this.resume ??= (id) => this.for(id).resume?.(id);
    if (backend.getForegroundProcess)
      this.getForegroundProcess ??= (id) =>
        this.for(id).getForegroundProcess?.(id) ?? Promise.resolve(null);
    if (backend.getTty)
      this.getTty ??= (id) => this.for(id).getTty?.(id) ?? Promise.resolve(null);
    if (backend.getCwd)
      this.getCwd ??= (id) => this.for(id).getCwd?.(id) ?? Promise.resolve(null);
    if (backend.statPath)
      this.statPath ??= (id, cwd, path) =>
        this.for(id).statPath?.(id, cwd, path) ?? Promise.resolve(null);
    if (backend.readFile)
      this.readFile ??= (id, path) =>
        this.for(id).readFile?.(id, path) ??
        Promise.resolve({ ok: false, error: 'readFile unsupported' });
    if (backend.writeFile)
      this.writeFile ??= (id, path, contents) =>
        this.for(id).writeFile?.(id, path, contents) ??
        Promise.resolve({ ok: false, error: 'writeFile unsupported' });
    if (backend.exec)
      this.exec ??= (id, command, cwd) =>
        this.for(id).exec?.(id, command, cwd) ??
        Promise.reject(new Error('exec unsupported'));
    if (backend.execGit)
      this.execGit ??= (id, cwd, args) =>
        this.for(id).execGit?.(id, cwd, args) ??
        Promise.reject(new Error('execGit unsupported'));
    if (backend.resolveProcess)
      this.resolveProcess ??= (id, names) =>
        this.for(id).resolveProcess?.(id, names) ?? Promise.resolve({});
    if (backend.listDir)
      this.listDir ??= (id, path) =>
        this.for(id).listDir?.(id, path) ??
        Promise.reject(new Error('Directory listing is not available on this backend.'));
    if (backend.mkdir)
      this.mkdir ??= (id, path) =>
        this.for(id).mkdir?.(id, path) ?? Promise.reject(new Error('mkdir unsupported'));
    if (backend.readBytes)
      this.readBytes ??= (id, path) =>
        this.for(id).readBytes?.(id, path) ??
        Promise.reject(new Error('readBytes unsupported'));
    if (backend.fsExists)
      this.fsExists ??= (id, path) => this.for(id).fsExists?.(id, path) ?? Promise.resolve(false);
    if (backend.saveDroppedFile)
      this.saveDroppedFile ??= (id, name, bytes) =>
        this.for(id).saveDroppedFile?.(id, name, bytes) ??
        Promise.reject(new Error('saveDroppedFile unsupported'));
    if (backend.watchDir)
      this.watchDir ??= (id, path, cb) =>
        this.for(id).watchDir?.(id, path, cb) ?? (() => {});
    if (backend.createSubshell)
      this.createSubshell ??= (ptyId, opts) => {
        const parent = this.for(opts.parentId);
        // Bind eagerly — PTY traffic must route correctly even before the
        // session's editor-tab state reflects the new tab.
        this.routes.set(ptyId, parent);
        return parent.createSubshell?.(ptyId, opts) ?? Promise.resolve(false);
      };
    if (backend.setSubshellParent)
      this.setSubshellParent ??= (subshellId, parentId) =>
        this.for(subshellId).setSubshellParent?.(subshellId, parentId);
  }

  /** Fan-in subscriptions per joined backend — released by removeRemote. */
  private readonly detach = new Map<SessionBackend, Unsubscribe>();

  /** A remote backend joined the pool — its broadcast events fan in. */
  addRemote(backend: SessionBackend): void {
    if (this.remotes.has(backend)) return;
    this.remotes.add(backend);
    this.offer(backend);
    this.detach.set(backend, this.attach(backend));
  }

  removeRemote(backend: SessionBackend): void {
    this.remotes.delete(backend);
    this.detach.get(backend)?.();
    this.detach.delete(backend);
    for (const [id, b] of this.routes) if (b === backend) this.routes.delete(id);
  }

  private attach(b: SessionBackend): Unsubscribe {
    const unsubs: Unsubscribe[] = [];
    if (b.onSessionExit)
      unsubs.push(b.onSessionExit((ptyId) => this.exitCbs.forEach((cb) => cb(ptyId))));
    if (b.onSubshellExit)
      unsubs.push(b.onSubshellExit((ptyId, code) => this.subshellExitCbs.forEach((cb) => cb(ptyId, code))));
    if (b.onAnyOutput)
      unsubs.push(b.onAnyOutput((id, data) => this.anyOutputCbs.forEach((cb) => cb(id, data))));
    // Control commands carry a reply — first non-null answer wins and
    // travels back to the backend that emitted the command.
    if (b.onControlCommand)
      unsubs.push(
        b.onControlCommand(async (cmd) => {
          for (const cb of this.controlCbs) {
            const reply = await cb(cmd);
            if (reply) return reply;
          }
          return null;
        }),
      );
    return () => {
      for (const u of unsubs) u();
    };
  }

  private for(id: string | undefined): SessionBackend {
    if (!id) return this.local;
    // Resolver answers are NOT cached — a remote backend can register after
    // the session was created (pairing lands later, restore before connect).
    return this.routes.get(id) ?? this.resolve?.(id) ?? this.local;
  }

  get localFiles(): boolean | undefined {
    return this.local.localFiles;
  }

  createSession(sessionId: string, opts: PtySpawnOptions): Promise<boolean> {
    return this.for(sessionId).createSession(sessionId, opts);
  }
  write(sessionId: string, data: string): void {
    this.for(sessionId).write(sessionId, data);
  }
  resize(sessionId: string, cols: number, rows: number): void {
    this.for(sessionId).resize(sessionId, cols, rows);
  }
  close(sessionId: string): void {
    const b = this.for(sessionId);
    this.routes.delete(sessionId);
    b.close(sessionId);
  }
  onOutput(sessionId: string, cb: (data: Uint8Array) => void): Unsubscribe {
    return this.for(sessionId).onOutput(sessionId, cb);
  }

  releasePty?: SessionBackend['releasePty'];
  onPtySize?: SessionBackend['onPtySize'];
  nudgePty?: (sessionId: string) => boolean;
  writeWhenRaw?: (sessionId: string, data: string, timeoutMs?: number) => Promise<boolean>;
  pause?: (sessionId: string) => void;
  resume?: (sessionId: string) => void;
  getForegroundProcess?: (sessionId: string) => Promise<string | null>;
  getTty?: (sessionId: string) => Promise<string | null>;
  getCwd?: (sessionId: string) => Promise<string | null>;
  statPath?: (sessionId: string, cwd: string, path: string) => Promise<PathStat | null>;
  readFile?: (sessionId: string, path: string) => Promise<FsResult>;
  writeFile?: (sessionId: string, path: string, contents: string) => Promise<FsResult>;
  exec?: (sessionId: string, command: string, cwd?: string) => Promise<string>;
  execGit?: (sessionId: string, cwd: string, args: string[]) => Promise<string>;
  resolveProcess?: (sessionId: string, names: string[]) => Promise<Record<string, boolean>>;
  listDir?: (sessionId: string, path: string) => Promise<DirEntry[]>;
  mkdir?: (sessionId: string, path: string) => Promise<void>;
  readBytes?: (sessionId: string, path: string) => Promise<Uint8Array>;
  fsExists?: (sessionId: string, path: string) => Promise<boolean>;
  saveDroppedFile?: (sessionId: string, name: string, bytes: Uint8Array) => Promise<string>;
  watchDir?: (
    sessionId: string,
    path: string,
    cb: () => void,
  ) => Unsubscribe | Promise<Unsubscribe>;
  createSubshell?: (ptyId: string, opts: SubshellSpawnOptions) => Promise<boolean>;
  setSubshellParent?: (subshellId: string, parentId: string | null) => void;
  getDefaultShell?: () => Promise<string>;
  getShells?: () => Promise<string[]>;
  getMemoryStats?: () => Promise<MemoryStats>;
  getDiskSpace?: () => Promise<DiskSpaceReport>;
  setViewportPaused?: (paused: boolean) => void;
  spawnProcess?: SessionBackend['spawnProcess'];

  onSessionExit(cb: (ptyId: string) => void): Unsubscribe {
    this.exitCbs.add(cb);
    return () => this.exitCbs.delete(cb);
  }
  onSubshellExit(cb: (ptyId: string, exitCode: number | null) => void): Unsubscribe {
    this.subshellExitCbs.add(cb);
    return () => this.subshellExitCbs.delete(cb);
  }
  onAnyOutput(cb: (sessionId: string, data: Uint8Array) => void): Unsubscribe {
    this.anyOutputCbs.add(cb);
    return () => this.anyOutputCbs.delete(cb);
  }
  onControlCommand(cb: Parameters<NonNullable<SessionBackend['onControlCommand']>>[0]): Unsubscribe {
    this.controlCbs.add(cb);
    return () => this.controlCbs.delete(cb);
  }
}

/**
 * Dead-end backend for a session whose remote host can't be reached —
 * the pairing was forgotten or the resolver has no backend for it. The
 * terminal gets one explanatory line instead of silently spawning a
 * LOCAL shell under a session the user believes is remote.
 */
export function defunctBackend(detail: string): SessionBackend {
  const listeners = new Map<string, Set<(data: Uint8Array) => void>>();
  const encode = new TextEncoder();
  return {
    createSession(sessionId) {
      queueMicrotask(() =>
        listeners.get(sessionId)?.forEach((cb) => cb(encode.encode(`${detail}\r\n`))),
      );
      return Promise.resolve(false);
    },
    write() {},
    resize() {},
    close(sessionId) {
      listeners.delete(sessionId);
    },
    onOutput(sessionId, cb) {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, (set = new Set()));
      set.add(cb);
      return () => set.delete(cb);
    },
  };
}
