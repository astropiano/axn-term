/**
 * Backend-neutral port between the shared shell UI and the environment that
 * actually owns the PTY. The desktop app implements this over Tauri
 * invoke()/listen(); the web app implements it over the gateway/session-host
 * WebSocket protocol.
 *
 * Optional members are capabilities that only exist in some environments —
 * UI features depending on them must degrade when absent.
 */

export type Unsubscribe = () => void;

export interface PtySpawnOptions {
  /** Shell binary override; undefined means the environment default. */
  shell?: string;
  cwd?: string;
  /** Workspace's sandbox container — overrides the host's configured
   * `sandbox.container` / `AXN_SANDBOX_CONTAINER` for this PTY. */
  sandboxContainer?: string;
  cols: number;
  rows: number;
}

export interface PathStat {
  /** Resolved absolute path. */
  path: string;
  isFile: boolean;
  isDir: boolean;
  /** Last modification time in Unix milliseconds, when the backend exposes it. */
  modifiedAt?: number;
  /** Size in bytes, when the backend exposes it. */
  size?: number;
}

/** A directory listing entry, as returned by `listDir`. */
export interface DirEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
}

/** Per-session RSS, for plugins declaring `needsMemoryStats`. */
export interface SessionMemory {
  sessionId: string;
  rssKb: number;
}

/** System memory statistics (KiB), for plugins declaring `needsMemoryStats`. */
export interface MemoryStats {
  totalKb: number;
  availableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
  appRssKb: number;
  sessions: SessionMemory[];
}

/** One spot worth reclaiming — a directory, a Docker category, a VM image. */
export interface DiskSpaceCandidate {
  /** Stable id: 'trash', 'docker-images', 'colima:default', … */
  id: string;
  /** Where it lives, or which tool reports it. */
  detail?: string;
  bytes: number;
  /** Short hint how to free it ('Empty Trash', 'docker system prune'). */
  reclaim?: string;
}

/** Reclaimable-space report plus the home volume's fill for context. */
export interface DiskSpaceReport {
  /** Total size of the volume holding the home dir, bytes (0 if unknown). */
  totalBytes: number;
  /** Free space on that volume, bytes. */
  availBytes: number;
  candidates: DiskSpaceCandidate[];
}

/** One process of a session's tree. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Executable name (basename of argv0). */
  name: string;
  /** Full command line. */
  command: string;
  /** Its own resident set — not its children's. */
  rssKb: number;
}

/** A session's shell and every process below it. */
export interface SessionProcesses {
  sessionId: string;
  processes: ProcessInfo[];
}

export interface SubshellSpawnOptions {
  /** Owning session's current main PTY id. */
  parentId: string;
  /** One-shot `sh -c` command; undefined spawns an interactive shell. */
  command?: string;
  /** Interactive sub-shell's program (e.g. the configured `defaultShell`);
   *  absent resolves to the backend's default shell. Ignored for one-shot
   *  `command` spawns, which keep their fixed `sh -c`/`cmd /C` interpreter. */
  shell?: string;
  cwd?: string;
  /** Sandbox container override — sub-shells inherit their parent's when
   * the backend can resolve it (desktop); stateless transports (gateway,
   * Ramphastos) need it passed explicitly. */
  sandboxContainer?: string;
  cols: number;
  rows: number;
}

/**
 * A line-based pipe to a non-PTY child process (e.g. an ACP agent's stdio
 * carrying newline-delimited JSON-RPC): `write` appends one line to stdin,
 * `onLine` delivers stdout lines, `close` kills the child.
 */
export interface ProcessPipe {
  write(line: string): void;
  onLine(cb: (line: string) => void): void;
  onExit?(cb: (code: number | null) => void): void;
  close(): void;
}

export interface FsResult {
  ok: boolean;
  contents?: string;
  error?: string;
  /** Absolute path the backend resolved the request against. */
  resolved?: string;
}

/** The answer to an `axn-term session …` line: ok + message, or an error. */
export interface ControlReply {
  ok: boolean;
  message?: string;
  error?: string;
}

/**
 * Runs an `axn-term session …` line for the PTY it came from; resolves null
 * when this window does not show that PTY.
 */
export type ControlCommandHandler = (cmd: { ptyId: string; line: string }) => Promise<ControlReply | null>;

