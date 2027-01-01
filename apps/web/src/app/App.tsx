import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ShellApp, pairedDevices, type AppSettings, type ShellPlatform } from '@axn-term/shell-ui';
import type { FileReader, SessionBackend } from '@axn-term/session-backend';
import { browserServices, RoutingBackend, WsBackend, wsTarget } from '@axn-term/session-backend';
import { RemoteBackend, createMirrorStateStore } from '@axn-term/session-backend/remote';
import { KeycloakProvider, useKeycloak } from './KeycloakContext';
import { ConnectionGate } from './ConnectionGate';
import { LoginScreen } from './LoginScreen';
import { browserPlatform, browserStateStore } from './platform';
import { serverConfig } from './serverConfig';
import { hasLocalShell, localBackend } from '../mobile/localPty';
import { ensurePinRegistered, isNative, pinnedFetch, PinnedSocket } from '../mobile/native';

type AuthSnapshot = ReturnType<NonNullable<ShellPlatform['remoteAuth']>['get']>;

/** The paired-host roster as persisted in the settings blob. */
type RosterSettings = Pick<AppSettings, 'remoteDevice' | 'remoteDevices'>;

// Server addresses come from the server's discovery document (or the
// VITE_* build env as fallback) — see serverConfig.ts.
const config = serverConfig();
const wsUrlBase = config.shellWsUrl;
// "cloud" mode — drive terminals through the hosted session-host hub
// instead of per-PTY /ws sockets — e.g. wss://<gateway>/cloud (WS-only
// proxy) or http://<host>:7682/ramphastos (direct session host).
const cloudUrl = config.cloudUrl;
// Client-authoritative mirror: attach to a desktop's mirrored session on the
// /remote hub. ?hub= in the URL wins so a mobile browser can pick a hub
// without a rebuild.
const remoteHubUrl = new URLSearchParams(window.location.search).get('hub') || config.remoteHubUrl;
const remoteParam = new URLSearchParams(window.location.search).get('remote');
const remoteSessionId =
  remoteParam || (import.meta.env.VITE_REMOTE_SESSION as string | undefined);
// `?remote` with no value still selects mirror mode — the name was never
// load-bearing, only the account's session list is. Discovery attaches the
// single owned session; several → the remote panel's picker chooses.
// Remote-only deployments (VITE_REMOTE_ONLY): the cloud/hosted session
// path does not exist for this build — the account's mirrored desktops
// are the only sessions. Backend retries keep rediscovering, so a
// desktop appearing later attaches on its own.
const remoteOnly = config.remoteOnly;
const mirrorModeParam = remoteParam !== null || remoteSessionId !== undefined;

