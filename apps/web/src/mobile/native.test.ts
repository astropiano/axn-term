// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveKnownServer, WsBackend, type KnownServer } from '@axn-term/session-backend';

/** PinnedTransportPlugin.java, reduced: one pin per hostname, the handshake
 *  passes iff the presented key equals it. */
const native = vi.hoisted(() => ({
  pins: new Map<string, string>(),
  /** What each host:port presents now. */
  serves: new Map<string, string>(),
  body: '{}',
  sockets: new Map<string, 'connecting' | 'open' | 'closed'>(),
  listeners: new Set<(e: Record<string, unknown>) => void>(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
  registerPlugin: (name: string) =>
    name !== 'PinnedTransport'
      ? {}
      : {
          registerPin: async ({ host, spki }: { host: string; spki: string }) => void native.pins.set(host, spki),
          fetch: async ({ url }: { url: string }) => {
            const u = new URL(url);
            if (native.pins.get(u.hostname) !== native.serves.get(u.host))
              throw new Error(`pinned fetch failed: Hostname ${u.hostname} not verified`);
            return { status: 200, body: native.body };
          },
          addListener: async (_e: string, cb: (e: Record<string, unknown>) => void) => {
            native.listeners.add(cb);
            return { remove: async () => void native.listeners.delete(cb) };
          },
          connect: async ({ id }: { id: string }) => void native.sockets.set(id, 'connecting'),
          close: async ({ id }: { id: string }) => {
            if (native.sockets.has(id)) native.sockets.set(id, 'closed');
          },
          send: async () => {},
        },
}));

/** OkHttp onOpen for every connecting socket. */
const openAll = () => {
  for (const [id, s] of native.sockets)
    if (s === 'connecting') {
      native.sockets.set(id, 'open');
      for (const cb of [...native.listeners]) cb({ id, type: 'open' });
    }
};
const settle = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  native.pins.clear();
  native.serves.clear();
  native.sockets.clear();
  native.listeners.clear();
  localStorage.clear();
  vi.resetModules();
});

describe('pins', () => {
  it('a new pairing link replaces the old pin of the same address', async () => {
    const { pinnedFetch, registerLinkPins, registerStoredPins } = await import('./native');
    // Paired with this address before; the stored pin is registered at start.
    localStorage.setItem('axn-term:settings', JSON.stringify({
      remoteDevice: { hostId: 'old', url: 'https://192.168.1.5:7684', spki: 'OLD' },
    }));
    await registerStoredPins();
    // The host was reinstalled: new identity key. The user scans its new code.
    native.serves.set('192.168.1.5:7684', 'NEW');
    await registerLinkPins({ u: 'https://192.168.1.5:7684', p: 'NEW' });
    await expect(pinnedFetch('https://192.168.1.5:7684/pair', { method: 'POST', body: '{}' })).resolves.toMatchObject({ status: 200 });
  });

  it('a check of the stored pins does not undo the key of a link being redeemed', async () => {
    const { registerLinkPins, registerStoredPins } = await import('./native');
    localStorage.setItem('axn-term:settings', JSON.stringify({
      remoteDevice: { hostId: 'old', url: 'https://192.168.1.5:7684', spki: 'OLD' },
    }));
    await registerLinkPins({ u: 'https://192.168.1.5:7684', p: 'NEW' });
    await registerStoredPins(); // watchNetwork, every 20 s
    expect(native.pins.get('192.168.1.5')).toBe('NEW');
  });

  it('an earlier paired host does not make the next server unreachable', async () => {
    const { pinnedFetch, registerStoredPins, saveServer } = await import('./native');
    // Paired with a host directly, then with a server by address: pairWith
    // leaves settings.remoteDevice (and its pin) behind.
    localStorage.setItem('axn-term:settings', JSON.stringify({
      remoteDevice: { hostId: 'host-a', url: 'https://192.168.1.5:7684', spki: 'A' },
    }));
    const gateways = ['https://192.168.1.41:18092', 'https://term.example.ts.net:18092'];
    const server: KnownServer = {
      id: 'srv', name: 'srv', url: gateways[0], clients: {}, features: { remote: true, cloud: false },
      endpoints: gateways.map((gateway) => ({ label: 'x', gateway, issuer: gateway })),
      lastGateway: gateways[0],
    };
    saveServer(server);
    // The WebView stack reaches the server fine (public / user CA).
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 200 }));
    for (const g of gateways) native.serves.set(new URL(g).host, 'SERVER-CERT');
    await registerStoredPins();
    const r = await resolveKnownServer(server, { fetchImpl: pinnedFetch });
    vi.unstubAllGlobals();
    expect(r.endpoint?.gateway).toBe(gateways[0]);
  });
});

describe('PinnedSocket', () => {
  const backend = async () => {
    const { PinnedSocket } = await import('./native');
    return new WsBackend({
      url: 'wss://h:7684/ws',
      socketFactory: (u, p) => new PinnedSocket(u, p) as unknown as WebSocket,
    });
  };

  it('a session closed while its socket is connecting leaves no open native socket', async () => {
    const b = await backend();
    void b.createSession('s1', { cols: 80, rows: 24 }).catch(() => {});
    await settle();
    b.close('s1');
    await settle();
    openAll(); // the handshake finishes a moment later
    await settle();
    expect([...native.sockets.values()]).not.toContain('open');
  });

  it('a socket closed before its pin is registered never connects', async () => {
    const { PinnedSocket } = await import('./native');
    let registered = () => {};
    const socket = new PinnedSocket('wss://h:7684/ws', undefined, new Promise<void>((r) => { registered = r; }));
    const closed = vi.fn();
    socket.onclose = closed;
    socket.close();
    expect(closed).not.toHaveBeenCalled(); // like the DOM socket: not inside close()
    registered();
    await settle();
    expect(native.sockets.size).toBe(0);
    expect(closed).toHaveBeenCalledExactlyOnceWith({ code: 1000, reason: '' });
  });

  it('sockets of a reloaded page never share an id with old ones', async () => {
    const first = await import('./native');
    new first.PinnedSocket('wss://h:7684/ws');
    vi.resetModules(); // location.reload(): JS starts over, native sockets stay
    const second = await import('./native');
    new second.PinnedSocket('wss://h:7684/ws');
    await settle();
    expect(native.sockets.size).toBe(2);
  });

  it('a failed connection reports its end once and drops its native listener', async () => {
    const { PinnedSocket } = await import('./native');
    const socket = new PinnedSocket('wss://h:7684/ws');
    const events: string[] = [];
    socket.onerror = () => void events.push('error');
    socket.onclose = (e) => void events.push(`close ${e.code}`);
    await settle();
    const [id] = native.sockets.keys();
    for (const cb of [...native.listeners]) cb({ id, type: 'fail', message: 'refused' });
    socket.close();
    await settle();
    expect(events).toEqual(['error', 'close 1006']);
    expect(native.listeners.size).toBe(0);
  });

  it('a closed session leaves the channel state', async () => {
    const b = await backend();
    const created = b.createSession('s1', { cols: 80, rows: 24 });
    await settle();
    openAll();
    await created;
    expect(b.connStates()).toEqual({ open: ['s1'], connecting: [], lost: [] });
    b.close('s1');
    await settle();
    // Any later change publishes a new snapshot.
    void b.createSession('s2', { cols: 80, rows: 24 }).catch(() => {});
    await settle();
    openAll();
    await settle();
    expect(b.connStates()).toEqual({ open: ['s2'], connecting: [], lost: [] });
  });
});