/** The first handler that owns the PTY answers; nobody → an error. */
export async function answerControl(
  handlers: Iterable<ControlCommandHandler>,
  cmd: { ptyId: string; line: string },
): Promise<ControlReply> {
  for (const handler of handlers) {
    const reply = await handler(cmd).catch((e: unknown) => ({ ok: false, error: String(e) }));
    if (reply) return reply;
  }
  return { ok: false, error: 'this window does not show that terminal' };
}

/** Columns and rows of a terminal. */
export interface PtySize {
  cols: number;
  rows: number;
}

export interface SessionBackend {
  /**
   * Spawn or attach to the PTY bound to `sessionId`. Resolves `true` when a
   * new process was spawned, `false` when an existing PTY was reattached
   * (e.g. a promoted sub-shell, or a reconnected remote session).
   */
  createSession(sessionId: string, opts: PtySpawnOptions): Promise<boolean>;
  /** Raw input bytes for the PTY. Fire-and-forget. */
  write(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  /**
   * Viewer stopped looking at this PTY — remote backends close the pull
   * stream so the authority can relax shared geometry back to the owner's
   * size. Absent on local backends (nothing shared to relax).
   * `keepOutput` gives up the size only: output and the exit still arrive.
   */
  releasePty?(sessionId: string, opts?: { keepOutput?: boolean }): void;
  /**
   * The size a PTY shared with other devices really has: the smallest of all
   * that show it, so it can be smaller than what this view asked for with
   * `resize`. Called at once when known, then on every change; undefined =
   * not shared (any more). Output is laid out for this size, a view that
   * draws it wider damages wrapped lines.
   */
  onPtySize?(sessionId: string, cb: (size: PtySize | undefined) => void): Unsubscribe;
  /**
   * Make the foreground program repaint: shrink the PTY by one row and
   * restore (resize-to-same-size sends no SIGWINCH). Returns true when the
   * backend handled the poke itself — shared-geometry backends must poke
   * the REAL pty at the claim-clamped effective size, since a plain resize
   * can never move a claimed PTY and no repaint would ever fire. Absent →
   * the caller falls back to a raw shrink/restore via `resize`.
   */
  nudgePty?(sessionId: string): boolean;
  /**
   * Write once the slave tty is in raw mode (ECHO/ICANON cleared) — for
   * emulator query replies (OSC 10/11/12 color reports) that a cooked+echo
   * tty would echo back as visible text and canonical-buffer into the
   * asker's input at the next mode flip. Resolves after the write landed
   * (true) or the reply was dropped still-cooked at `timeoutMs` (default
   * 4 s), so callers can hold later input behind it. Desktop only; absent
   * → caller falls back to a delay.
   */
  writeWhenRaw?(sessionId: string, data: string, timeoutMs?: number): Promise<boolean>;
  close(sessionId: string): void;
  /** Raw PTY output. Must be subscribed before createSession to avoid losing early output. */
  onOutput(sessionId: string, cb: (data: Uint8Array) => void): Unsubscribe;
  /**
   * Pause/resume this device's viewport claim on shared remote PTY geometry.
   * Absent on backends without shared-session geometry (local PTY, WsBackend).
   */
  setViewportPaused?(paused: boolean): void;

  /** Name of the foreground process in the session PTY (null = shell). */
  getForegroundProcess?(sessionId: string): Promise<string | null>;
  /**
   * `axn-term session …` lines from programs inside a remote terminal,
   * forwarded by the session host (web: a `control-command` frame on the
   * PTY's /ws connection, or the Ramphastos `control` stream). `ptyId` is
   * this backend's id for the PTY. Desktop uses `platform.onControlCommand`.
   */
  onControlCommand?(cb: ControlCommandHandler): Unsubscribe;
  /**
   * Controlling terminal of the session PTY (e.g. `/dev/ttys003`,
   * `/dev/pts/0`) — lets a plugin correlate out-of-band events emitted by a
   * process running in that PTY (e.g. agent hooks writing files). Absent on
   * backends that cannot answer it.
   */
  getTty?(sessionId: string): Promise<string | null>;
  /** Live cwd of the session PTY. */
  getCwd?(sessionId: string): Promise<string | null>;
  getDefaultShell?(): Promise<string>;
  /** Shell programs discovered on the host (absolute paths), for "start
   *  session with…" pickers — merged with the user's configured `shells`. */
  getShells?(): Promise<string[]>;
  /**
   * Resolve a path-like token against a cwd. `cwd` is advisory — remote
   * backends may ignore it and always resolve against the live PTY cwd.
   *
   * Resolves `null` only when the path definitely does not exist (or is
   * neither a file nor a directory). A failure to find out — a timeout, a
   * dropped connection, a host-side error — rejects, so a caller never
   * mistakes "could not ask" for "not there".
   */
  statPath?(sessionId: string, cwd: string, path: string): Promise<PathStat | null>;
  readFile?(sessionId: string, path: string): Promise<FsResult>;
  writeFile?(sessionId: string, path: string, contents: string): Promise<FsResult>;

  /**
   * Run a shell command (POSIX `sh -c`; on Windows the desktop resolves a
   * POSIX shell — a `sh`-family `defaultShell`, `sh`/`bash` on PATH or a
   * Git-Bash/MSYS2/Cygwin install — and only falls back to `cmd /C` when
   * none exists) in the session's environment and resolve
   * with trimmed stdout. Absent when the environment cannot exec (UI that
   * depends on it should hide).
   */
  exec?(sessionId: string, command: string, cwd?: string): Promise<string>;
  /** Run `git` with an explicit argv (no shell quoting) in `cwd`. */
  execGit?(sessionId: string, cwd: string, args: string[]): Promise<string>;
  /**
   * Whether each name resolves as an executable on the PATH where sessions
   * run — used to suggest enabling plugins whose tool exists in the
   * session environment. Absent when the backend cannot probe (no
   * exec/process support); callers skip detection entirely then.
   */
  resolveProcess?(sessionId: string, names: string[]): Promise<Record<string, boolean>>;
  /** List a directory in the session's filesystem. */
  listDir?(sessionId: string, path: string): Promise<DirEntry[]>;
  mkdir?(sessionId: string, path: string): Promise<void>;
  /** Binary read for previews (images etc.); absent disables binary previews. */
  readBytes?(sessionId: string, path: string): Promise<Uint8Array>;
  /**
   * True when sessions run on this machine, so a dropped file's own path
   * (from a `file://` URI) is valid inside them.
   */
  readonly localFiles?: boolean;
  /**
   * Store the contents of a file dropped onto the session's terminal where
   * the session can read it (a fresh private temp dir) and resolve with its
   * path — for drops that carry no path. Absent → such drops are ignored.
   */
  saveDroppedFile?(sessionId: string, name: string, bytes: Uint8Array): Promise<string>;
  /**
   * Watch a directory for changes; absent means directory views refresh only
   * on explicit actions.
   */
  watchDir?(sessionId: string, path: string, cb: () => void): Unsubscribe | Promise<Unsubscribe>;

  /**
   * Spawn a non-PTY child process with piped stdin/stdout, line-based —
   * e.g. an ACP agent's newline-delimited JSON-RPC stdio. Absent on
   * backends without a host process spawner (web): surfaces needing it
   * (agent chat) check for it and stay hidden.
   */
  spawnProcess?(command: string, args: string[], cwd?: string): Promise<ProcessPipe>;

  /**
   * Spawn a sibling PTY for a sub-shell tab. `command` runs as `sh -c`;
   * absent command spawns an interactive shell.
   */
  createSubshell?(ptyId: string, opts: SubshellSpawnOptions): Promise<boolean>;
  /**
   * Re-parent (or detach, `parentId = null`) a sub-shell PTY — used by
   * sub-shell promotion and turn-into-workspace. Absent on backends without
   * PTY parent tracking; callers must tolerate no-ops.
   */
  setSubshellParent?(subshellId: string, parentId: string | null): void;
  /**
   * Output flow control: stop reading the PTY while the terminal is behind,
   * resume once it caught up. Absent → output is never throttled.
   */
  pause?(sessionId: string): void;
  resume?(sessionId: string): void;
  /** A session's main PTY exited (payload: the PTY id). */
  onSessionExit?(cb: (ptyId: string) => void): Unsubscribe;
  /** A sub-shell PTY exited (payload: tab/PTY id + exit code when known). */
  onSubshellExit?(cb: (ptyId: string, exitCode: number | null) => void): Unsubscribe;
  /**
   * Any session PTY produced output — used by views that refresh on terminal
   * activity (e.g. the git workbench). `sessionId` is the PTY id.
   */
  onAnyOutput?(cb: (sessionId: string, data: Uint8Array) => void): Unsubscribe;

  /** System memory stats; absent disables memory-bound UI (e.g. ram plugin). */
  getMemoryStats?(): Promise<MemoryStats>;

  /** Reclaimable disk-space candidates; absent hides the diskspace plugin. */
  getDiskSpace?(): Promise<DiskSpaceReport>;

  /** Each session's process tree with per-process memory; absent = the RAM view shows totals only. */
  getSessionProcesses?(): Promise<SessionProcesses[]>;

  /** True when the path exists in the session's filesystem. */
  fsExists?(sessionId: string, path: string): Promise<boolean>;
}

/**
 * OS-level services the shared UI needs. Browser builds wire these to
 * navigator.clipboard/window.open; desktop builds to Tauri plugins.
 * Optional members hide their corresponding UI affordance when absent.
 */
/** Decoded image pixels for `ShellServices.copyImage` (RGBA8888, row-major). */
export interface ClipboardImage {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface ShellServices {
  /** Copy text to the clipboard. Rejects when the text could not be copied. */
  copyText(text: string): Promise<void> | void;
  /**
   * Copy decoded image pixels to the clipboard (Copy on image previews).
   * Absent where the platform cannot write images.
   */
  copyImage?(image: ClipboardImage): Promise<void> | void;
  /** Read clipboard text; browsers without permission may omit it. */
  pasteText?(): Promise<string | undefined>;
  /** Open an external URL in the system browser / a new tab. */
  openExternal(url: string): void;
  /** Open a directory in the OS file manager or an app browser view. */
  openDirectory?(path: string): void;
  /** Reveal a path in the OS file manager. */
  revealPath?(path: string): void;
  /** Label for revealPath (e.g. "Reveal in Finder"); unused when revealPath is absent. */
  revealLabel?: string;
  /**
   * Small persisted key-value store for UI-side caches (e.g. agent review
   * explanations). Desktop stores it under `~/.axn-term/kv.json`, web builds
   * use localStorage. `set(key, null)` deletes the key.
   */
  storage?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string | null): Promise<void>;
  };
  /** Whether a read-only preview tab is available for this path (Preview button). */
  hasFilePreview?(path: string): boolean;
  /**
   * Post an OS-level notification (desktop: system notification, web: Web
   * Notification). Permission is requested lazily by the implementation.
   * Absent where notifications are unavailable.
   */
  notify?(title: string, body?: string): void;
  /**
   * Files dropped onto this window, with their own paths, where the webview
   * takes file drops natively (desktop on Linux: WebKitGTK hides a dropped
   * file's path from the page's drop event). Absent elsewhere — the page's
   * drop events carry those drops.
   */
  onFileDrop?(cb: (paths: string[]) => void): Unsubscribe;
}

