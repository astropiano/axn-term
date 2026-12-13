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
import {
  pairedDevices,
  settingsFromYaml,
  settingsToYaml,
  type AppSettings,
} from '@axn-term/shell-ui';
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
  existing?: Pick<AppSettings, 'remoteServer' | 'remoteAuthorityUrl' | 'remoteDevice' | 'remoteDevices' | 'installId'>,
): Promise<Partial<AppSettings>> => {
  const link = parsePairLink(input);
  if (!link) throw new Error('The pairing link is malformed');
  const log = (m: string) =>
    void emit('log', { level: 'info', target: 'remote', message: `[pair] ${m}` }).catch(() => {});
  log(`redeeming against ${1 + (link.a?.length ?? 0)} addresses`);
  // The install id is this machine's stable pairing identity — minted
  // once into config.yaml so re-pairing dedupes onto one roster entry.
  const installId = existing?.installId ?? `ins_${crypto.randomUUID()}`;
  const paired = await redeemPairLink(link, {
    fetchImpl: remoteFetch,
    name: 'axn-term desktop',
    device: installId,
  });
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
    installId,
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
  // The own-sidecar axis is pinned to loopback (ensureSidecarPublish):
  // a LAN endpoint reaches the same hub but the webview refuses ws:// to
  // a non-loopback private address — repointing kills publish every tick.
  if (pairedDevices(current).some((d) => d.self && d.hostId === known.id)) {
    next.remoteAuthorityUrl = current.remoteAuthorityUrl;
  }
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

type SidecarHost = Pick<
  NonNullable<import('@axn-term/shell-ui').ShellPlatform['host']>,
  'status' | 'issuePairLink'
>;
type YamlStore = {
  load(): Promise<string | null>;
  save(yaml: string): Promise<unknown>;
};

const loadYamlSettings = async (configStore: YamlStore): Promise<Partial<AppSettings>> => {
  const yaml = await configStore.load().catch(() => null);
  return yaml ? (settingsFromYaml(yaml) ?? {}) : {};
};

const saveYamlSettings = (configStore: YamlStore, cur: Partial<AppSettings>, patch: Partial<AppSettings>) =>
  configStore.save(settingsToYaml({ ...cur, ...patch } as AppSettings));

/**
 * host:port of a URL, scheme-normalized — the persisted axis is a ws(s)
 * hub URL while roster endpoints are http(s), and both address the same
 * sidecar, so origin's scheme-strict comparison never matches.
 */
const urlHostKey = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url.replace(/^ws/, 'http')).host;
  } catch {
    return undefined;
  }
};

/**
 * Does `url` point at this device's own sidecar? The self-pairing that
 * "publish while hosting" makes is flagged `self` in the roster — an
 * axis URL matching one of its endpoints is only meaningful while the
 * sidecar runs.
 */
export function isSelfAxis(
  settings: Pick<AppSettings, 'remoteDevice' | 'remoteDevices'>,
  url: string | undefined,
): boolean {
  const axis = urlHostKey(url);
  if (!axis) return false;
  const self = pairedDevices(settings).find((d) => d.self);
  if (!self) return false;
  return [self.url, ...(self.endpoints ?? [])].map(urlHostKey).includes(axis);
}

/**
 * Publishing is part of hosting: a running sidecar gets this desktop's
 * model published on its /remote hub, so paired devices mirror (same
 * workspaces, same sessions) instead of opening /ws shells invisible
 * here. A configured publish axis (a connected server) wins — nothing
 * repoints it. Idempotent: a roster entry matching the sidecar's
 * discovery id is an existing self-pairing and only re-points the axis.
 */
let ensureInflight: Promise<void> | undefined;

export function ensureSidecarPublish(
  host: SidecarHost,
  configStore: YamlStore,
  probeAuth?: (hostId: string) => Promise<unknown>,
): Promise<void> {
  // The host.start wrapper and the autostart effect can call this
  // concurrently — without sharing the run, both load config before
  // either saves and mint a self-pair each (orphan devices on the host).
  ensureInflight ??= ensureSidecarPublishInner(host, configStore, probeAuth).finally(() => {
    ensureInflight = undefined;
  });
  return ensureInflight;
}

