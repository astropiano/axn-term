import {
  fetchServerDiscovery,
  knownServerFrom,
  loadInstallId,
  parsePairLink,
  redeemPairLink,
  resolveKnownServer,
  targetAddresses,
  type ConnectTarget,
  type KnownServer,
} from '@axn-term/session-backend';
import { EMBEDDED_CLIENT_ID, saveSession } from './session';
import { pinnedFetch, registerLinkPins } from './native';

/**
 * Pair with a server from a typed address, a scanned code or a desktop
 * found on the Wi-Fi. A scanned/announced server id must match what the
 * address serves — otherwise the address now belongs to someone else.
 */
export async function pairWith(target: ConnectTarget): Promise<KnownServer> {
  // Try every address at once; the first that answers with this server's
  // document wins (a `.local` name or LAN IP fails fast off the LAN).
  const addresses = targetAddresses(target);
  const attempts = addresses.map(async (address) => {
    const doc = await fetchServerDiscovery(address);
    if (target.serverId && doc.id !== target.serverId) throw new Error('other server');
    return { address, doc };
  });
  const found = await Promise.any(attempts).catch(() => null);
  if (!found) {
    const firstError = await attempts[0].then(() => null, (e: unknown) => e);
    throw new Error(explainFetchError(addresses.join(', '), firstError));
  }
  const { address, doc } = found;
  if (!doc.features.remote) throw new Error('This server has remote access turned off.');
  const resolved = await resolveKnownServer(knownServerFrom(address, doc));
  if (!resolved.endpoint)
    throw new Error(`Found ${doc.name}, but none of its addresses answer from this network.`);
  return resolved.server;
}

/**
 * Embedded-host pairing — an `axn-term://pair#` link minted by "Share this
 * device". No OIDC sign-in: redeeming the one-time key returns this
 * install's device id + refresh token, which rides `/token` afterwards.
 * Returns the server like `pairWith`; the tokens are already stored.
 */
export async function pairEmbedded(input: string, deviceName: string): Promise<KnownServer> {
  const link = parsePairLink(input);
  if (!link) throw new Error('Not a pairing link — scan the QR from Remote → Share this device.');
  // Links from TLS-capable hosts carry the SPKI pin — register it for
  // every advertised https address before redeeming (no-op off native).
  await registerLinkPins(link);
  const paired = await redeemPairLink(link, {
    fetchImpl: pinnedFetch,
    name: deviceName,
    device: loadInstallId(),
  });
  const doc = await fetchServerDiscovery(paired.origin, { fetchImpl: pinnedFetch });
  if (doc.id !== paired.host.id) throw new Error('the answering server is not the host this link was issued for');
  const resolved = await resolveKnownServer(knownServerFrom(paired.origin, doc), { fetchImpl: pinnedFetch });
  if (!resolved.endpoint)
    throw new Error(`Paired with ${doc.name}, but none of its addresses answer from this network.`);
  saveSession(
    doc.id,
    EMBEDDED_CLIENT_ID,
    {
      accessToken: paired.accessToken,
      refreshToken: paired.refreshToken,
      accessExpiresAt: Date.now() + paired.expiresIn * 1000,
    },
    paired.deviceId,
  );
  seedRemoteDevice(paired, doc.name);
  return resolved.server;
}

/**
 * The rail's "Hosts" card reads `settings.remoteDevice` from the shared
 * settings blob — on web that's localStorage, not config.yaml, so the
 * pairing seeds it here. Forgetting goes through sign-out → Change
 * server, which unpairs properly (session + server storage).
 */
function seedRemoteDevice(
  paired: { origin: string; deviceId: string; host: { id: string; spki?: string } },
  hostName: string,
): void {
  try {
    const KEY = 'axn-term:settings';
    const settings = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    settings.remoteEnabled = true;
    settings.remoteDevice = {
      hostId: paired.host.id,
      deviceId: paired.deviceId,
      url: paired.origin,
      name: hostName,
      spki: paired.host.spki,
    };
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // cosmetic only — the card just won't render
  }
}

/**
 * A WebView fetch failure carries no reason; on a LAN the usual one is a
 * self-signed certificate the phone doesn't trust yet.
 */
export function explainFetchError(server: string, e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/not an axn-term server|HTTP \d+/.test(msg)) return `${server} is not an axn-term server (${msg}).`;
  return (
    `Couldn't reach ${server}. Check that the phone is on the same network. ` +
    `If the server uses its own (self-signed) certificate, install that certificate on this phone ` +
    `under Settings → Security → Install certificate — or connect over Tailscale.`
  );
}