/** File access used by hover-card content previews and the editor. */
export interface FileReader {
  readText(path: string): Promise<string>;
  /** Binary reads for image thumbnails; absent disables image previews. */
  readBytes?(path: string): Promise<Uint8Array>;
  /** Writes text; absent means read-only (editor saves disabled). */
  writeText?(path: string, contents: string): Promise<void>;
}

/**
 * Read-only view of the remote hub's shared viewport state — the
 * `/viewportClaims` collection plus the published PTY list. An authority
 * (desktop host) reports `role: 'authority'`; a remote viewer reports
 * `role: 'viewer'` with the host's device/hostname filled in. Used by the
 * remote console rail view — absent on backends/platforms with no remote.
 */
export interface RemoteConsoleSnapshot {
  role: 'authority' | 'viewer';
  /** Authority: 'idle'|'connecting'|'connected'|'failed'. Viewer: session state. */
  state: string;
  error?: string;
  hostName?: string;
  hostDevice?: string;
  /** This device's claim key — lets the UI mark "this is me". */
  selfViewerId?: string;
  /** Published terminals (id + display fields) claims are keyed on. */
  ptys: { id: string; name?: string; sessionId?: string; cols?: number; rows?: number }[];
  /** ptyId -> viewerId -> reported geometry. Smallest claim wins the PTY. */
  claims: Record<string, Record<string, { cols: number; rows: number }>>;
  /** Connected client roster (the /viewers plane): viewerId -> identity. */
  viewers?: Record<string, { name?: string; platform?: string }>;
  /** This device is not contributing a claim right now (viewer only). */
  paused?: boolean;
  /** Classified by an HTTP probe after a failed reconnect (viewer only):
   *  'unreachable' = hub down, 'ws-broken' = server up, WS path broken,
   *  'auth' = the host refused this device's credential,
   *  'authority-offline' = transport up but the desktop went away. */
  errorKind?: 'unreachable' | 'ws-broken' | 'auth' | 'authority-offline';
  /** A backoff reconnect is scheduled (viewer only). */
  retrying?: boolean;
  /** Mirrored sessions this account owns (viewer discovery, >1 = pick).
   *  `online: false` = the authority went away — attach would fail. */
  sessions?: { id: string; online: boolean }[];
  /** The session id this client is attached/pinned to. */
  sessionId?: string;
  /** The hub URL this viewer/authority is bound to (viewer only). */
  authorityUrl?: string;
  /** Attention digest published by the authority (`app:attention` on the
   *  shared plane): the remote's raised flags, for a per-remote rail dot. */
  attention?: { count: number; hasCritical: boolean };
}

