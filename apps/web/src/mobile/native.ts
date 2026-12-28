import { Capacitor, registerPlugin } from '@capacitor/core';
import { parseAnnouncement, type AnnouncedDesktop, type KnownServer } from '@axn-term/session-backend';

/** Running inside the Capacitor app (vs. a plain browser preview). */
export const isNative = Capacitor.isNativePlatform();

interface RawService {
  name: string;
  host?: string;
  port?: number;
  txt: Record<string, string>;
}

/** apps/mobile/android/…/NsdPlugin.java */
const Nsd = registerPlugin<{ discover(options: { timeoutMs: number }): Promise<{ services: RawService[] }> }>('Nsd');

/**
 * Desktops announcing `_axn-term._tcp` on this Wi-Fi (Android NsdManager
 * through the app's Nsd plugin). One entry per desktop id —
 * a desktop seen on two interfaces is still one desktop.
 */
export async function discoverDesktops(timeoutMs = 3500): Promise<AnnouncedDesktop[]> {
  if (!isNative) return [];
  const { services } = await Nsd.discover({ timeoutMs });
  const byId = new Map<string, AnnouncedDesktop>();
  const byServer = new Map<string, string>();
  for (const s of services) {
    const desktop = parseAnnouncement(s.txt, s.host);
    if (!desktop) continue;
    // Two announcers can point at the same pairing target (an older app's
    // own announcement plus its sidecar's) — the pairing redeems the
    // *server*, so a shared server URL is one list entry (later wins).
    const key = desktop.desktopId ?? `${desktop.server}|${s.name}`;
    const seen = byServer.get(desktop.server);
    if (seen && seen !== key) byId.delete(seen);
    byId.set(key, { ...desktop, name: desktop.name ?? s.name });
    byServer.set(desktop.server, key);
  }
  return [...byId.values()];
}

/** Scan a pairing QR code; null when cancelled or no camera permission. */
export async function scanPairingCode(): Promise<string | null> {
  if (!isNative) return null;
  const { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } = await import(
    '@capacitor/barcode-scanner'
  );
  // The plugin asks for the camera itself; cancelling rejects.
  const result = await CapacitorBarcodeScanner.scanBarcode({
    hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
    scanInstructions: 'Scan the code from axn-term on your computer (Remote → Connect a phone)',
  }).catch(() => null);
  return result?.ScanResult || null;
}

/* ── The servers this app is paired with ────────────────────────────── */

const SERVER_KEY = 'axn-mobile:server';

interface ServerStore {
  servers: KnownServer[];
  /** The server the app last booted onto — tried first next start. */
  lastId?: string;
}

function readServerStore(): ServerStore {
  try {
    const s = JSON.parse(localStorage.getItem(SERVER_KEY) ?? 'null') as ServerStore | null;
    return { servers: Array.isArray(s?.servers) ? s.servers : [], lastId: s?.lastId };
  } catch {
    return { servers: [] };
  }
}

function writeServerStore(store: ServerStore): void {
  try {
    localStorage.setItem(SERVER_KEY, JSON.stringify(store));
  } catch {
    // storage unavailable — pairing lasts for this run only
  }
}

/** Every paired server, most recently used first when `lastId` leads. */
export function loadServers(): KnownServer[] {
  const { servers, lastId } = readServerStore();
  return [...servers].sort((a) => (a.id === lastId ? -1 : 0));
}

/** One paired server — `id`, else the last-used one, else the first. */
export function loadServer(id?: string): KnownServer | null {
  const store = readServerStore();
  const wanted = id ?? store.lastId;
  return (
    (wanted ? store.servers.find((s) => s.id === wanted) : undefined) ?? store.servers[0] ?? null
  );
}

export function saveServer(server: KnownServer, opts?: { last?: boolean }): void {
  const store = readServerStore();
  const i = store.servers.findIndex((s) => s.id === server.id);
  if (i >= 0) store.servers[i] = server;
  else store.servers.push(server);
  // Background re-resolves refresh a server without making it the boot pick.
  if (opts?.last !== false) store.lastId = server.id;
  writeServerStore(store);
}

/** Drop one server; no argument drops them all. */
export function forgetServer(id?: string): void {
  if (id === undefined) {
    try {
      localStorage.removeItem(SERVER_KEY);
    } catch {
      // ignore
    }
    return;
  }
  const store = readServerStore();
  store.servers = store.servers.filter((s) => s.id !== id);
  if (store.lastId === id) store.lastId = store.servers[0]?.id;
  writeServerStore(store);
}

/* ── Pinned transport (native only) ─────────────────────────────────── */

/**
 * Paired embedded hosts serve TLS with a self-signed cert over their
 * pairing identity key. The WebView refuses such https/wss connections
 * (no SSL-error hook for WebSocket), so native fetches and sockets ride
 * the PinnedTransport plugin: the handshake is accepted iff the leaf
 * cert's SPKI equals the pin from the pair link.
 */
