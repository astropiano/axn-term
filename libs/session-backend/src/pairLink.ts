/**
 * Client side of embedded-host pairing — `axn-term://pair#<b64url>` links
 * minted by an AxnTerm.Host `/pair-issue`. The link carries the host's
 * addresses, its full public key (TOFU pin — no prompt), a one-time
 * secret, and a display name. Redeeming yields a device id + refresh
 * token; refresh rotation then rides `/token`.
 */

export interface PairLink {
  /** Primary host address (the issuer's pick, usually LAN). */
  u: string;
  /** Alternate addresses (tailnet, other interfaces, loopback last). */
  a?: string[];
  /** One-time pairing secret — spent by whichever redeem reaches first. */
  s: string;
  /** Host public key, base64url uncompressed P-256 — the TOFU pin. */
  k: string;
  /** Host SPKI DER, base64url — the TLS pin (the cert wraps `k`'s key). */
  p?: string;
  /** Display name. */
  n?: string;
}

export const PAIR_LINK_RE = /^axn-term:\/\/pair#(.+)$/;

/** Null for anything that isn't a well-formed pair link. */
export function parsePairLink(input: string): PairLink | null {
  const m = PAIR_LINK_RE.exec(input.trim());
  if (!m) return null;
  try {
    const json = JSON.parse(
      decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')))),
    ) as { u?: string; a?: string[]; s?: string; k?: string; p?: string; n?: string };
    // Without k there is no TOFU pin — such a link can never redeem.
    if (!json.u || !json.s || !json.k) return null;
    return { u: json.u, a: json.a, s: json.s, k: json.k, p: json.p, n: json.n };
  } catch {
    return null;
  }
}

export interface PairedDevice {
  /** Host origin that answered and proved the pin — the address to keep. */
  origin: string;
  deviceId: string;
  refreshToken: string;
  accessToken: string;
  expiresIn: number;
  host: { id: string; publicKey: string; fingerprint: string; spki?: string };
}

const b64urlDecode = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/**
 * TOFU pin check (like SSH known_hosts): the link carries the host's full
 * public key — a server that redeemed the pairing must prove it holds the
 * private half, which the signed access token does for free.
 */
export const verifyEs256 = async (jwt: string, publicKeyB64Url: string): Promise<boolean> => {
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

const INSTALL_ID_KEY = 'axn-term:install-id';

/**
 * This install's stable device identity — the industry-standard install
 * id (UUID generated once, persisted per install). Pairing sends it as
 * `device` so a host dedupes re-pairings of the same physical device
 * onto one roster entry instead of stacking "axn-term android" rows.
 * Web + Capacitor share localStorage; the desktop stores it in
 * config.yaml instead (see remoteServer redeemPairLinkDesktop).
 */
export function loadInstallId(): string {
  try {
    const existing = localStorage.getItem(INSTALL_ID_KEY);
    if (existing) return existing;
    const id = `ins_${crypto.randomUUID()}`;
    localStorage.setItem(INSTALL_ID_KEY, id);
    return id;
  } catch {
    // Storage blocked — per-boot id still dedupes within this session.
    return `ins_${crypto.randomUUID()}`;
  }
}

/**
 * Redeem a pair link: POST `/pair` at every advertised address in
 * parallel — the key is single-use, so whichever host legitimately holds
 * it wins the race — and accept only a response whose minted access token
 * verifies against the link's pinned key.
 */
export async function redeemPairLink(
  link: PairLink,
  {
    fetchImpl = fetch,
    name = 'axn-term client',
    device,
  }: { fetchImpl?: typeof fetch; name?: string; device?: string } = {},
): Promise<PairedDevice> {
  const candidates = [...new Set([link.u, ...(link.a ?? [])].map((x) => x.replace(/\/+$/, '')))];
  const attempts: { cand?: string; paired?: PairedDevice; error?: Error }[] = await Promise.all(
    candidates.map(async (cand) => {
      try {
        const res = await fetchImpl(`${cand}/pair`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ key: link.s, name, device }),
          signal: AbortSignal.timeout(6_000),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          return { error: new Error(body?.error ?? `pairing refused (${res.status})`) };
        }
        const json = (await res.json()) as {
          deviceId: string;
          refreshToken: string;
          accessToken: string;
          expiresIn?: number;
          expires_in?: number;
          host: PairedDevice['host'];
        };
        return {
          cand,
          paired: {
            origin: cand,
            deviceId: json.deviceId,
            refreshToken: json.refreshToken,
            accessToken: json.accessToken,
            expiresIn: json.expiresIn ?? json.expires_in ?? 300,
            host: json.host,
          },
        };
      } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
      }
    }),
  );
  // First response that PROVES the pinned key — an answering server that
  // can't sign with it is not the host this link was issued for.
  for (const t of attempts) {
    if (t.paired && t.paired.host.publicKey === link.k && (await verifyEs256(t.paired.accessToken, link.k))) {
      // The pin comes from the link (TOFU), never the answering server.
      if (link.p) t.paired.host.spki = link.p;
      return t.paired;
    }
  }
  const failure = attempts.find((t) => t.error)?.error;
  const answered = attempts.some((t) => t.paired);
  throw answered
    ? new Error('not the host this link was issued for — key mismatch')
    : (failure ?? new Error('none of the host addresses answer from here'));
}

export interface EmbeddedTokenSet {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
}

/** Rotate a device refresh token against the host's `/token` endpoint. */
export async function refreshEmbeddedToken(
  gateway: string,
  refreshToken: string,
  { fetchImpl = fetch, now = Date.now() }: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<EmbeddedTokenSet> {
  const res = await fetchImpl(`${gateway.replace(/\/+$/, '')}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || typeof body.access_token !== 'string') {
    const err = new Error(body.error ?? `token refresh failed (${res.status})`);
    (err as Error & { sessionEnded?: boolean }).sessionEnded = res.status === 401;
    throw err;
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? refreshToken,
    accessExpiresAt: now + (body.expires_in ?? 300) * 1000,
  };
}
