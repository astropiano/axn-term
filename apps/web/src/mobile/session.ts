import type { TokenSet } from '@axn-term/session-backend';

/**
 * The app's sign-ins (device-flow/pairing token sets) in its one private
 * storage — the same for every network, so LAN and tailnet are one
 * session and each desktop sees one device. Keyed by server id: pairing
 * another server never reuses or clobbers these tokens.
 */

const KEY = 'axn-mobile:session';

/** clientId slot for embedded-host sessions — there is no OAuth client. */
export const EMBEDDED_CLIENT_ID = 'embedded';

interface Stored {
  serverId: string;
  clientId: string;
  tokens: TokenSet;
  /** Embedded pairing: which device the host knows this install as. */
  deviceId?: string;
}

interface Store {
  sessions: Stored[];
}

function readStore(): Store {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Store | null;
    return { sessions: Array.isArray(s?.sessions) ? s.sessions : [] };
  } catch {
    return { sessions: [] };
  }
}

function writeStore(store: Store): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    // storage unavailable — the sign-in lasts for this run only
  }
}

export function loadSession(serverId: string, clientId: string): TokenSet | null {
  const s = readStore().sessions.find(
    (x) => x.serverId === serverId && x.clientId === clientId && x.tokens?.accessToken,
  );
  return s?.tokens ?? null;
}

export function saveSession(
  serverId: string,
  clientId: string,
  tokens: TokenSet,
  deviceId?: string,
): void {
  const store = readStore();
  const entry = store.sessions.find((x) => x.serverId === serverId && x.clientId === clientId);
  if (entry) {
    entry.tokens = tokens;
    if (deviceId) entry.deviceId = deviceId;
  } else {
    store.sessions.push({ serverId, clientId, tokens, deviceId });
  }
  writeStore(store);
}

/** Server ids this install holds sessions for (boot picks among them). */
export function storedServerIds(): string[] {
  return readStore().sessions.map((s) => s.serverId);
}

/** A server's stored session entry — client slot, tokens, device id. */
export function storedSession(
  serverId: string,
): { clientId: string; tokens: TokenSet; deviceId?: string } | null {
  return readStore().sessions.find((s) => s.serverId === serverId) ?? null;
}

/** Embedded pairing: which device a server's stored session belongs to. */
export function storedDeviceId(serverId?: string): string | undefined {
  return readStore().sessions.find((s) => !serverId || s.serverId === serverId)?.deviceId;
}

/** Drop one server's sessions (optionally one client slot); no argument clears them all. */
export function clearSession(serverId?: string, clientId?: string): void {
  if (serverId === undefined) {
    try {
      localStorage.removeItem(KEY);
    } catch {
      // ignore
    }
    return;
  }
  const store = readStore();
  store.sessions = store.sessions.filter(
    (s) => s.serverId !== serverId || (clientId !== undefined && s.clientId !== clientId),
  );
  writeStore(store);
}

/** Refresh token of a server's stored session (for revoking on unpair). */
export function storedRefreshToken(serverId?: string): { clientId: string; refreshToken?: string } | null {
  const s = readStore().sessions.find((x) => !serverId || x.serverId === serverId);
  return s ? { clientId: s.clientId, refreshToken: s.tokens.refreshToken } : null;
}
