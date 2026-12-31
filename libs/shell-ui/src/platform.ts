import type { AnnouncedDesktop, ControlReply, KnownServer, RemoteConnStates, RemoteConsole, Unsubscribe } from '@axn-term/session-backend';
import type { RemoteStatus } from '@axn-term/session-backend/remote';
import type { AppSettings } from './themes';
import type { WindowBootIntent } from './app/sessionTearOff';

export const isMac =
  /mac/i.test(navigator.platform ?? '') ||
  /macintosh|mac os x/i.test(navigator.userAgent);

export const isWindows = /win/i.test(navigator.platform ?? '');

export const isAndroid = /android/i.test(navigator.userAgent);

/** The desktop app on Linux; browsers there are Chromium or Gecko. */
export const isWebKitGtk = /linux/i.test(navigator.userAgent) && /applewebkit/i.test(navigator.userAgent)
  && !/chrom|android/i.test(navigator.userAgent);

/** Label for the action that reveals a file/dir in the OS file manager. */
export const revealLabel = isMac
  ? 'Reveal in Finder'
  : isWindows
    ? 'Reveal in Explorer'
    : 'Reveal in file manager';

/** Label for the action that opens a folder in the OS file manager. */
export const openFolderLabel = isMac ? 'Reveal in Finder' : 'Open folder';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace';

/**
 * Persisted app/window state. `load` returns the raw saved value (a
 * WindowState or a migration-friendly subset); `undefined`/`null` means
 * "no state yet".
 *
 * The object stands for the context it belongs to: handing over another one
 * means that another computer (or Local) was selected. The sessions leave the
 * screen until it is loaded, and shells nobody keeps are closed. Keep the same
 * object through sign-ins and reconnects.
 */
export interface ShellStateStore {
  load(windowId: string): Promise<unknown>;
  /**
   * `outputs` is only passed to a `splitOutput` store: session id → retained
   * output, for the sessions whose output is to be written with this save.
   */
  save(windowId: string, state: unknown, outputs?: Record<string, string>): Promise<void>;
  /**
   * The store keeps each session's retained output (up to 200,000 characters)
   * apart from the window state, so a save need not rewrite it. `save` then
   * gets every session with an empty `output` and, only when output is to be
   * written, `outputs` for the sessions whose output changed; a session not
   * named there keeps what the store has. `load` still returns each session
   * with its `output`. Unset: output travels inline with every save.
   */
  splitOutput?: boolean;
  /** Drop the stored window state (used by "close & remove" flows). */
  delete?(windowId: string): Promise<void>;
  /**
   * Optional push channel for stores whose truth lives elsewhere —
   * mirrored remote state fires `cb` when the upstream model changes so
   * the UI re-loads without a restart. Absent on all local stores.
   */
  watch?(windowId: string, cb: () => void): Unsubscribe;
  /**
   * Attach-only mirror (remote mode): the UI must NEVER synthesize or spawn
   * sessions — an empty/failed load means "wait for the authority", not
   * "create a fresh session". Cloud/hosted stores leave this unset.
   */
  attachOnly?: boolean;
  /**
   * Mirrored-model stores (Android local-shell + routed remote): sessions
   * stamped `remote.hostId === mirrorHostId` belong to the mirror — the
   * store's load/watch replaces them wholesale. Sessions stamped anything
   * else (device-local, routed to another host) are device-owned and must
   * survive mirror reloads.
   */
  mirrorHostId?: string;
}

/** YAML persistence for plugin settings (plugins.yaml content). */
export interface PluginSettingsStore {
  /** Raw YAML, or null when no config file/storage exists yet. */
  read(): Promise<string | null>;
  write(content: string): Promise<void>;
  /**
   * Optional change subscription — fires with the raw file content whenever
   * plugins.yaml changes on disk (external edits), `null` when the file was
   * deleted. Used to live-reload plugin settings; absent on web.
   */
  watch?(cb: (yaml: string | null) => void): Unsubscribe;
}

/**
 * Generic text-file transfer — desktop uses native dialogs; web uses
 * download + file-input. `save` receives the document text and a suggested
 * filename; `load` resolves null when the user cancels.
 */
export interface FileTransfer {
  save(content: string, defaultName: string): Promise<void>;
  load(): Promise<string | null>;
}

/** Back-compat alias — workspace sets were the first FileTransfer user. */
export type WorkspaceSetStorage = FileTransfer;

/**
 * Persistent app-config store — desktop reads/writes
 * `~/.axn-term/config.yaml`; absent on web, where the settings provider
 * falls back to localStorage.
 */
