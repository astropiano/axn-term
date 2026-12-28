import {
  refreshEmbeddedToken,
  refreshTokens,
  type EmbeddedTokenSet,
  type TokenSet,
} from '@axn-term/session-backend';
import { pairedDevices } from '@axn-term/shell-ui';
import { ensurePinRegistered, loadServer, pinnedFetch } from './native';
import {
  clearSession,
  EMBEDDED_CLIENT_ID,
  saveSession,
  storedDeviceId,
  storedSession,
} from './session';

/**
 * Per-host access tokens. The auth provider covers the boot server; a
 * host the rail selects (or a `/ws` session backend for it) mints its
 * tokens here — against the refresh token its own pairing stored. An
 * embedded host rotates via its `/token` over a pinned endpoint; an
 * OIDC server refreshes against its advertised issuer.
 */

const refreshing = new Map<string, Promise<string | undefined>>();

function rosterEntry(hostId: string): { url?: string; spki?: string; endpoints?: string[] } | undefined {
  try {
    const s = JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as Parameters<
      typeof pairedDevices
    >[0];
    return pairedDevices(s).find((d) => d.hostId === hostId);
  } catch {
    return undefined;
  }
}

/** Embedded pairing — rotate over any advertised endpoint (pinned TLS). */
async function refreshEmbedded(hostId: string, tokens: TokenSet): Promise<string | undefined> {
  const dev = rosterEntry(hostId);
  const endpoints = [...(dev?.url ? [dev.url] : []), ...(dev?.endpoints ?? [])];
  if (dev?.spki)
    await Promise.all(endpoints.map((u) => ensurePinRegistered(u, dev.spki!)));
  let next: EmbeddedTokenSet | undefined;
  for (const gateway of endpoints) {
    try {
      next = await refreshEmbeddedToken(gateway, tokens.refreshToken!, { fetchImpl: pinnedFetch });
      break;
    } catch (e) {
      if ((e as { sessionEnded?: boolean }).sessionEnded) {
        // The host revoked this device — drop the dead session.
        clearSession(hostId);
        return undefined;
      }
      // Unreachable endpoint — the next advertised address may answer.
    }
  }
  if (!next) return undefined;
  saveSession(hostId, EMBEDDED_CLIENT_ID, next, storedDeviceId(hostId));
  return next.accessToken;
}

/** OIDC server — refresh against its advertised issuer. */
async function refreshOidc(
  hostId: string,
  clientId: string,
  tokens: TokenSet,
): Promise<string | undefined> {
  const server = loadServer(hostId);
  const issuer =
    server?.endpoints.find((e) => e.gateway === server.lastGateway)?.issuer ??
    server?.endpoints[0]?.issuer;
  if (!issuer) return undefined;
  try {
    const next = await refreshTokens(issuer, clientId, tokens.refreshToken!);
    saveSession(hostId, clientId, next, storedDeviceId(hostId));
    return next.accessToken;
  } catch (e) {
    if ((e as { sessionEnded?: boolean }).sessionEnded) clearSession(hostId, clientId);
    return undefined;
  }
}

/** Access token for a paired server; undefined when it has no session. */
export function updateTokenFor(hostId: string, minValidity = 30): Promise<string | undefined> {
  const stored = storedSession(hostId);
  const tokens = stored?.tokens;
  if (!stored || !tokens?.accessToken) return Promise.resolve(undefined);
  if (tokens.accessExpiresAt - Date.now() > minValidity * 1000)
    return Promise.resolve(tokens.accessToken);
  if (!tokens.refreshToken) return Promise.resolve(undefined);
  let p = refreshing.get(hostId);
  if (!p) {
    p = (
      stored.clientId === EMBEDDED_CLIENT_ID
        ? refreshEmbedded(hostId, tokens)
        : refreshOidc(hostId, stored.clientId, tokens)
    ).finally(() => refreshing.delete(hostId));
    refreshing.set(hostId, p);
  }
  return p;
}