/** Per-session socket states of a remote (`/ws`) backend — the session
 *  channel, distinct from the control/console channel. */
export interface RemoteConnStates {
  /** clientIds with an open socket. */
  open: string[];
  /** clientIds with a socket still handshaking. */
  connecting: string[];
  /** clientIds whose socket dropped without a PTY exit (until reopened). */
  lost: string[];
}

/** Optional backend surface: live session-channel health (WsBackend). */
export interface RemoteConnTracker {
  connStates(): RemoteConnStates;
  onConnChange(cb: () => void): Unsubscribe;
}

export interface RemoteConsole {
  /** Stable snapshot — rebuild on change only (useSyncExternalStore). */
  get(): RemoteConsoleSnapshot;
  subscribe(cb: () => void): () => void;
  /** Pause/resume this device's claims (viewer only; absent on authority). */
  setViewportPaused?(paused: boolean): void;
  /** Skip the backoff wait and reconnect now (viewer only). */
  retryNow?(): void;
  /** Attach to a different mirrored session by id (viewer only). */
  chooseSession?(id: string): void;
  /**
   * Ask the authority to open a session in the shared model — the mirrored
   * way to "open a remote session": the session spawns on the host and
   * arrives here through the next replica patch. Resolves the new session
   * id, rejects when the authority can't or won't open one.
   */
  openSession?(opts: SessionOpenRequest): Promise<string>;
  /**
   * Who starts a new sub-shell: true = the authority, asked with
   * `openSubShell`; false = nobody, it is too old for that; undefined = the
   * host has no model of its own and `createSubshell` spawns as usual.
   */
  opensSubShells?(): boolean | undefined;
  /**
   * Ask the authority to open a sub-shell tab in the shared model. Resolves
   * once it runs and is published here, rejects with the reason otherwise.
   */
  openSubShell?(opts: SubShellOpenRequest): Promise<void>;
  /** Close a sub-shell tab in the authority's model, so on every device. */
  closeSubShell?(id: string): void;
}