export interface AppConfigStore {
  /** YAML text of the stored config, or null when no file exists. */
  load(): Promise<string | null>;
  save(yaml: string): Promise<void>;
  /**
   * Optional change subscription — fires with the raw file content whenever
   * the config changes on disk (external edits), `null` when the file was
   * deleted. Used to live-reload config.yaml; absent on web.
   */
  watch?(cb: (yaml: string | null) => void): Unsubscribe;
}

/** Options for a window opened by tearing a session out of another one. */
export interface NewWindowOptions {
  boot?: WindowBootIntent;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

/**
 * Window/OS integration — desktop supplies real Tauri window ops; web
 * implementations omit what a browser tab cannot do.
 */
export interface ShellWindow {
  /** Stable window id used as the persistence key. */
  id: string;
  /**
   * Fired when the window is asked to close; the handler may
   * preventDefault-style defer closing (desktop: confirm modal, state flush).
   * When unset, closing a session never blocks (web: closing the tab is free).
   */
  onCloseRequested?(cb: () => void | Promise<void>): Unsubscribe;
  /** Actually tear the window down after close was confirmed/handled. */
  destroy(): Promise<void>;
  /** Close without destroying state — web: no-op (tabs can't self-close). */
  close?(): void;
  /** Bring this window to the front (after a session moved into it). */
  focus?(): void;
  /**
   * Spawn another app window (desktop only; web: new browser tab by user).
   * Resolves the new window's id. `options` open it for a session tear-off:
   * `boot` is handed to the new window as its `bootIntent`, placement is a
   * logical screen position/size (ignored where the compositor places windows).
   */
  createWindow?(options?: NewWindowOptions): Promise<string>;
  /**
   * Why this window was opened, when another window opened it for a session
   * tear-off (desktop: parsed from the window URL's fragment). Absent for
   * windows the user opened or restored.
   */
  bootIntent?: WindowBootIntent | null;
  /** Delete this window's persisted state, then destroy. Used by "close & remove". */
  deleteState?(): Promise<void>;
  /** Fired when the OS shuts the process down — skip confirmation. */
  onOsShutdown?(cb: () => void): Unsubscribe;
  /** Fired when another window asked this one to close (desktop multi-window). */
  onCloseWindow?(cb: (windowId: string) => void): Unsubscribe;
  /** Fired to force an immediate close without confirmation. */
  onCloseNow?(cb: () => void): Unsubscribe;
}

/**
 * Everything the shared shell needs from the environment it runs in —
 * beyond what `SessionBackend` (PTY/fs/exec) and `ShellServices`
 * (clipboard/open/reveal) already carry.
 *
 * Web implementations live in `apps/web/src/app/platform.ts`, desktop in
 * `apps/desktop/src/app/platform.ts`.
 */
export interface ShellPlatform {
  /** User home directory — session host's `/home/<user>` on web. */
  homeDir(): Promise<string>;
  /** Absolute path of the running binary; absent disables `axn-install`. */
  exePath?(): Promise<string>;
  /** Forward a log line to the host logger; absent → console. */
  emitLog?(level: LogLevel, target: string, message: string): void;
  /** Open the app log folder in the OS file manager — desktop only. */
  openLogDir?(): void;
  stateStore: ShellStateStore;
  pluginSettingsStore: PluginSettingsStore;
  workspaceSetStorage: WorkspaceSetStorage;
  /**
   * Native directory picker — resolves the picked absolute path, null on
   * cancel. Desktop only (Tauri dialog); absent elsewhere, where callers
   * fall back to the embedded FilePickerModal over the backend's fs ops.
   */
  pickDirectory?(): Promise<string | null>;
  /** Installed font family names for settings suggestions; absent → no hints. */
  listFonts?(): Promise<string[]>;
  /** Import/export of the app config — settings modal "Import"/"Export". */
  configFileStorage: FileTransfer;
  /**
   * On-disk app settings store — desktop persists
   * `~/.axn-term/config.yaml`. Absent → settings stay in localStorage
   * (web). Migration from the legacy localStorage blob happens in the
   * settings provider.
   */
  configStore?: AppConfigStore;
  window?: ShellWindow;
  /**
   * Tint the native window titlebar to the given #rrggbb — desktop/macOS
   * only; called from applyTheme with the resolved --bg-secondary.
   */
  setTitlebarColor?(color: string): void;
  /**
   * Live remote-authority (publish) status — desktop only, present once
   * Remote control is configured. `state` is 'idle' while not publishing.
   */
  remoteAuthorityStatus?: {
    get(): { state: 'idle' | 'connecting' | 'connected' | 'failed'; error?: string };
    subscribe(cb: () => void): () => void;
  };
  /**
   * The remote console's shared viewport/viewer state — desktop: the
   * RemoteAuthority's claims+ptys (role 'authority'); web viewer: the
   * mirrored replica (role 'viewer'). Absent when no remote is in play.
   */
  remoteConsole?: RemoteConsole;
  /**
   * Live session-channel health per paired host — which remote (`/ws`)
   * sockets are open/connecting/lost. Distinct from the console channel:
   * the console can be 'connected' while a session socket died.
   */
  remoteChannels?: {
    /** Per-host snapshot (stable reference between changes), or undefined
     *  when no remote backend exists for the host yet. */
    get(hostId: string): RemoteConnStates | undefined;
    subscribe(cb: () => void): () => void;
  };
  /**
   * The session model is a mirrored authority's (RemoteBackend attached
   * to /remote). `remote`-marked spawns would fork a separate host PTY
   * per client, so openSession ignores the marking — every session
   * spawns on the authority through the shared model.
   */
  remoteMirroring?: boolean;
  /**
   * Set when the mirror rides a RoutingBackend beside a local backend
   * (Android): mirrored sessions are stamped `session.remote` with this
   * hostId so the resolver routes their PTY traffic to the mirror's
   * RemoteBackend — and the per-remote status overlay scopes to these
   * sessions only, leaving local sessions unaffected by a dead remote.
   */
  remoteMirrorHostId?: string;
  /**
   * The remote-context switcher: which paired host's mirrored UI is
   * showing — `null` = local. The rail writes through `select()`; the
   * app listens and swaps backend + state store (attach-on-select —
   * ramphastos attach is cheap). Absent where no remote contexts exist
   * (the desktop publishes, it doesn't mirror).
   */
  selectedRemote?: {
    get(): string | null;
    subscribe(cb: () => void): () => void;
    /** `null` selects the local context. */
    select(hostId: string | null): void;
  };
  /**
   * Mobile-only pairing: this device can pair to a host from inside the
   * Remote panel — Wi-Fi discovery, QR scan, pair-link/address redeem.
   * Present only on the native app; `pair` persists the pairing and the
   * platform reloads onto the (possibly new) server.
   */
  mobilePairing?: {
    /** Desktops announcing themselves on the local network. */
    discover?(): Promise<AnnouncedDesktop[]>;
    /** Camera QR scan — resolves the scanned payload or null. */
    scanCode?(): Promise<string | null>;
    /** Pair link (`axn-term://pair#…`) or server address — throws on failure. */
    pair(input: string): Promise<void>;
  };
  /**
   * Publish a shared app-level state entry to every connected device —
   * desktop authority: a `setPluginState`-equivalent local write + replica
   * patch; web viewer: a `/vm/setPluginState` invoke upstream. Absent when
   * no remote session is in play. Keys are `app:`-prefixed (`app:icons`).
   */
  publishSharedState?(key: string, data: string): void;
  /**
   * Sign the user out of the account session — web: keycloak logout
   * (redirects the page). The remote viewer panel exposes it; the desktop
   * signs out of publishing via `remoteAuth.signOut` instead.
   */
  signOut?(): void;
  /**
   * OIDC sign-in for remote publishing — desktop only. 'pending' carries
   * the device-flow user code + verification URI to show/open.
   */
  remoteAuth?: {
    get(): {
      state: 'signedOut' | 'pending' | 'signedIn' | 'error';
      user?: string;
      error?: string;
      userCode?: string;
      verificationUri?: string;
      /** The computer removed this device: there is no sign-in to offer,
       *  only pairing again helps. */
      needsPairing?: boolean;
    };
    subscribe(cb: () => void): () => void;
    signIn(): Promise<void>;
    signOut(): Promise<void>;
    /** Abandon a pending sign-in. Absent: `signOut` does it. */
    cancelSignIn?(): void;
    /** Fresh access token for the authority hello; undefined when signed out.
     *  With `hostId`, mints a token for that paired host instead (each
     *  pairing's refresh token lives under `host-refresh-<hostId>`). */
    getAccessToken?(hostId?: string): Promise<string | undefined>;
    /** The roster URL for a paired host, or the endpoint that last answered
     *  when `getAccessToken` failed over to an advertised alternate. */
    resolvedDeviceUrl?(hostId: string): string | undefined;
    /** Drop one paired host's session: keychain refresh token + cached JWT. */
    forgetDevice?(hostId: string): Promise<void>;
  };
  /**
   * Connect-by-address for remote publishing — desktop only. `connect`
   * resolves a typed server address through its discovery document and
   * returns the settings to apply (server, hub, issuer, client id);
   * `pairingLink` is what the "Connect a phone" QR code carries.
   */
  remoteServer?: {
    connect(input: string, current?: AppSettings): Promise<Partial<AppSettings>>;
    pairingLink(server: KnownServer): string | null;
    /** The server's view of this account: mirrored sessions + recent
     *  hello attempts with denial reasons (GET <hub>/status). */
    status?(hubUrl: string): Promise<RemoteStatus>;
  };
  /**
   * This device can spawn its own sessions (desktop always can; Android
   * via the LocalPty plugin). The remote view's "This device" section
   * uses it to show the real role instead of "connects out only".
   */
  localShell?: boolean;
  /**
   * Local host sidecar ("Share this device") — desktop only. The
   * standalone AxnTerm.Host process serving /ws + /remote + pairing on
   * this machine; absent everywhere else.
   */
  host?: {
    status(): Promise<HostStatus>;
    start(port?: number): Promise<HostStatus>;
    stop(): Promise<HostStatus>;
    /** Mint a one-time pairing key + link (admin call on the local host). */
    issuePairLink(): Promise<PairIssue>;
    /** Paired-device roster + revoke. */
    listDevices(): Promise<HostDevice[]>;
    /** Past authorizations (revoked/expired) within the retention window. */
    listDeviceHistory(): Promise<HostHistoryEntry[]>;
    revokeDevice(id: string): Promise<void>;
  };
  /**
   * The app owns its window's keyboard: the tab and window chords (⌘T, ⌘N,
   * Ctrl+Shift+T, Ctrl+Shift+W, …) reach the page. True on desktop; absent in
   * a browser tab, where they are the browser's — the shortcuts that need
   * them stay unbound there (`ShortcutEnv.windowKeys` in `app/shortcuts.ts`).
   */
  windowShortcuts?: boolean;
  /**
   * Close the window when the last session is closed. True on desktop;
   * false/absent on web (a browser tab should never self-close).
   */
  autoCloseWhenEmpty?: boolean;
  /**
   * Remote-control command lines — a whole input line submitted out-of-band
   * (desktop: `POST /sessions/<id>/command` on the remote-control server).
   * The app feeds it through the same hidden/plugin command dispatch a typed
   * line sees. Absent on web (no remote control).
   */
  onRemoteCommand?(cb: (cmd: { sessionId: string; line: string }) => void): Unsubscribe;
  /**
   * `axn-term session …` requests from a program inside one of our
   * terminals (desktop: the control socket, already authenticated as
   * `ptyId`). Every window hears each request; the one owning the PTY
   * resolves an answer, the others resolve null. Absent on web.
   */
  onControlCommand?(
    cb: (cmd: { ptyId: string; line: string }) => Promise<ControlReply | null>,
  ): Unsubscribe;
  /**
   * App-level command lines (`axn-term command`, desktop control socket, no
   * terminal behind them). Only this window's requests are delivered; the
   * answer goes back to the caller. Absent on web.
   */
  onAppCommand?(cb: (cmd: { line: string }) => Promise<ControlReply>): Unsubscribe;
  /**
   * Let a page's origin through the window's navigation guard before it is
   * shown in an iframe (desktop: the guard also judges frame loads). Absent
   * where no guard exists.
   */
  allowFrameOrigin?(url: string): Promise<void>;
  /**
   * Load external `.mjs` plugins from disk — desktop-only. Resolves the
   * number of plugins registered. Absent = no external plugin support.
   */
  loadExternalPlugins?(): Promise<number>;
  /**
   * Message channel between this app's windows (desktop: Tauri app-wide
   * events, delivered to every window including the sender — filter by the
   * payload's own window id). Powers the cross-window workspace directory and
   * moving a session into another window. Absent on web (one tab = one app).
   */
  peers?: PeerChannel;
}

/** Snapshot of the local host sidecar ("Share this device"). */
export type HostStatus = {
  state: 'stopped' | 'running' | 'error';
  pid?: number;
  port?: number;
  url?: string;
  error?: string;
  logTail: string[];
};

/** A fresh pairing key + shareable link from `POST /pair-issue`. */
export type PairIssue = {
  key: string;
  link: string;
  expiresAt: string;
  fingerprint: string;
};

/** One paired device from `GET /devices`. */
export type HostDevice = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  /** Sliding refresh-token expiry — past it the entry moves to history. */
  expiresAt?: string;
};

/** A removed/expired authorization from `GET /devices/history`. */
export type HostHistoryEntry = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  removedAt: string;
  reason: string;
};

export interface PeerChannel {
  publish(topic: string, payload: unknown): void;
  subscribe(topic: string, cb: (payload: unknown) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// Process-wide platform handle — non-React helpers (axnLog, gitClient) can't
// reach a context, so ShellApp registers its platform once at mount.
// ---------------------------------------------------------------------------

let currentPlatform: ShellPlatform | null = null;

/** Called once by ShellApp at mount. */
export function registerShellPlatform(platform: ShellPlatform): void {
  currentPlatform = platform;
}

/** The active platform, or null before ShellApp mounts. */
export function shellPlatform(): ShellPlatform | null {
  return currentPlatform;
}
