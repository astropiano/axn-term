import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ShellApp,
  useSettings,
  ShellPlatformProvider,
  SessionBackendProvider,
  PluginSettingsProvider,
  SettingsModal,
  ErrorBoundary,
  useWindowIds,
  windowRank,
  remoteSessionName,
  pairedDevices,
  resyncScrollPositions,
  isMac,
  mergePluginEnabledYaml,
  applySharedState,
  openSessionSink,
} from '@axn-term/shell-ui';
import { tauriBackend, tauriServices, tauriFileReader } from '@axn-term/session-backend/tauri';
import { RoutingBackend, WsBackend, type PtySize } from '@axn-term/session-backend';
import type { RemoteAuthority } from '@axn-term/session-backend/remote';
import { desktopPlatform } from './platform';
import { DevHmrWindow } from './DevHmr';
import { authorityStatus, createRemoteAuthority, sharedPtySizes, withAuthorityReflect } from './remoteAuthority';
import { announce, ensureSidecarPublish, isSelfAxis, refreshServer } from './remoteServer';
import { sidecarRun } from './hostServer';

// Publish status is shown even while nothing publishes (not signed in,
// no server) — that is exactly when the user needs to see why.
desktopPlatform.remoteAuthorityStatus = authorityStatus;
// Mirror it into Rust state so the remote-control GET /remote-publish
// endpoint can assert it in flow tests. Invoke rejections (e.g. a missing
// capability) are invisible otherwise — surface them on the log feed.
authorityStatus.subscribe(() => {
  void invoke('remote_publish_report', {
    snapshot: JSON.stringify(authorityStatus.get()),
  }).catch((e) => {
    emit('log', { level: 'error', target: 'remote', message: `publish report failed: ${e}` }).catch(() => {});
  });
});
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

// macOS Preferences… opens this app in a second native window with
// #axn-settings — render ONLY the settings UI: no ShellApp, so no sessions,
// PTYs, plugin runtimes or state.json window entry.
function SettingsWindow() {
  return (
    <ShellPlatformProvider platform={desktopPlatform}>
      <SessionBackendProvider backend={tauriBackend}>
        <PluginSettingsProvider store={desktopPlatform.pluginSettingsStore}>
          <ErrorBoundary kind="app" scope="axn-term-settings">
            <SettingsModal
              open
              embedded
              onClose={() => desktopPlatform.window?.close?.()}
            />
          </ErrorBoundary>
        </PluginSettingsProvider>
      </SessionBackendProvider>
    </ShellPlatformProvider>
  );
}

const isSettingsWindow = window.location.hash.includes('axn-settings');
// axn-term-hmr's control window (#axn-dev) — the dev-settings surface, not
// the terminal UI (that window loads the spawned vite server instead).
const isDevWindow = window.location.hash.includes('axn-dev');