/** What a viewer may ask for when the authority opens a session. */
export interface SessionOpenRequest {
  name?: string;
  cwd?: string;
  workspaceId?: string;
  /** Older desktops ignore the three below and open their default. */
  shell?: string;
  mainView?: 'shell' | 'agent';
  acpCommand?: string[];
}

/** A sub-shell tab a viewer wants the authority to open, in the viewer's size. */
export interface SubShellOpenRequest extends PtySize {
  /** Chosen by the viewer: `sh-<uuid>`. That of a sub-shell that has exited
   *  runs it again. */
  id: string;
  sessionId: string;
  command?: string;
  cwd?: string;
  label?: string;
  agent?: string;
}

/**
 * Read a host's `fs-stat` reply (`{ ok, resolved, isFile, isDir, error }`)
 * per the `statPath` contract: the stat, `null` for the host's "does not
 * exist" answers, and a throw for every other failure.
 */
export function pathStatFromReply(reply: Record<string, unknown>): PathStat | null {
  if (reply.ok === true) {
    return {
      path: reply.resolved as string,
      isFile: reply.isFile === true,
      isDir: reply.isDir === true,
      ...(typeof reply.modifiedAt === 'number' ? { modifiedAt: reply.modifiedAt } : {}),
      ...(typeof reply.size === 'number' ? { size: reply.size } : {}),
    };
  }
  const error = typeof reply.error === 'string' ? reply.error : '';
  // session-host answers "no such file or directory", a publishing desktop
  // (RemoteAuthority) "not found".
  if (error === 'no such file or directory' || error === 'not found') return null;
  throw new Error(error || 'fs-stat failed');
}
