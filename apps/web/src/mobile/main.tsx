import './consoleBridge';
import { StrictMode, useEffect, type ReactNode } from 'react';
import * as ReactDOM from 'react-dom/client';
import { SettingsProvider, startMotion } from '@axn-term/shell-ui';
import { resolveKnownServer, type DiscoveryEndpoint, type KnownServer } from '@axn-term/session-backend';
import { forEndpoint, setServerConfig } from '../app/serverConfig';
import { revokeSession } from '@axn-term/session-backend';
import { clearSession, storedRefreshToken } from './session';
import { DeviceAuthProvider } from './DeviceAuthProvider';
import { EmbeddedAuthProvider } from './EmbeddedAuthProvider';
import { LocalAuthProvider } from './localPty';
import { forgetServer, loadServer, loadServers, pinnedFetch, registerStoredPins, saveServer } from './native';
import { syncRosterGateway } from './roster';
import '../styles.css';

/**
 * Mobile app entry. The app is paired with one server (by its discovery
 * id, not an address). On every start — and whenever the network changes —
 * it picks whichever of the server's endpoints answers, LAN or tailnet,
 * and runs the regular web viewer against it. Sign-in and viewer identity
 * live in the app's one private storage, so switching networks is the
 * same device and the same session, just another route.
 */

const root = ReactDOM.createRoot(document.getElementById('root') as HTMLElement);

function changeServer() {
  // Unpair only the current server — other paired hosts keep their
  // sessions and stay in the roster. Embedded hosts revoke devices from
  // their roster — nothing to call there.
  const server = loadServer();
  if (!server) return;
  const stored = storedRefreshToken(server.id);
  if (currentIssuer && stored?.refreshToken && stored.clientId !== 'embedded') {
    void revokeSession(currentIssuer, stored.clientId, stored.refreshToken);
  }
  clearSession(server.id);
  forgetServer(server.id);
  try {
    const KEY = 'axn-term:settings';
    const settings = JSON.parse(localStorage.getItem(KEY) ?? '{}') as {
      remoteDevices?: { hostId?: string }[];
    };
    const rest = (settings.remoteDevices ?? []).filter((d) => d.hostId !== server.id);
    if (rest.length) settings.remoteDevices = rest;
    else delete settings.remoteDevices;
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // cosmetic only
  }
  window.location.replace(window.location.pathname);
}

let currentIssuer: string | undefined;

async function startViewer(server: KnownServer, endpoint: DiscoveryEndpoint) {
  // Pins must be in place before the app mounts — its mirror discovery
  // and session sockets go through pinnedFetch/PinnedSocket, which fall
  // back to the untrusted WebView stack when no pin is registered yet.
  await registerStoredPins();
  // Keep the roster's reachable address in step with the resolved
  // endpoint — remote session backends build their socket URL from
  // remoteDevices' url — a network switch changes which endpoint wins.
  syncRosterGateway(server.id, endpoint.gateway);
  const config = forEndpoint(server, endpoint);
  // Prefer a dedicated mobile client when the server names one.
  if (config.keycloak && server.clients.mobile) config.keycloak.clientId = server.clients.mobile;
  setServerConfig({ ...config, changeServer });
  currentIssuer = config.keycloak ? `${config.keycloak.url}/realms/${config.keycloak.realm}` : undefined;
  watchNetwork(endpoint.gateway);
  const { default: App } = await import('../app/App');
  // Auth provider follows the server's mode: device-code sign-in for OIDC
  // servers, the held pairing refresh token for embedded hosts — both
  // keyed to this server's id (not an address).
  const embedded = server.auth?.mode === 'embedded';
  const Auth = ({ children }: { children: ReactNode }) =>
    embedded ? (
      <EmbeddedAuthProvider serverId={server.id}>{children}</EmbeddedAuthProvider>
    ) : (
      <DeviceAuthProvider serverId={server.id}>{children}</DeviceAuthProvider>
    );
  root.render(
    <StrictMode>
      <SettingsProvider>
        <App AuthProvider={Auth} />
      </SettingsProvider>
    </StrictMode>,
  );
}

/** Unpaired "Work locally" — no server config; sessions are on-device. */
async function startLocal() {
  setServerConfig({ source: 'env', remoteOnly: false, changeServer });
  const { default: App } = await import('../app/App');
  root.render(
    <StrictMode>
      <SettingsProvider>
        <App AuthProvider={LocalAuthProvider} />
      </SettingsProvider>
    </StrictMode>,
  );
}

/**
 * Network changes (Wi-Fi ↔ mobile data, Tailscale on/off) show up as
 * 'online' events, the app coming back to the foreground, or simply the
 * endpoint in use going dark. Re-resolve then; when another endpoint is
 * the one that answers now, reload onto it — the stored session and
 * viewer id carry over, so the desktop sees the same phone return.
 */
function watchNetwork(currentGateway: string) {
  let checking = false;
  const check = async () => {
    const server = loadServer();
    if (!server || checking) return;
    checking = true;
    try {
      await registerStoredPins();
      // Every stored server gets re-resolved — the roster tracks each
      // host's live endpoint, not just the boot server's.
      const results = await Promise.all(
        loadServers().map((srv) =>
          resolveKnownServer(srv, { fetchImpl: pinnedFetch })
            .then((r) => ({ id: srv.id, r }))
            .catch(() => ({ id: srv.id, r: null })),
        ),
      );
      let reload = false;
      for (const { id, r } of results) {
        if (!r) continue;
        if (!r.endpoint) continue;
        saveServer(r.server, { last: id === server.id });
        if (r.endpoint.gateway) syncRosterGateway(id, r.endpoint.gateway);
        if (id === server.id && r.endpoint.gateway !== currentGateway) reload = true;
      }
      if (reload) window.location.reload();
    } finally {
      checking = false;
    }
  };
  window.addEventListener('online', () => void check());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void check();
  });
  window.setInterval(() => void check(), 20_000);
}

function Boot() {
  // Optimistic start: a paired server renders immediately on its
  // last-known route — endpoint resolution runs in the background and a
  // dead seed shows as 'unreachable' via the remote conn states, never a
  // boot splash (endpoint probing can legitimately take 3-7 s off-LAN).
  // When the resolve names a different endpoint, reload onto it — the
  // same move watchNetwork makes on every network change.
  useEffect(() => {
    // Boot onto the remote the rail last selected — it's also the server
    // whose auth wraps the app — else the most recently used pairing.
    let wanted: string | undefined;
    try {
      wanted = localStorage.getItem('axn-term:selected-remote') ?? undefined;
    } catch {
      // unreadable — fall through to the stored default
    }
    const server = loadServer(wanted);
    if (!server) {
      void startLocal();
      return;
    }
    const seed =
      server.endpoints.find((e) => e.gateway === server.lastGateway) ?? server.endpoints[0];
    // A failure inside startViewer must not strand the user on the
    // "Connecting…" splash forever — the local shell is always usable.
    if (seed) void startViewer(server, seed).catch(() => void startLocal());
    else void startLocal();
    void registerStoredPins()
      .then(() => resolveKnownServer(server, { fetchImpl: pinnedFetch }))
      .then((r) => {
        saveServer(r.server);
        if (r.endpoint && r.endpoint.gateway !== seed?.gateway) window.location.reload();
      })
      .catch(() => {});
  }, []);
  return (
    <div className="flex h-screen w-full items-center justify-center bg-[var(--bg)] text-sm text-[var(--text-secondary)]">
      Connecting…
    </div>
  );
}

root.render(
  <StrictMode>
    <Boot />
  </StrictMode>,
);
startMotion();
