import { useMemo, useRef } from 'react';
import { RemoteAuthority, type PublishedPty } from '@axn-term/session-backend/remote';
import { SharedPtySizes, type SessionOpenRequest } from '@axn-term/session-backend';
import { tauriBackend } from '@axn-term/session-backend/tauri';
import { closeSubShellSink, openSubShellSink, ptyIdOf, serializeTerminal, terminalSize, type ShellSession } from '@axn-term/shell-ui';
import { desktopPlatform } from './platform';

const authorityUrl = import.meta.env.VITE_REMOTE_AUTHORITY_URL as string | undefined;
const authoritySession = import.meta.env.VITE_REMOTE_SESSION as string | undefined;
// A user JWT (dev convenience) — the gateway binds the mirrored session to
// its `sub`; viewers authenticating as the same account can attach. The
// real flow is a Keycloak login in settings ("link remote server") storing
// a refresh token — env var stays for development/CI.
const authorityToken = import.meta.env.VITE_REMOTE_TOKEN as string | undefined;

export type AuthorityStatus = { state: 'idle' | 'connecting' | 'connected' | 'failed'; error?: string };

/** Module-level publish-status store — surfaces connect failures the console hides.
 *  Closures, not `this`: React and the platform seam pass `get`/`subscribe`
 *  around as plain functions (useSyncExternalStore(store.subscribe, store.get)). */
export const authorityStatus = (() => {
  // useSyncExternalStore requires a STABLE snapshot — a fresh object per
  // get() makes React re-render forever, so set() rebuilds it.
  let snapshot: AuthorityStatus = { state: 'idle', error: undefined };
  const cbs = new Set<() => void>();
  return {
    get(): AuthorityStatus {
      return snapshot;
    },
    set(state: AuthorityStatus['state'], error?: string) {
      if (snapshot.state === state && snapshot.error === error) return;
      snapshot = { state, error };
      cbs.forEach((cb) => cb());
    },
    subscribe(cb: () => void): () => void {
      cbs.add(cb);
      return () => cbs.delete(cb);
    },
  };
})();
/** Real sizes of the terminals other devices watch; outlives each authority. */
export const sharedPtySizes = new SharedPtySizes();

const authorityWsOnly = import.meta.env.VITE_REMOTE_WS_ONLY === 'true';

/**
 * Opt-in remote authority: when VITE_REMOTE_AUTHORITY_URL is set the app
 * connects outbound to a client-authoritative Ramphastos hub (e.g. the
 * gateway's /remote endpoint) and publishes this window's terminals —
 * remote viewers/controllers attach to the mirrored session and drive the
 * desktop's real PTYs through tunneled pty:<id> streams.
 */
export function createRemoteAuthority(opts?: {
  url?: string;
  session?: string;
  token?: string;
  getToken?: () => Promise<string | undefined> | string | undefined;
  webSocketOnly?: boolean;
  /** Client shared-state writes (e.g. `app:icons`) land here — applied into config. */
  onSharedState?: (key: string, data: string | undefined) => void;
  /** A viewer asks this host to open a session in the shared model. */
  onOpenSession?: (opts: SessionOpenRequest) => string | undefined | Promise<string | undefined>;
}): RemoteAuthority | undefined {
  const url = (opts?.url ?? authorityUrl)?.trim();
  if (!url) return undefined;
  const authority = new RemoteAuthority({
    url,
    sessionId: opts?.session ?? authoritySession,
    getToken: opts?.getToken ?? (() => opts?.token ?? authorityToken),
    // Raw WS only — the gateway proxies WS directly (no negotiate POST),
    // and a fetch hop would fail in the webview for plain ws:// LAN hubs.
    webSocketOnly: opts?.webSocketOnly ?? authorityWsOnly,
    backend: tauriBackend,
    // Viewers replay scrollback on attach — pull it from the live xterm
    // buffer (the PTY itself has no retained history).
    getScrollback: (ptyId) => serializeTerminal(ptyId),
    getPtySize: (ptyId) => terminalSize(ptyId),
    onPtySize: (ptyId, size) => sharedPtySizes.set(ptyId, size),
    meta: { kind: 'desktop', window: desktopPlatform.window?.id ?? 'main' },
    onSharedState: opts?.onSharedState,
    onOpenSession: opts?.onOpenSession,
    onOpenSubShell: async (o) => {
      if (!openSubShellSink.current) throw new Error('the window is not ready');
      await openSubShellSink.current(o);
    },
    onCloseSubShell: (id) => closeSubShellSink.current?.(id),
  });
  authorityStatus.set('connecting');
  authority
    .start()
    .then(() => authorityStatus.set('connected'))
    .catch((e: unknown) => {
      console.error('remote authority connect failed', e);
      authorityStatus.set('failed', e instanceof Error ? e.message : String(e));
    });
  // Keep the status honest across reconnects — a dropped transport now
  // triggers a full reconnect with a fresh token; surface that as
  // 'connecting' instead of leaving a stale 'connected' up.
  authority.onStateChange?.((state) => {
    if (state === 'ready') authorityStatus.set('connected');
    else if (state === 'closed' || state === 'reconnecting') authorityStatus.set('connecting');
    else if (state.startsWith('reconnect-failed:')) {
      authorityStatus.set('failed', state.slice('reconnect-failed:'.length));
    }
  });

  // Publish the already-restored session list immediately — the first save
  // may lag (state saves only on change).
  void desktopPlatform.stateStore
    .load(desktopPlatform.window?.id ?? 'main')
    .then(
      (state) =>
        state && authority.reflectPtys(ptysFromWindowState(state), workspacesFromWindowState(state)),
    )
    .catch(() => {});
  return authority;
}

