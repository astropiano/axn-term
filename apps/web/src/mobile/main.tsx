import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import * as ReactDOM from 'react-dom/client';
import { SettingsProvider } from '@axn-term/shell-ui';
import { resolveKnownServer, type DiscoveryEndpoint, type KnownServer } from '@axn-term/session-backend';
import { forEndpoint, setServerConfig } from '../app/serverConfig';
import { revokeSession } from '@axn-term/session-backend';
import { clearSession, storedRefreshToken } from './session';
import { DeviceAuthProvider } from './DeviceAuthProvider';
import { EmbeddedAuthProvider } from './EmbeddedAuthProvider';
import { ConnectScreen, UnreachableScreen } from './ConnectScreen';
import { hasLocalShell, LocalAuthProvider } from './localPty';
import { forgetServer, loadServer, pinnedFetch, registerStoredPins, saveServer } from './native';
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
  // End the session on the server too (best effort), then unpair.
  // Embedded hosts revoke devices from their roster — nothing to call.
  const config = currentIssuer;
  const stored = storedRefreshToken();
  if (config && stored?.refreshToken && stored.clientId !== 'embedded') {
    void revokeSession(config, stored.clientId, stored.refreshToken);
  }
  clearSession();
  forgetServer();
  // The pairing seeded remoteDevice into the settings blob — drop it so a
  // stale host card doesn't survive the next pairing.
  try {
    const KEY = 'axn-term:settings';
    const settings = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    delete settings.remoteDevice;
    delete settings.remoteDevices;
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // cosmetic only
  }
  window.location.replace(window.location.pathname);
}

let currentIssuer: string | undefined;

async function startViewer(server: KnownServer, endpoint: DiscoveryEndpoint) {
  // Keep the roster's reachable address in step with the resolved
  // endpoint — remote session backends build their socket URL from
  // remoteDevice.url, and a network switch changes which endpoint wins.
  try {
    const KEY = 'axn-term:settings';
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as {
      remoteDevice?: { hostId?: string; url?: string };
      remoteDevices?: { hostId?: string; url?: string }[];
    };
    if (s.remoteDevice?.hostId === server.id && s.remoteDevice.url !== endpoint.gateway)
      s.remoteDevice.url = endpoint.gateway;
    for (const d of s.remoteDevices ?? [])
      if (d.hostId === server.id && d.url !== endpoint.gateway) d.url = endpoint.gateway;
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // roster update failed — remote sessions keep the pairing-time URL
  }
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
      const r = await resolveKnownServer(server, { fetchImpl: pinnedFetch });
      if (r.endpoint) saveServer(r.server);
      if (r.endpoint && r.endpoint.gateway !== currentGateway) window.location.reload();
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
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'connect' }
    | { kind: 'unreachable'; server: KnownServer; retrying: boolean }
  >(() => (loadServer() ? { kind: 'loading' } : { kind: 'connect' }));

  const resolve = (server: KnownServer) => {
    setState((s) => (s.kind === 'unreachable' ? { ...s, retrying: true } : s));
    void registerStoredPins()
      .then(() => resolveKnownServer(server, { fetchImpl: pinnedFetch }))
      .then((r) => {
        saveServer(r.server);
        if (r.endpoint) void startViewer(r.server, r.endpoint);
        else setState({ kind: 'unreachable', server: r.server, retrying: false });
      });
  };

  useEffect(() => {
    const server = loadServer();
    if (server) resolve(server);
  }, []);

  // Unreachable: keep trying when the network changes.
  useEffect(() => {
    if (state.kind !== 'unreachable') return;
    const retry = () => resolve(state.server);
    window.addEventListener('online', retry);
    const timer = window.setInterval(retry, 15_000);
    return () => {
      window.removeEventListener('online', retry);
      window.clearInterval(timer);
    };
  }, [state.kind]);

  if (state.kind === 'connect')
    return (
      <ConnectScreen
        onLocal={hasLocalShell ? () => void startLocal() : undefined}
        onPaired={(server) => {
          saveServer(server);
          resolve(server);
        }}
      />
    );
  if (state.kind === 'unreachable')
    return (
      <UnreachableScreen
        server={state.server}
        retrying={state.retrying}
        onRetry={() => resolve(state.server)}
        onChangeServer={changeServer}
      />
    );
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