async function ensureSidecarPublishInner(
  host: SidecarHost,
  configStore: YamlStore,
  probeAuth?: (hostId: string) => Promise<unknown>,
): Promise<void> {
  const status = await host.status().catch(() => null);
  if (!status || status.state !== 'running' || !status.url) return;
  const cur = await loadYamlSettings(configStore);
  const doc = await fetchServerDiscovery(status.url, { fetchImpl: remoteFetch }).catch(() => null);
  const self = doc?.id ? pairedDevices(cur).find((d) => d.hostId === doc.id) : undefined;
  const docGateways = (doc?.endpoints ?? []).map((e) => e.gateway);
  const docHosts = new Set(
    docGateways.map(urlHostKey).filter((o): o is string => Boolean(o)),
  );
  const selfHosts = new Set(
    (self ? [self.url, ...(self.endpoints ?? [])] : [])
      .map(urlHostKey)
      .filter((o): o is string => Boolean(o)),
  );
  const axisHost = urlHostKey(cur.remoteAuthorityUrl);
  // The axis belongs to this sidecar when it matches the live discovery
  // doc or a stale self endpoint — the matching hostId already proves
  // ownership, so a restart on a new port repoints rather than "protects"
  // a dead address.
  const axisIsSelf = Boolean(axisHost && (selfHosts.has(axisHost) || docHosts.has(axisHost)));
  const serverIsSelf = Boolean(doc?.id && cur.remoteServer?.id === doc.id);
  // A publish axis that isn't this sidecar's wins — never repoint it.
  if (cur.remoteEnabled === false || (cur.remoteAuthorityUrl && !axisIsSelf) || (cur.remoteServer && !serverIsSelf))
    return;
  if (self) {
    // Self-pairing exists — normalize every self-facing entry from the
    // live doc (axis, roster endpoints, the adopted "server" the pairing
    // QR is built from). Write only on a real diff — a no-change save
    // re-triggers the config watch and the authority reconnect loop.
    // Normalize FIRST so the credential probe below posts the refresh to
    // the live endpoint, not a stale port.
    const axisUrl = `${status.url}/remote`;
    const devices = (cur.remoteDevices ?? []).map((d) =>
      d.hostId === self.hostId ? { ...d, url: status.url!, endpoints: docGateways } : d,
    );
    const server = serverIsSelf && doc ? knownServerFrom(status.url!, doc) : cur.remoteServer;
    const changed =
      cur.remoteEnabled !== true ||
      cur.remoteAuthorityUrl !== axisUrl ||
      JSON.stringify(devices) !== JSON.stringify(cur.remoteDevices) ||
      JSON.stringify(server) !== JSON.stringify(cur.remoteServer);
    if (changed) {
      await saveYamlSettings(configStore, cur, {
        remoteEnabled: true,
        remoteAuthorityUrl: axisUrl,
        remoteAuthIssuer: undefined,
        remoteAuthClientId: undefined,
        remoteDevices: devices,
        remoteServer: server,
      });
    }
    // The roster entry is only as good as its credential: a rebuilt
    // devices.json or a cleared keychain leaves the pairing dead and the
    // hello rejects 'forbidden' forever. A denied refresh drops through
    // to a fresh self-pair (the redeem dedupes by hostId).
    const alive =
      !probeAuth || (await probeAuth(self.hostId).then(Boolean).catch(() => false));
    if (alive) return;
  }
  // Mint + redeem a one-time link exactly like a phone would — but
  // rewritten onto the loopback http endpoint: the self connection needs
  // no TLS (same machine) and the authority's ws:// to 127.0.0.1 hits no
  // webview certificate checks. The roster entry is flagged `self` so it
  // stays out of the paired-host UI.
  const issue = await host.issuePairLink();
  const link = parsePairLink(issue.link);
  if (!link) throw new Error('self pair link malformed');
  const payload = JSON.stringify({ ...link, u: status.url, a: undefined, p: undefined });
  const b64 = btoa(unescape(encodeURIComponent(payload))).replace(/\+/g, '-').replace(/\//g, '_');
  const loopback = `axn-term://pair#${b64}`;
  const patch = await connectServer(loopback, cur);
  const devices = patch.remoteDevices?.map((d) =>
    doc?.id && d.hostId === doc.id ? { ...d, self: true } : d,
  );
  await saveYamlSettings(configStore, cur, {
    ...patch,
    remoteEnabled: true,
    // redeemPairLinkDesktop only supplies an axis on a FIRST connection —
    // repairing a dead self-pair would otherwise keep the stale (dead)
    // axis it came to replace. Pin it, and the adopted server, to live.
    remoteAuthorityUrl: `${status.url}/remote`,
    remoteServer: doc ? knownServerFrom(status.url, doc) : patch.remoteServer,
    remoteDevices: devices ?? patch.remoteDevices,
  });
}

/**
 * Stopping the sidecar also unpublishes — but only an axis that points
 * at this sidecar (a roster device matched by discovery id plus origin).
 * A connected server's publish URL or another host's stays untouched.
 * Call while the sidecar still answers.
 */
export async function clearSidecarPublish(host: Pick<SidecarHost, 'status'>, configStore: YamlStore): Promise<void> {
  const status = await host.status().catch(() => null);
  if (!status || status.state !== 'running' || !status.url) return;
  const cur = await loadYamlSettings(configStore);
  if (!cur.remoteAuthorityUrl) return;
  const doc = await fetchServerDiscovery(status.url, { fetchImpl: remoteFetch }).catch(() => null);
  const self = doc?.id ? pairedDevices(cur).find((d) => d.hostId === doc.id) : undefined;
  if (!self) return;
  const axisOrigin = urlHostKey(cur.remoteAuthorityUrl);
  const selfOrigins = new Set(
    [self.url, ...(self.endpoints ?? [])].map(urlHostKey).filter((o): o is string => Boolean(o)),
  );
  if (!axisOrigin || !selfOrigins.has(axisOrigin)) return;
  await saveYamlSettings(configStore, cur, {
    remoteAuthorityUrl: undefined,
    // The sidecar adopted as "connected server" goes too — it dies with
    // the sidecar; a real OIDC server's id never matches the host's.
    remoteServer: cur.remoteServer?.id === doc?.id ? undefined : cur.remoteServer,
  });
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
