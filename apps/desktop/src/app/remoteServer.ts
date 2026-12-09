import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import {
  buildConnectLink,
  endpointUrls,
  fetchServerDiscovery,
  knownServerFrom,
  parseConnectInput,
  parsePairLink,
  PAIR_LINK_RE,
  redeemPairLink,
  resolveKnownServer,
  serverAddresses,
  type DiscoveryEndpoint,
  type KnownServer,
} from '@axn-term/session-backend';
import { pairedDevices, type AppSettings } from '@axn-term/shell-ui';
import { volatileDeviceRefresh } from './remoteAuth';

/**
 * Desktop side of "connect by server address": the user enters one URL
 * (or nothing changes for existing hub/issuer configs); discovery fills in
 * hub, issuer and client id, re-checks them when the network changes
 * (LAN ↔ tailnet), and the desktop announces itself on the local network
 * so a phone on the same Wi-Fi finds it.
 */

/**
 * fetch over the `remote_fetch` Tauri command (reqwest + native-tls): the
 * webview refuses self-signed/unknown CAs without a diagnosable error,
 * while the command goes through the platform TLS — login keychain on
 * macOS, Schannel on Windows, the system store on Linux. (Previously
 * curl via plugin_exec: a login-shell PATH picks whichever curl comes
 * first — MacPorts/Homebrew OpenSSL ignores the OS trust store — and
 * Windows has no curl.)
 */
export const remoteFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const extra = new Headers(init?.headers);
  extra.set('Accept', 'application/json');
  let res: { status: number; body: string };
  try {
    res = await invoke<{ status: number; body: string }>('remote_fetch', {
      url,
      method: typeof init?.method === 'string' ? init.method : undefined,
      headers: [...extra.entries()],
      body: typeof init?.body === 'string' ? init.body : undefined,
      // Abort signals can't reach the call; a hard cap keeps probes short.
      timeoutMs: 4_000,
    });
  } catch (e) {
    throw new TypeError(String(e));
  }
  if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
  if (!res.status) throw new TypeError('unreachable');
  return new Response(res.body, { status: res.status });
}) as typeof fetch;

/** Settings that follow from a server + the endpoint in use. */
export function settingsFor(server: KnownServer, endpoint: DiscoveryEndpoint): Partial<AppSettings> {
  return {
    remoteServer: server,
    remoteAuthorityUrl: endpointUrls(endpoint).remoteHub,
    remoteAuthIssuer: endpoint.issuer,
    // The desktop signs in with the device flow — its own client when the
    // server names one, else the built-in default.
    remoteAuthClientId: server.clients.desktop ?? undefined,
  };
}

/**
 * `axn-term://pair#<b64url {u,k,s,n}>` — a one-time pairing link issued by
 * an embedded-mode host. `u`/`a` are its addresses, `s` the secret spent
 * once here, `k` the host's full public key (pinned — no TOFU prompt),
 * `n` a display name. The shared redeem lives in session-backend
 * (`redeemPairLink`); this wrapper keeps the desktop's storage (keychain
 * refresh) and emits progress into the app log.
 */
const secureSet = (key: string, value: string | null) =>
  invoke<void>('secure_set', { key, value });

const redeemPairLinkDesktop = async (
  input: string,
  existing?: Pick<AppSettings, 'remoteServer' | 'remoteAuthorityUrl' | 'remoteDevice' | 'remoteDevices'>,
): Promise<Partial<AppSettings>> => {
  const link = parsePairLink(input);
  if (!link) throw new Error('The pairing link is malformed');
  const log = (m: string) =>
    void emit('log', { level: 'info', target: 'remote', message: `[pair] ${m}` }).catch(() => {});
  log(`redeeming against ${1 + (link.a?.length ?? 0)} addresses`);
  const paired = await redeemPairLink(link, { fetchImpl: remoteFetch, name: 'axn-term desktop' });
  log(`paired via ${paired.origin} as ${paired.deviceId} — storing refresh`);
  // Locked/absent keychain (headless Linux) must not strand the pairing —
  // keep the refresh token in memory for this process' lifetime; each
  // rotation retries the keychain write.
  await secureSet(`host-refresh-${paired.host.id}`, paired.refreshToken).catch((e) => {
    volatileDeviceRefresh.set(paired.host.id, paired.refreshToken);
    log(`keychain write failed (${e}) — refresh token kept in memory only`);
  });
  // Advertised alternates — the paired url can go dark on a network move.
  const doc = await fetchServerDiscovery(paired.origin, { fetchImpl: remoteFetch }).catch(() => null);
  const device = {
    hostId: paired.host.id,
    deviceId: paired.deviceId,
    url: paired.origin,
    name: link.n,
    spki: paired.host.spki,
    endpoints: doc?.endpoints.map((e) => e.gateway),
  };
  // A first connection also adopts the host's hub/endpoint as the publish
  // target; later pairings only extend the roster — repointing publishing
  // at the newly paired host would surprise whoever is already watching.
  const firstConnection = !existing?.remoteServer && !existing?.remoteAuthorityUrl;
  let patch: Partial<AppSettings> = {};
  if (firstConnection) {
    log('resolving endpoints');
    // Discovery still runs — the KnownServer keeps every advertised endpoint
    // so a LAN ↔ tailnet move re-resolves like any other connection.
    const resolved = doc
      ? await resolveKnownServer(knownServerFrom(paired.origin, doc), { fetchImpl: remoteFetch })
      : null;
    patch = resolved?.endpoint
      ? settingsFor(resolved.server, resolved.endpoint)
      : { remoteAuthorityUrl: `${paired.origin}/remote` };
    // Not an OIDC issuer — leaving remoteAuthIssuer set would make the
    // authority gate itself on awaitingSignIn forever: the pairing IS the
    // sign-in (refresh token already in the keychain).
    patch.remoteAuthIssuer = undefined;
    patch.remoteAuthClientId = undefined;
  }
  return {
    ...patch,
    remoteEnabled: true,
    remoteDevice: undefined,
    remoteDevices: [
      ...(existing ? pairedDevices(existing).filter((d) => d.hostId !== device.hostId) : []),
      device,
    ],
  };
};