/**
 * The desktop's platform, publishing through `authority` while there is one:
 * every persisted WindowState is mirrored into the authority's replica
 * (structural changes save eagerly, so the replica tracks adds/closes/renames
 * in near-real-time).
 *
 * The stateStore stays the same object for good: another one means that
 * another computer was selected, which takes the sessions off the screen and
 * their shells with them. The authority comes and goes with every sign-in.
 */
export function useAuthorityPlatform(
  authority: RemoteAuthority | undefined,
  remoteChannels: typeof desktopPlatform.remoteChannels,
): typeof desktopPlatform {
  const current = useRef(authority);
  current.current = authority;
  const stateStore = useMemo<typeof desktopPlatform.stateStore>(() => {
    const inner = desktopPlatform.stateStore;
    return {
      ...inner,
      save: async (windowId, state, outputs) => {
        try {
          current.current?.reflectPtys(ptysFromWindowState(state), workspacesFromWindowState(state));
        } catch {
          // model reflection must never block a save
        }
        return inner.save(windowId, state, outputs);
      },
    };
  }, []);
  return useMemo(
    () => ({
      ...desktopPlatform,
      stateStore,
      remoteChannels,
      ...(authority && {
        remoteAuthorityStatus: authorityStatus,
        remoteConsole: authority.remoteConsole,
        publishSharedState: (key: string, data: string) => authority.setSharedState(key, data),
      }),
    }),
    [authority, remoteChannels, stateStore],
  );
}

/** WindowState → the published workspace list (id + display name). */
function workspacesFromWindowState(state: unknown): { id: string; name?: string }[] {
  return (state as { workspaces?: { id: string; name?: string }[] })?.workspaces ?? [];
}

/** WindowState → the published terminal list (main PTYs + sub-shell tabs). */
function ptysFromWindowState(state: unknown): PublishedPty[] {
  const sessions = (state as { sessions?: ShellSession[] })?.sessions ?? [];
  const out: PublishedPty[] = [];
  for (const s of sessions) {
    // Remote sessions' PTYs live on the paired host — mirroring them back
    // to that host's hub would publish the host's own terminal through
    // this desktop as a pointless relay.
    if (s.remote) continue;
    out.push({
      id: ptyIdOf(s),
      name: s.customName ?? s.name,
      cwd: s.cwd,
      workspaceId: s.workspaceId,
      sessionId: s.id,
      kind: 'session',
      appStatus: s.status,
      process: s.process,
    });
    for (const tab of s.editors ?? []) {
      if (tab.kind !== 'shell') continue;
      out.push({
        id: tab.id,
        name: tab.label ?? tab.command ?? 'shell',
        command: tab.resumeCommand ?? tab.command,
        cwd: tab.cwd ?? s.cwd,
        workspaceId: s.workspaceId,
        sessionId: s.id,
        kind: 'subshell',
      });
    }
  }
  return out;
}
