import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import {
  buildConnectLink,
  endpointUrls,
  fetchServerDiscovery,
  knownServerFrom,
  parseConnectInput,
  resolveKnownServer,
  serverAddresses,
  type DiscoveryEndpoint,
  type KnownServer,
} from '@axn-term/session-backend';
import type { AppSettings } from '@axn-term/shell-ui';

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
 * an embedded-mode host. `u` is the endpoint, `s` the secret spent once
 * here, `k` the host's full public key (pinned — no TOFU prompt), `n` a
 * display name. Redeeming yields a device id + refresh token; the refresh
 * lives in the keychain and the JWT path runs through remoteAuth's
 * embedded branch.
 */
const PAIR_RE = /^axn-term:\/\/pair#(.+)$/;

const decodePairLink = (link: string): { u: string; a?: string[]; s: string; k: string; n?: string } => {
  const m = PAIR_RE.exec(link.trim());
  if (!m) throw new Error('not a pairing link');
  try {
    const json = JSON.parse(
      decodeURIComponent(
        escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))),
      ),
    ) as { u?: string; a?: string[]; s?: string; k?: string; n?: string };
    if (!json.u || !json.s) throw new Error();
    return { u: json.u, a: json.a, s: json.s, k: json.k ?? '', n: json.n };
  } catch {
    throw new Error('The pairing link is malformed');
  }
};

const b64urlDecode = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/**
 * TOFU pin check (like SSH known_hosts): the link carries the host's full
 * public key — a server that redeemed the pairing must prove it holds the
 * private half, which the signed access token does for free.
 */
const verifyEs256 = async (jwt: string, publicKeyB64Url: string): Promise<boolean> => {
  try {
    const [h, p, sig] = jwt.split('.');
    if (!h || !p || !sig) return false;
    const key = await crypto.subtle.importKey(
      'raw',
      b64urlDecode(publicKeyB64Url).buffer as ArrayBuffer,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      b64urlDecode(sig).buffer as ArrayBuffer,
      new TextEncoder().encode(`${h}.${p}`),
    );
  } catch {
    return false;
  }
};

const secureSet = (key: string, value: string | null) =>
  invoke<void>('secure_set', { key, value });

const redeemPairLink = async (input: string): Promise<Partial<AppSettings>> => {
  const { u, a, s, k, n } = decodePairLink(input);
  // Every advertised address — the link was minted on the host's view of
  // its interfaces; only some are reachable from here (LAN vs tailnet).
  // All are tried in parallel: the key is single-use, so whichever host
  // legitimately holds it wins the race regardless of order.
  const candidates = [...new Set([u, ...(a ?? [])].map((x) => x.replace(/\/+$/, '')))];
  type Paired = {
    deviceId: string;
    refreshToken: string;
    accessToken: string;
    host: { id: string; publicKey: string; fingerprint: string };
  };
  const log = (m: string) =>
    void emit('log', { level: 'info', target: 'remote', message: `[pair] ${m}` }).catch(() => {});
  log(`redeeming against ${candidates.length} addresses`);
  const attempts: { cand?: string; paired?: Paired; error?: Error }[] = await Promise.all(
    candidates.map(async (cand) => {
      try {
        const res = await remoteFetch(`${cand}/pair`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: s, name: 'axn-term desktop' }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          return { error: new Error(body?.error ?? `pairing refused (${res.status})`) };
        }
        return { cand, paired: (await res.json()) as Paired };
      } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
      }
    }),
  );
  log(`attempts settled: ${attempts.map((t) => (t.paired ? `ok:${t.cand}` : `err:${t.error?.message.slice(0, 40)}`)).join(' | ')}`);
  // First response that PROVES the pinned key — an answering server that
  // can't sign with it is not the host this link was issued for.
  let origin: string | null = null;
  let paired: Paired | null = null;
  for (const t of attempts) {
    if (t.paired && t.paired.host.publicKey === k && (await verifyEs256(t.paired.accessToken, k))) {
      paired = t.paired;
      origin = t.cand!;
      break;
    }
  }
  if (!paired || !origin) {
    const failure = attempts.find((t) => t.error)?.error;
    const answered = attempts.some((t) => t.paired);
    throw answered
      ? new Error('not the host this link was issued for — key mismatch')
      : (failure ?? new Error('none of the host addresses answer from here'));
  }
  log(`paired via ${origin} as ${paired.deviceId} — storing refresh`);
  await secureSet(`host-refresh-${paired.host.id}`, paired.refreshToken).catch((e) => log(`secureSet failed: ${e}`));
  log('resolving endpoints');
  // Discovery still runs — the KnownServer keeps every advertised endpoint
  // so a LAN ↔ tailnet move re-resolves like any other connection.
  const doc = await fetchServerDiscovery(origin, { fetchImpl: remoteFetch });
  const resolved = await resolveKnownServer(knownServerFrom(origin, doc), { fetchImpl: remoteFetch });
  const patch: Partial<AppSettings> = resolved.endpoint
    ? settingsFor(resolved.server, resolved.endpoint)
    : { remoteAuthorityUrl: `${origin}/remote` };
  return {
    ...patch,
    remoteEnabled: true,
    // Not an OIDC issuer — leaving remoteAuthIssuer set would make the
    // authority gate itself on awaitingSignIn forever: the pairing IS the
    // sign-in (refresh token already in the keychain).
    remoteAuthIssuer: undefined,
    remoteAuthClientId: undefined,
    remoteDevice: { hostId: paired.host.id, deviceId: paired.deviceId, url: origin, name: n },
  };
};

/** Connect to a typed/pasted address: fetch discovery, pick an endpoint. */
export async function connectServer(input: string): Promise<Partial<AppSettings>> {
  if (PAIR_RE.test(input.trim())) return redeemPairLink(input);
  const target = parseConnectInput(input);
  if (!target) throw new Error('Enter a server address, e.g. https://term.example.com');
  const doc = await fetchServerDiscovery(target.server, { fetchImpl: remoteFetch });
  if (!doc.features.remote) throw new Error('This server has remote access turned off');
  const resolved = await resolveKnownServer(knownServerFrom(target.server, doc), { fetchImpl: remoteFetch });
  if (!resolved.endpoint) throw new Error('Server found, but none of its addresses answer from here');
  // Switching to an OIDC server ends the embedded pairing — otherwise the
  // device-refresh path would fire /token against a server that has none.
  return { ...settingsFor(resolved.server, resolved.endpoint), remoteEnabled: true, remoteDevice: undefined };
}

/**
 * Re-resolve a known server (startup, network change). Returns the
 * settings patch when something changed — new endpoint, new endpoint list
 * — or null to leave settings alone (also when nothing answers: the
 * authority's own retry keeps going against the last endpoint).
 */
export async function refreshServer(
  current: Pick<AppSettings, 'remoteServer' | 'remoteAuthorityUrl' | 'remoteAuthIssuer' | 'remoteDevice'>,
): Promise<Partial<AppSettings> | null> {
  const known = current.remoteServer;
  if (!known) return null;
  const resolved = await resolveKnownServer(known, { fetchImpl: remoteFetch });
  if (!resolved.endpoint) return null;
  const next = settingsFor(resolved.server, resolved.endpoint);
  // Paired host: the endpoint's issuer field is the host origin, not an
  // OIDC realm — re-deriving it would gate the authority on a sign-in
  // that has no flow (the refresh token IS the sign-in).
  if (current.remoteDevice) {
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