export default function App() {
  // Desktop fileReader: the app shares the host filesystem, so the session
  // id is ignored — reads/writes go through the Tauri fs plugin.
  const fileReader = useCallback(() => tauriFileReader(), []);

  // fs-plugin writes only reach the app's own dirs; `fileAccessRoots` in
  // config.yaml adds the user's project folders at runtime.
  const { settings, updateSettings } = useSettings();
  // macOS View-menu zoom → persist to uiZoom (native menus are macOS-only).
  const uiZoomRef = useRef(settings.uiZoom ?? 100);
  uiZoomRef.current = settings.uiZoom ?? 100;
  useEffect(() => {
    const pending = listen<string>('menu-zoom', (e) => {
      const cur = uiZoomRef.current;
      const next =
        e.payload === 'in'
          ? Math.min(200, Math.floor(cur / 10) * 10 + 10)
          : e.payload === 'out'
            ? Math.max(50, Math.ceil(cur / 10) * 10 - 10)
            : 100;
      updateSettings({ uiZoom: next });
    });
    const pendingReload = listen('menu-reload', () => {
      window.dispatchEvent(new CustomEvent('axn:menu-reload'));
    });
    // Preferences… (⌘, / Ctrl+,): the native side picks the shell window
    // that shows the in-app settings dialog and targets only that window —
    // hence the window-scoped listener, not the global one.
    const pendingSettings = getCurrentWindow().listen('menu-settings', () => {
      window.dispatchEvent(new CustomEvent('axn:menu-settings'));
    });
    // WKWebView scrolled-layer desync (see scrollResync.ts): crossing a
    // Retina↔non-Retina screen boundary can leave hit-testing offset by
    // scrollTop. Nudge all scrollers when the scale factor flips — once now
    // and once shortly after, because the layer rebuild can land after the
    // event is delivered.
    const pendingScale = getCurrentWindow().onScaleChanged(() => {
      resyncScrollPositions();
      setTimeout(resyncScrollPositions, 300);
    });
    return () => {
      void pending.then((un) => un());
      void pendingReload.then((un) => un());
      void pendingSettings.then((un) => un());
      void pendingScale.then((un) => un());
    };
  }, [updateSettings]);

  // Linux/Windows keep the native menu bar hidden until Alt is tapped
  // (Thunderbird-style). Alt used as a modifier — Alt+key, Alt+Tab —
  // must not toggle: only a solo press-and-release of Alt does.
  useEffect(() => {
    if (isMac) return;
    let altSolo = false;
    const onKeyDown = (e: KeyboardEvent) => {
      altSolo =
        e.key === 'Alt' && !e.repeat && !e.ctrlKey && !e.shiftKey && !e.metaKey;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' && altSolo && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
        invoke('toggle_menu').catch((err) =>
          console.error('toggle_menu failed', err),
        );
      }
      if (e.key === 'Alt') altSolo = false;
    };
    const onBlur = () => {
      altSolo = false;
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  const fileAccessRoots = (settings.fileAccessRoots ?? []).join('\n');
  useEffect(() => {
    const roots = fileAccessRoots.split('\n').filter(Boolean);
    if (roots.length === 0) return;
    invoke('allow_file_roots', { roots }).catch((e) =>
      console.error('allow_file_roots failed', e),
    );
  }, [fileAccessRoots]);

  // Push the configured log level into the Rust file logger — the config
  // watch makes edits apply to the running app (LOG_LEVEL env wins at
  // process start; this command wins afterwards).
  useEffect(() => {
    invoke('set_log_level', { level: settings.logLevel ?? 'info' }).catch(() => {});
  }, [settings.logLevel]);

  // Opt-in remote authority (settings.remoteAuthorityUrl, or
  // VITE_REMOTE_AUTHORITY_URL for dev): publishes this window's terminals to
  // a client-authoritative hub so remote viewers can drive the desktop's
  // PTYs through the mirrored session. Live-restarts when the setting
  // changes (config.yaml watch makes external edits apply without restart).
  const [authority, setAuthority] = useState<RemoteAuthority | undefined>();
  // Sign-in state flips restart the authority so the hello carries the JWT.
  const remoteAuthState = useSyncExternalStore(
    useCallback(
      (cb: () => void) => desktopPlatform.remoteAuth?.subscribe(cb) ?? (() => {}),
      [],
    ),
    useCallback(
      () => {
        try {
          return desktopPlatform.remoteAuth?.get().state ?? 'signedOut';
        } catch {
          return 'signedOut';
        }
      },
      [],
    ),
  );
  // A published session needs a unique, stable device id on the shared
  // hub — two devices with the same id collide (the later hello wins the
  // session). This is device identity, not a user setting: a name field in
  // config.yaml invited exactly the multi-authority collision it caused,
  // so it lives in webview storage where nothing edits it.
  const [remoteDevice] = useState(() => {
    try {
      let id = localStorage.getItem('axn-remote-device');
      if (!id) {
        id = `host-${crypto.randomUUID().slice(0, 8)}`;
        localStorage.setItem('axn-remote-device', id);
      }
      return id;
    } catch {
      return `host-${crypto.randomUUID().slice(0, 8)}`;
    }
  });
  // Per-window authority session id: every window publishes its own
  // mirrored session — the shared base name alone would make all windows
  // fight over one session (the hub replaces authority on re-attach).
  // Rank = position in the live window set, so names compact when a lower
  // window closes (mac, mac-2, mac-3…).
  const windowId = desktopPlatform.window?.id ?? 'main';
  const liveWindowIds = useWindowIds(desktopPlatform.peers, windowId);
  const remoteSession = remoteSessionName(
    remoteDevice,
    windowRank(liveWindowIds, windowId),
  );

  // A server connected by address is re-resolved at startup, when the
  // network comes back and periodically: leaving the LAN for a tailnet (or
  // back) moves hub/issuer to the endpoint that answers — same server id,
  // same account, same mirrored session names. Only one window needs to do
  // it (config.yaml is shared): the lead window (rank 0) does.
  const isLeadWindow = windowRank(liveWindowIds, windowId) === 0;
  const remoteServerRef = useRef(settings);
  remoteServerRef.current = settings;
  useEffect(() => {
    if (!isLeadWindow || !settings.remoteServer || settings.remoteEnabled === false) return;
    let alive = true;
    const check = () =>
      void refreshServer(remoteServerRef.current)
        .then((patch) => {
          if (alive && patch) updateSettings(patch);
        })
        .catch(() => {});
    check();
    window.addEventListener('online', check);
    const timer = window.setInterval(check, 60_000);
    return () => {
      alive = false;
      window.removeEventListener('online', check);
      window.clearInterval(timer);
    };
  }, [isLeadWindow, settings.remoteServer?.id, settings.remoteEnabled, updateSettings]);

  // Announce this desktop on the local network while it publishes to a
  // known server, so a phone on the same Wi-Fi finds it. The own sidecar
  // announces itself already — a second announcement from the app (under
  // the *session* device id, not the host's) lists the same machine twice
  // on phone discovery, once looking unpaired.
  const selfHostId = pairedDevices(settings).find((d) => d.self)?.hostId;
  useEffect(() => {
    if (!isLeadWindow) return;
    const serverIsSelf = selfHostId !== undefined && settings.remoteServer?.id === selfHostId;
    announce(
      settings.remoteServer,
      remoteDevice,
      settings.remoteEnabled !== false && !serverIsSelf,
    );
  }, [isLeadWindow, settings.remoteServer, settings.remoteEnabled, remoteDevice, selfHostId]);
  useEffect(() => () => announce(undefined, remoteDevice, false), [remoteDevice]);

  // Sign-in-bound servers refuse an anonymous hello — connecting before
  // sign-in only produces a denied-and-retry loop. Wait for the sign-in
  // (a static dev token still publishes right away).
  const awaitingSignIn =
    Boolean(settings.remoteAuthIssuer) &&
    // Paired hosts need no OIDC sign-in — the keychain refresh token is
    // the session, and getAccessToken() mints JWTs from it directly.
    pairedDevices(settings).length === 0 &&
    !settings.remoteAuthorityToken &&
    Boolean(desktopPlatform.remoteAuth) &&
    remoteAuthState !== 'signedIn';

  // Is the publish axis this device's own sidecar? It only exists while
  // hosting runs — connecting to it before that paints a phantom
  // "publish failed" on a cold start. sidecarRun flips on start/stop.
  const hosting = useSyncExternalStore(sidecarRun.subscribe, sidecarRun.get);
  const selfAxis = isSelfAxis(settings, settings.remoteAuthorityUrl);
  useEffect(() => {
    const hubConfigured = Boolean(
      settings.remoteAuthorityUrl || import.meta.env.VITE_REMOTE_AUTHORITY_URL,
    ) && !(selfAxis && !hosting);
    if (settings.remoteEnabled === false || !hubConfigured) {
      setAuthority(undefined);
      authorityStatus.set('idle');
      return;
    }
    if (awaitingSignIn) {
      setAuthority(undefined);
      authorityStatus.set('idle', 'Sign in to publish this desktop');
      return;
    }
    // Remote publishing must never take the app down — any failure here
    // (malformed settings, connect throw, Reflect crash) degrades to
    // authority-undefined + 'failed', the shell keeps running.
    let next: RemoteAuthority | undefined;
    try {
      next = createRemoteAuthority({
        url: settings.remoteAuthorityUrl,
        session: remoteSession,
        token: settings.remoteAuthorityToken,
        // Signed-in account JWT wins; the static setting/env stays a dev fallback.
        getToken: async () =>
          (await desktopPlatform.remoteAuth?.getAccessToken?.().catch(() => undefined)) ??
          settings.remoteAuthorityToken,
        webSocketOnly: true,
        // A paired viewer asks this host to open a session — bound by
        // ShellApp; lands in the shared model for every attached device.
        onOpenSession: (o) => openSessionSink.current?.(o),
        onSharedState: (key, data) => {
          if (key === 'app:icons') {
            // A remote viewer edited shared icons — persist into config.yaml.
            try {
              updateSettings({ customIcons: (data ? JSON.parse(data) : {}) as Record<string, string> });
            } catch {
              // opaque/invalid payload — ignore
            }
            return;
          }
          if (key === 'app:axn-rail') {
            // A remote viewer reordered the rail — apply into live window
            // state via the ShellApp-bound sink (rail order isn't a file).
            try {
              applySharedState.current?.(key, data ? JSON.parse(data) : []);
            } catch {
              // opaque/invalid payload — ignore
            }
            return;
          }
          if (key !== 'app:axn-plugins') return;
          // A remote viewer toggled plugin activation — merge the shared
          // enabled-flag digest into plugins.yaml (the provider's file
          // watch reloads it into the shell).
          try {
            const flags = (data ? JSON.parse(data) : {}) as Record<string, unknown>;
            void (async () => {
              const raw = await desktopPlatform.pluginSettingsStore.read();
              const yaml = mergePluginEnabledYaml(
                raw,
                Object.fromEntries(
                  Object.entries(flags).filter(([, v]) => typeof v === 'boolean'),
                ) as Record<string, boolean>,
              );
              if (yaml !== null) await desktopPlatform.pluginSettingsStore.write(yaml);
            })();
          } catch {
            // opaque/invalid payload — ignore
          }
        },
      });
    } catch (e) {
      console.error('remote authority setup failed', e);
      authorityStatus.set('failed', e instanceof Error ? e.message : String(e));
    }
    setAuthority(next);
    return () => {
      next?.stop().catch(() => {});
    };
    // remoteAuthState is deliberately NOT a dep: nothing in this effect
    // reads it — awaitingSignIn already re-fires on the sign-in gate
    // boundary. The flip used to tear down a mid-connect() authority, and
    // its in-flight hello won the server-side attach race, leaving the
    // live conn authority-less with an empty replica.
  }, [settings.remoteEnabled, settings.remoteAuthorityUrl, remoteSession, settings.remoteAuthorityToken, awaitingSignIn, hosting, selfAxis]);

  // A sidecar already running when this window opens (second window, or a
  // host that outlived the last run) still gets the publish wiring — and
  // "Start hosting automatically" brings the sidecar back up so pairing
  // and publish-to-sidecar resume across restarts. Deps: settings hydrate
  // async (config.yaml lands after first mount), so the flag must re-fire
  // the check or the setting is missed on a cold boot.
  useEffect(() => {
    const host = desktopPlatform.host;
    const store = desktopPlatform.configStore;
    if (!host) return;
    void (async () => {
      const s = await host.status().catch(() => null);
      if (s?.state !== 'running' && settings.hostAutoStart && settings.remoteEnabled !== false) {
        await host.start().catch(() => null);
      }
      sidecarRun.set(
        (await host.status().catch(() => null))?.state === 'running',
      );
      if (store)
        await ensureSidecarPublish(host, store, (id) =>
          desktopPlatform.remoteAuth?.getAccessToken?.(id) ?? Promise.resolve(true),
        ).catch(() => {});
    })();
  }, [settings.hostAutoStart]);

  // Local xterm resizes join the claim set instead of writing the PTY
  // size directly — a viewer's smaller claim still wins, so the mirrored
  // geometry never flickers between the owner's size and a remote
  // claimant's ('sometimes the smallest wins' was this race).
  // The wrapper's identity MUST be stable: PTY leases are keyed on the
  // backend object (ptyLifetime WeakMap), so a swapped object makes the
  // mount effect release the lease and kill the real PTY — which is what
  // emptied the session list and auto-closed the app on every sign-in.
  const authorityRef = useRef<RemoteAuthority | undefined>(authority);
  authorityRef.current = authority;
  const arbitratedBackend = useMemo(
    () =>
      Object.assign(Object.create(Object.getPrototypeOf(tauriBackend)), tauriBackend, {
        resize: (clientId: string, cols: number, rows: number) => {
          const a = authorityRef.current;
          if (!a) {
            tauriBackend.resize(clientId, cols, rows);
            return;
          }
          try {
            a.claimOwnerSize(clientId, cols, rows);
          } catch {
            // Arbitration must never break local resizes.
            tauriBackend.resize(clientId, cols, rows);
          }
        },
        onPtySize: (clientId: string, cb: (size: PtySize | undefined) => void) => sharedPtySizes.on(clientId, cb),
        nudgePty: (clientId: string) => {
          const a = authorityRef.current;
          if (!a) return false;
          // Poke the REAL pty at the shared-viewport size — a claims-clamped
          // resize is a no-op value-wise and no SIGWINCH would ever fire.
          a.pokePty(clientId);
          return true;
        },
      }),
    [],
  );

  // Per-session backend routing: local sessions hit the arbitrated local
  // backend; sessions marked `session.remote` (opened on the paired host)
  // route to a WsBackend against that host's /ws, authenticated with the
  // device JWT. Identity is stable (ptyLifetime keys leases on it).
  const routingBackend = useMemo(() => new RoutingBackend(arbitratedBackend), [arbitratedBackend]);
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
  const platform = useMemo(() => {
    const p = authority ? withAuthorityReflect(authority, desktopPlatform) : desktopPlatform;
    p.remoteChannels = remoteChannels;
    return p;
  }, [authority, remoteChannels]);
  const remoteBackendFor = useCallback(
    (hostId: string) => {
      const device = pairedDevices(remoteServerRef.current).find(
        (d) => d.hostId === hostId,
      );
      if (!device) {
        // Forgotten host — evict a stale backend so its fan-in dies with it.
        const stale = remoteBackendsRef.current.get(hostId);
        if (stale) {
          remoteBackendsRef.current.delete(hostId);
          routingBackend.removeRemote(stale.backend);
        }
        return undefined;
      }
      let entry = remoteBackendsRef.current.get(hostId);
      // Prefer the endpoint that actually answered the last refresh —
      // remoteAuth tracks reachability across the advertised alternates.
      const url = desktopPlatform.remoteAuth?.resolvedDeviceUrl?.(hostId) ?? device.url;
      // A re-paired or re-resolved host moves address — a cached backend
      // would keep pointing at the old URL, so rebuild it.
      if (entry && entry.url !== url) {
        remoteBackendsRef.current.delete(hostId);
        routingBackend.removeRemote(entry.backend);
        entry = undefined;
      }
      if (!entry) {
        const backend = new WsBackend({
          url: `${url.replace(/^http/, 'ws')}/ws`,
          getToken: () =>
            desktopPlatform.remoteAuth?.getAccessToken?.(hostId).catch(() => undefined),
        });
        backend.onConnChange(notifyChannels);
        entry = { backend, url };
        remoteBackendsRef.current.set(hostId, entry);
        routingBackend.addRemote(backend);
      }
      return entry.backend;
    },
    [routingBackend, notifyChannels],
  );

  // Forgotten hosts must leave the pool — a dead backend's fan-in would
  // otherwise live on (and re-adding would double-subscribe).
  useEffect(() => {
    const roster = new Set(pairedDevices(settings).map((d) => d.hostId));
    for (const [hostId, entry] of remoteBackendsRef.current) {
      if (!roster.has(hostId)) {
        remoteBackendsRef.current.delete(hostId);
        routingBackend.removeRemote(entry.backend);
      }
    }
  }, [settings, routingBackend]);

  if (isDevWindow) return <DevHmrWindow />;
  if (isSettingsWindow) return <SettingsWindow />;

  return (
    <ShellApp
      backend={routingBackend}
      remoteBackendFor={remoteBackendFor}
      services={tauriServices}
      platform={platform}
      fileReader={fileReader}
    />
  );
}