function AppContent() {
  const { authenticated, login, logout, updateToken, username, pending, cancelLogin, authError, loginLabel } =
    useKeycloak();

  // Mode is account state, not a URL: when the signed-in account owns a
  // mirrored desktop session (gateway /remote/sessions), this device is a
  // remote viewer — otherwise it rides the cloud hub. `?remote` remains
  // the explicit deep-link for tests and pinning.
  // Pinned transport for the embedded hub: the sidecar's self-signed cert
  // can't verify in the WebView — fetch and the hub socket ride the native
  // PinnedTransport once the roster's SPKI pin is registered.
  const embeddedPinned = useMemo(() => {
    if (!config.embedded || !isNative || !remoteHubUrl) return undefined;
    try {
      const host = new URL(remoteHubUrl).host;
      const dev = pairedDevices(
        JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as RosterSettings,
      ).find((d) => {
        try {
          return !!d.url && new URL(d.url).host === host;
        } catch {
          return false;
        }
      });
      return dev?.spki && dev.url ? { url: dev.url, spki: dev.spki } : undefined;
    } catch {
      return undefined;
    }
  }, []);

  // --- Remote context: attach-on-select ---
  // The rail picks which remote's mirrored UI is showing (docs/remote.md);
  // null = local. Persisted per device so the app restores the last
  // context. Selecting a host builds its RemoteBackend on the spot —
  // ramphastos attach is cheap, no "keep hot" needed.
  const [selectedRemote, setSelectedRemoteState] = useState<string | null>(() => {
    try {
      return localStorage.getItem('axn-term:selected-remote');
    } catch {
      return null;
    }
  });
  const remoteCtxCbsRef = useRef(new Set<() => void>());
  const remoteContext = useMemo(
    () => ({
      get: () => selectedRemote,
      subscribe: (cb: () => void) => {
        remoteCtxCbsRef.current.add(cb);
        return () => remoteCtxCbsRef.current.delete(cb);
      },
      select: (hostId: string | null) => {
        try {
          if (hostId) localStorage.setItem('axn-term:selected-remote', hostId);
          else localStorage.removeItem('axn-term:selected-remote');
        } catch {
          /* quota — selection still applies for the session */
        }
        setSelectedRemoteState(hostId);
        for (const cb of remoteCtxCbsRef.current) cb();
      },
    }),
    [selectedRemote],
  );
  // The selected host's roster entry — url → its /remote hub, spki → the
  // pinned transport. A forgotten id resolves to nothing: the context
  // reads as local rather than stranding on a ghost host.
  const selectedHost = useMemo(() => {
    if (!selectedRemote) return undefined;
    try {
      return pairedDevices(
        JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as RosterSettings,
      ).find((d) => !d.self && d.hostId === selectedRemote);
    } catch {
      return undefined;
    }
  }, [selectedRemote]);
  const selectedHubUrl = selectedHost?.url
    ? `${selectedHost.url.replace(/\/+$/, '').replace(/^http/, 'ws')}/remote`
    : undefined;
  // Memoized: a new object would open a new connection on every render.
  const selectedPinned = useMemo(
    () =>
      selectedHost?.url && selectedHost.spki
        ? { url: selectedHost.url, spki: selectedHost.spki }
        : undefined,
    [selectedHost],
  );
  const mirrorMode = remoteOnly || mirrorModeParam || selectedRemote != null;

  // The mirror's hub: the selected host's /remote, or the URL-pinned hub
  // in hosted modes. A mirror attach never falls back to the cloud hub —
  // that endpoint creates container PTYs, exactly wrong for a viewer.
  const mirrorHubUrl =
    selectedHubUrl ?? ((remoteOnly || mirrorModeParam) ? remoteHubUrl : undefined);
  // Android has a real local shell — sessions default to on-device PTYs;
  // a paired host is a *remote* (--remote / the host card) on its /ws.
  const local = useMemo(() => (hasLocalShell ? localBackend() : null), []);
  // The RemoteBackend carrying the selected (or URL-pinned) mirror — the
  // authority's shared model. On Android it joins RoutingBackend as a
  // remote; without a local shell it IS the backend.
  const authorityBackend = useMemo(
    () =>
      mirrorHubUrl
        ? new RemoteBackend({
            url: mirrorHubUrl,
            // ?remote=<id> pins a desktop's authority session; `?remote`
            // bare leaves it undefined → discovery resolves the account's
            // session. A rail-selected host discovers the same way.
            sessionId: selectedHubUrl ? undefined : remoteSessionId || undefined,
            getToken: () => updateToken(30),
            // The gateway proxies raw WS only — no negotiate POST.
            webSocketOnly: true,
            ...((selectedPinned ?? embeddedPinned)
              ? {
                  fetchImpl: pinnedFetch,
                  webSocketImpl: (u: string, p?: string[]) =>
                    new PinnedSocket(
                      u,
                      p,
                      ensurePinRegistered(
                        (selectedPinned ?? embeddedPinned)!.url,
                        (selectedPinned ?? embeddedPinned)!.spki,
                      ),
                    ) as unknown as WebSocket,
                }
              : {}),
          })
        : null,
    [mirrorHubUrl, updateToken, embeddedPinned, selectedPinned],
  );
  const backend = useMemo(
    () => {
      if (authorityBackend) {
        if (local) {
          const routing = new RoutingBackend(local.inBackground());
          // Its broadcast events (PTY exit, anyOutput) fan in like any
          // remote's — resolver routing alone only covers session calls.
          routing.addRemote(authorityBackend);
          return routing;
        }
        return authorityBackend;
      }
      return cloudUrl
        ? new RemoteBackend({
              url: cloudUrl,
              // Hosted mode joins a fixed session so every device of this
              // user shares the host's model (per-user session host → no
              // cross-user clash).
              sessionId: 'axn-shared',
              getToken: () => updateToken(30),
              webSocketOnly: true,
              ...(embeddedPinned
                ? {
                    fetchImpl: pinnedFetch,
                    webSocketImpl: (u: string, p?: string[]) =>
                      new PinnedSocket(
                        u,
                        p,
                        ensurePinRegistered(embeddedPinned.url, embeddedPinned.spki),
                      ) as unknown as WebSocket,
                  }
                : {}),
            })
          : local
            ? new RoutingBackend(local)
            : new WsBackend({
                url: wsUrlBase ?? '',
                getToken: () => updateToken(30),
              });
    },
    [updateToken, local, authorityBackend, embeddedPinned],
  );
  // The mirror's host identity — stamped onto mirrored sessions so
  // RoutingBackend routes their PTY traffic to the authority backend and
  // the rail/overlay can name the remote. URL-pinned hubs without a
  // roster entry fall back to the hub host so unstamped sessions never
  // route to local and spawn on the wrong machine.
  const mirrorHostRef = useMemo(() => {
    if (selectedHost?.hostId) return { hostId: selectedHost.hostId, name: selectedHost.name };
    if (!mirrorHubUrl) return undefined;
    try {
      return { hostId: new URL(mirrorHubUrl).host };
    } catch {
      return undefined;
    }
  }, [selectedHost, mirrorHubUrl]);
  // Session PTYs bound to the paired host's /ws — same model as the
  // desktop: one cached WsBackend per host id, keyed by remoteDevice.
  const remoteBackendsRef = useRef(new Map<string, { backend: WsBackend; url: string }>());
  // Session-channel health per host — the Remote panel's second chip.
  const channelCbsRef = useRef(new Set<() => void>());
  const notifyChannels = useCallback(() => {
    for (const cb of channelCbsRef.current) cb();
  }, []);
  const remoteChannels = useMemo(
    () => ({
      get: (hostId: string) => remoteBackendsRef.current.get(hostId)?.backend.connStates(),
      subscribe: (cb: () => void) => {
        const cbs = channelCbsRef.current;
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
    }),
    [],
  );
  const remoteBackendFor = useCallback(
    (hostId: string): SessionBackend | undefined => {
      // The mirror backend answers for its own stamped sessions — it's a
      // RemoteBackend (authority model), not one of the /ws remotes below.
      if (authorityBackend && hostId === mirrorHostRef?.hostId) return authorityBackend;
      let dev: { hostId?: string; url?: string; spki?: string } | undefined;
      try {
        dev = pairedDevices(
          JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as RosterSettings,
        ).find((d) => d.hostId === hostId);
      } catch {
        dev = undefined;
      }
      if (!dev?.hostId || !dev.url) {
        // Forgotten host — evict a stale backend so its fan-in dies with it.
        const stale = remoteBackendsRef.current.get(hostId);
        if (stale) {
          remoteBackendsRef.current.delete(hostId);
          if (backend instanceof RoutingBackend) backend.removeRemote(stale.backend);
        }
        return undefined;
      }
      let entry = remoteBackendsRef.current.get(hostId);
      // A re-paired or re-resolved host moves address — rebuild.
      if (entry && entry.url !== dev.url) {
        remoteBackendsRef.current.delete(hostId);
        if (backend instanceof RoutingBackend) backend.removeRemote(entry.backend);
        entry = undefined;
      }
      if (!entry) {
        // On Android the WebView can't do pinned TLS — remote sockets ride
        // the native PinnedTransport once the pin is registered.
        const pinned = isNative && !!dev.spki;
        const url = dev.url;
        const spki = dev.spki;
        const created = new WsBackend({
          // dev.url is an http(s) origin — the socket needs ws(s).
          url: `${url.replace(/\/+$/, '').replace(/^http/, 'ws')}/ws`,
          getToken: () => updateToken(30),
          ...(pinned
            ? {
                socketFactory: (u: string, p?: string | string[]) =>
                  new PinnedSocket(u, p, ensurePinRegistered(url, spki!)) as unknown as WebSocket,
              }
            : {}),
        });
        created.onConnChange(notifyChannels);
        entry = { backend: created, url };
        remoteBackendsRef.current.set(hostId, entry);
        // Broadcasts (PTY exit, anyOutput, control commands) fan in only
        // through the mux pool — like the desktop's remoteBackendFor.
        if (backend instanceof RoutingBackend) backend.addRemote(created);
      }
      return entry.backend;
    },
    [updateToken, backend, notifyChannels, authorityBackend, mirrorHostRef],
  );

  // Stale-backend eviction happens lazily inside remoteBackendFor — the
  // web settings blob is written outside the provider (seedRemoteDevice),
  // so useSettings can't see roster changes here anyway.
  // A replaced RemoteBackend (discovery switched the hub) must drop its hub
  // connection and heartbeat. disconnect() leaves it lazily reusable, so the
  // StrictMode re-mount still works.
  useEffect(
    () => () => {
      if (authorityBackend) void authorityBackend.disconnect().catch(() => {});
    },
    [authorityBackend],
  );

  // Hidden/backgrounded (phone pocketed, tab switched): release every
  // viewport claim so the host's PTYs relax back to local geometry;
  // resumeViewport re-asserts them when the page comes back.
  useEffect(() => {
    if (!authorityBackend) return;
    const onVis = () => authorityBackend.setViewportPaused(document.hidden);
    document.addEventListener('visibilitychange', onVis);
    onVis();
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [authorityBackend]);

  // A refused token can still look valid here: the computer may have removed
  // this device. Only a refresh tells. (In a browser a failed one would show
  // the login screen.)
  const askedAt = useRef(-Infinity);
  useEffect(() => {
    const remote = authorityBackend?.remoteConsole;
    if (!isNative || !remote) return;
    return remote.subscribe(() => {
      if (remote.get().errorKind !== 'auth' || Date.now() - askedAt.current < 30_000) return;
      askedAt.current = Date.now();
      void updateToken(Infinity);
    });
  }, [authorityBackend, updateToken]);

  // The sign-in as the Remote view shows it. A store, not a prop of the
  // platform: a new platform reloads the sessions. The snapshot is memoized —
  // a fresh object per get() loops useSyncExternalStore (React #185).
  const authSnap = useMemo<AuthSnapshot>(() => {
    if (authenticated) return { state: 'signedIn', user: username ?? undefined };
    if (pending)
      return { state: 'pending', userCode: pending.userCode, verificationUri: pending.verificationUri };
    if (authError) return { state: 'error', error: authError, needsPairing: config.embedded };
    return { state: 'signedOut' };
  }, [authenticated, username, pending, authError]);
  const authSnapRef = useRef(authSnap);
  authSnapRef.current = authSnap;
  const authCbsRef = useRef(new Set<() => void>());
  useEffect(() => {
    for (const cb of authCbsRef.current) cb();
  }, [authSnap]);
  const authStore = useMemo(
    () => ({
      get: () => authSnapRef.current,
      subscribe: (cb: () => void) => {
        const cbs = authCbsRef.current;
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
    }),
    [],
  );

  // The RemoteBackend serving the shared model — the attached mirror, or
  // the hosted/cloud backend which is a RemoteBackend too.
  const modelBackend = authorityBackend ?? (backend instanceof RemoteBackend ? backend : null);
  // Apart from the platform, which is rebuilt on every sign-in change: another
  // store means that another computer was selected, which takes the sessions
  // off the screen and their shells with them.
  const stateStore = useMemo(() => {
    if (!modelBackend) return local ? local.reclaimOnLoad(browserStateStore) : browserStateStore;
    // The session list is the authority's model (desktop via /remote, or
    // the session host's AxnHostVm in hosted mode), not browser state —
    // every attached device renders the same sessions.
    return createMirrorStateStore(() => modelBackend.ramphastosSession(), {
      // Remote mode is attach-only: never synthesize/spawn sessions — the
      // desktop authority owns the model. Cloud mode keeps host-created
      // sessions, so the flag stays off there.
      attachOnly: mirrorMode,
      // Android mirror: stamp the remote ref so RoutingBackend routes
      // these sessions' PTY traffic to the mirror backend (and the
      // per-remote overlay/dots can name it).
      remoteRef: authorityBackend && local ? mirrorHostRef : undefined,
    });
  }, [modelBackend, authorityBackend, local, mirrorMode, mirrorHostRef]);

  const platform = useMemo(() => {
    const p = browserPlatform(
      username,
      logout,
      authenticated === null ? undefined : authStore,
      login,
      cancelLogin,
    );
    p.localShell = hasLocalShell;
    p.remoteChannels = remoteChannels;
    // Only true while a mirror is actually attached — an unresolvable
    // selection (forgotten host) must behave as local, not dead-end opens.
    p.remoteMirroring = authorityBackend != null;
    p.selectedRemote = remoteContext;
    // Mirror sessions carry session.remote when a local backend routes
    // them — the overlay then scopes to this host's sessions only.
    p.remoteMirrorHostId = authorityBackend && local ? mirrorHostRef?.hostId : undefined;
    if (modelBackend) {
      // The remote console's viewer-side state — /viewportClaims + host
      // identity straight from the replicated model.
      p.remoteConsole = modelBackend.remoteConsole;
      // Shared-state writes ride the same generic plane as pluginData —
      // the authority applies them into its own config.
      p.publishSharedState = (key, data) => {
        void modelBackend
          .ramphastosSession()
          .then((sess) => sess.invoke('/vm/setPluginState', [key, data]))
          .catch(() => {});
      };
    }
    p.stateStore = stateStore;
    return p;
  }, [username, logout, login, cancelLogin, authStore, authorityBackend, modelBackend, stateStore, authenticated, remoteChannels, remoteContext, local, mirrorHostRef]);

  // Web fileReader routes through the owning session's WS connection.
  const fileReader = useCallback(
    (sessionId?: string): FileReader | undefined => {
      if (!sessionId || !backend.readFile || !backend.writeFile) return undefined;
      return {
        readText: async (path) => {
          const res = await backend.readFile!(sessionId, path);
          if (!res.ok) throw new Error(res.error ?? `cannot read ${res.resolved ?? path}`);
          return res.contents ?? '';
        },
        writeText: async (path, contents) => {
          const res = await backend.writeFile!(sessionId, path, contents);
          if (!res.ok) throw new Error(res.error ?? 'write failed');
        },
        readBytes: backend.readBytes
          ? (path) => backend.readBytes!(sessionId, path)
          : undefined,
      };
    },
    [backend],
  );

  // The /tasks stream needs a bearer token too (gateway authenticates it).
  const tasksWsUrl = useCallback(async () => {
    const base = config.tasksWsBase;
    if (!base) return null;
    const token = await updateToken(30);
    return wsTarget(`${base}/tasks`, token);
  }, [updateToken]);

  if (authenticated === null) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-[var(--bg)] text-[var(--text-primary)]">
        Loading...
      </div>
    );
  }

  // On native the sign-in wall is scoped per remote — an unauthenticated
  // remote shows its state inside the shell (remote panel / the
  // per-remote status view) while local sessions keep working. Browsers
  // keep the fullscreen gate: there is no local shell to fall back to.
  if (!authenticated && !isNative) {
    return (
      <LoginScreen
        onLogin={login}
        loginLabel={loginLabel}
        pending={pending}
        onCancel={cancelLogin}
        authError={authError}
        serverName={config.serverName}
        onChangeServer={config.changeServer}
      />
    );
  }

  const shell = (
    <ShellApp
      backend={backend}
      remoteBackendFor={local ? remoteBackendFor : undefined}
      services={browserServices}
      platform={platform}
      fileReader={fileReader}
      tasksWsUrl={tasksWsUrl}
    />
  );
  // The reachability gate exists for the browser's self-signed-cert UX —
  // on native the pinned transport makes it moot and conn states own
  // "unreachable" per remote.
  return isNative ? (
    shell
  ) : (
    <ConnectionGate endpoints={[mirrorHubUrl ?? cloudUrl ?? wsUrlBase]}>{shell}</ConnectionGate>
  );
}

/** `AuthProvider` swaps the sign-in (the mobile app passes its device-code
 *  provider); the browser uses Keycloak's redirect login. */
export default function App({
  AuthProvider = KeycloakProvider,
}: {
  AuthProvider?: (props: { children: ReactNode }) => ReactNode;
}) {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
}