interface PinnedTransportPlugin {
  registerPin(o: { host: string; spki: string }): Promise<void>;
  unregisterPin(o: { host: string }): Promise<void>;
  fetch(o: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<{ status: number; body: string }>;
  connect(o: { id: string; url: string; protocols?: string }): Promise<void>;
  send(o: { id: string; data: string; binary?: boolean }): Promise<void>;
  close(o: { id: string; code?: number; reason?: string }): Promise<void>;
  addListener(
    event: 'ws-event',
    cb: (e: { id: string; type: string; data?: string; code?: number; reason?: string; message?: string }) => void,
  ): Promise<{ remove(): Promise<void> }>;
}
const PinnedTransport = registerPlugin<PinnedTransportPlugin>('PinnedTransport');

const registeredPins = new Map<string, Promise<void>>();

/**
 * Register `spki` (b64url) as the TLS pin for `origin`'s hostname.
 * Memoized — repeated calls join the first registration.
 */
export function ensurePinRegistered(origin: string, spki: string): Promise<void> {
  if (!isNative || !spki) return Promise.resolve();
  const host = new URL(origin).hostname.toLowerCase();
  let p = registeredPins.get(host);
  if (!p) {
    p = PinnedTransport.registerPin({ host, spki });
    registeredPins.set(host, p);
  }
  return p;
}

/** Register pins for every candidate address a pair link advertises. */
export function registerLinkPins(link: { u: string; a?: string[]; p?: string }): Promise<void> {
  if (!link.p) return Promise.resolve();
  return Promise.all(
    [link.u, ...(link.a ?? [])]
      .filter((u) => u.startsWith('https:'))
      .map((u) => ensurePinRegistered(u, link.p!)),
  ).then(() => {});
}

/** Re-register stored pins at startup — the native pin map doesn't persist. */
export async function registerStoredPins(): Promise<void> {
  if (!isNative) return;
  try {
    const s = JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as {
      remoteDevices?: { url?: string; spki?: string }[];
    };
    const devs = s.remoteDevices ?? [];
    // Pin every endpoint host of every paired server — a network switch
    // can move the device to another advertised address.
    const gateways = loadServers().flatMap((srv) => srv.endpoints.map((e) => e.gateway));
    await Promise.all(
      devs
        .filter((d) => d?.spki)
        .flatMap((d) =>
          [...(d.url ? [d.url] : []), ...gateways].map((u) => ensurePinRegistered(u, d!.spki!)),
        ),
    );
  } catch {
    // pin registration failed — https endpoints just won't resolve
  }
}

/**
 * fetchImpl replacement: https origins with a registered pin go through
 * OkHttp; everything else falls through to the WebView fetch. AbortSignal
 * is advisory — callers race a deadline around native calls anyway.
 */
export const pinnedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(url, location.href);
  if (!isNative || u.protocol !== 'https:' || !registeredPins.has(u.hostname.toLowerCase()))
    return fetch(input, init);
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => {
    headers[k] = v;
  });
  const res = await PinnedTransport.fetch({
    url,
    method: init?.method ?? 'GET',
    headers,
    body: typeof init?.body === 'string' ? init.body : undefined,
    timeoutMs: 15_000,
  });
  return new Response(res.body, { status: res.status });
};

const b64toBytes = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bytesToB64 = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

let socketSeq = 0;

/**
 * The WebSocket surface `WsBackend` needs, backed by OkHttp via
 * PinnedTransport. readyState uses the DOM constants; events are bridged
 * through the plugin's `ws-event` notifications.
 */
export class PinnedSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  binaryType = 'arraybuffer' as const;
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  private readonly id = `sock-${++socketSeq}`;
  private listener?: { remove(): Promise<void> };
  private closed = false;

  constructor(url: string, protocols?: string | string[], ready?: Promise<unknown>) {
    void PinnedTransport.addListener('ws-event', (e) => {
      if (e.id !== this.id) return;
      if (e.type === 'open') {
        this.readyState = 1;
        this.onopen?.();
      } else if (e.type === 'text') {
        this.onmessage?.({ data: e.data ?? '' });
      } else if (e.type === 'binary') {
        this.onmessage?.({ data: b64toBytes(e.data ?? '').buffer as ArrayBuffer });
      } else if (e.type === 'close') {
        this.readyState = 3;
        this.onclose?.({ code: e.code ?? 1006, reason: e.reason ?? '' });
      } else if (e.type === 'fail') {
        if (this.readyState === 0) this.onerror?.();
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: e.message ?? 'socket error' });
      }
    }).then((h) => {
      this.listener = h;
      if (this.closed) void h.remove();
    });
    const open = () =>
      void PinnedTransport.connect({
        id: this.id,
        url,
        protocols: Array.isArray(protocols) ? protocols.join(', ') : protocols,
      }).catch(() => this.onerror?.());
    // Pin registration must land before the handshake.
    if (ready) void ready.then(open, () => this.onerror?.());
    else open();
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState !== 1) return;
    const binary = typeof data !== 'string';
    const bytes = binary ? (data instanceof Uint8Array ? data : new Uint8Array(data)) : undefined;
    void PinnedTransport.send({
      id: this.id,
      data: bytes ? bytesToB64(bytes) : (data as string),
      binary,
    }).catch(() => {});
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    void PinnedTransport.close({ id: this.id, code, reason }).catch(() => {});
    void this.listener?.remove().catch(() => {});
  }
}