/** Connect to a typed/pasted address: fetch discovery, pick an endpoint. */
export async function connectServer(
  input: string,
  current?: Pick<AppSettings, 'remoteServer' | 'remoteAuthorityUrl' | 'remoteDevice' | 'remoteDevices'>,
): Promise<Partial<AppSettings>> {
  if (PAIR_LINK_RE.test(input.trim())) return redeemPairLinkDesktop(input, current);
  const target = parseConnectInput(input);
  if (!target) throw new Error('Enter a server address, e.g. https://term.example.com');
  const doc = await fetchServerDiscovery(target.server, { fetchImpl: remoteFetch });
  if (!doc.features.remote) throw new Error('This server has remote access turned off');
  const resolved = await resolveKnownServer(knownServerFrom(target.server, doc), { fetchImpl: remoteFetch });
  if (!resolved.endpoint) throw new Error('Server found, but none of its addresses answer from here');
  // Paired devices stay — the OIDC server is the publish/authority axis,
  // the roster the session-host axis; sessions on a paired host still
  // resolve through their own /token.
  return { ...settingsFor(resolved.server, resolved.endpoint), remoteEnabled: true, remoteDevice: undefined };
}

/**
 * Re-resolve a known server (startup, network change). Returns the
 * settings patch when something changed — new endpoint, new endpoint list
 * — or null to leave settings alone (also when nothing answers: the
 * authority's own retry keeps going against the last endpoint).
 */
export async function refreshServer(
  current: Pick<
    AppSettings,
    'remoteServer' | 'remoteAuthorityUrl' | 'remoteAuthIssuer' | 'remoteDevice' | 'remoteDevices'
  >,
): Promise<Partial<AppSettings> | null> {
  const known = current.remoteServer;
  if (!known) return null;
  const resolved = await resolveKnownServer(known, { fetchImpl: remoteFetch });
  if (!resolved.endpoint) return null;
  const next = settingsFor(resolved.server, resolved.endpoint);
  // Paired host: the endpoint's issuer field is the host origin, not an
  // OIDC realm — re-deriving it would gate the authority on a sign-in
  // that has no flow (the refresh token IS the sign-in).
  if (pairedDevices(current).length > 0 && !current.remoteAuthIssuer) {
    next.remoteAuthIssuer = undefined;
    next.remoteAuthClientId = undefined;
  }
  const changed =
    next.remoteAuthorityUrl !== current.remoteAuthorityUrl ||
    next.remoteAuthIssuer !== current.remoteAuthIssuer ||
    JSON.stringify(resolved.server) !== JSON.stringify(known);
  return changed ? next : null;
}

/** The QR/pairing link a phone scans; null until a server is connected. */
export function pairingLink(server: KnownServer | undefined): string | null {
  if (!server) return null;
  // Every endpoint's gateway (each serves discovery directly), the one in
  // use first — the phone keeps whichever it can reach (.local names don't
  // resolve on Android or over a tailnet).
  return buildConnectLink({ ...serverAddresses(server), serverId: server.id, name: server.name });
}

/** Announce (or stop announcing) this desktop on the local network. */
export function announce(server: KnownServer | undefined, desktopId: string, enabled: boolean): void {
  const announcement =
    enabled && server
      ? { ...serverAddresses(server), serverId: server.id, desktopId }
      : null;
  void invoke('remote_announce', { announcement }).catch((e) =>
    console.warn('[remote] local-network announcement failed', e),
  );
}

/** The gateway's view of this account (sessions + denied hellos), via remote_fetch. */
export async function serverStatus(hubUrl: string, getToken: () => Promise<string | undefined>) {
  const { fetchRemoteStatus } = await import('@axn-term/session-backend/remote');
  return fetchRemoteStatus(hubUrl, await getToken(), remoteFetch);
}
