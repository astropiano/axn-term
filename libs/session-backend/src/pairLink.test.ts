import { describe, expect, it } from 'vitest';
import { parsePairLink, redeemPairLink, refreshEmbeddedToken } from './pairLink';

const b64url = (b: ArrayBuffer | Uint8Array): string => {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
};

const makeLink = (o: Record<string, unknown>): string =>
  `axn-term://pair#${b64url(new TextEncoder().encode(JSON.stringify(o)))}`;

async function mintHostKey(): Promise<{
  publicKeyB64Url: string;
  sign: (claims: Record<string, unknown>) => Promise<string>;
}> {
  const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const raw = await crypto.subtle.exportKey('raw', key.publicKey);
  const sign = async (claims: Record<string, unknown>) => {
    const h = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', typ: 'JWT' })));
    const p = b64url(new TextEncoder().encode(JSON.stringify(claims)));
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key.privateKey,
      new TextEncoder().encode(`${h}.${p}`),
    );
    return `${h}.${p}.${b64url(sig)}`;
  };
  return { publicKeyB64Url: b64url(raw), sign };
}

const okBody = async (host: { publicKeyB64Url: string; sign: (c: Record<string, unknown>) => Promise<string> }) => ({
  deviceId: 'dev-1',
  refreshToken: 'rt-1',
  accessToken: await host.sign({ sub: 'dev-1' }),
  expiresIn: 300,
  host: { id: 'host-1', publicKey: host.publicKeyB64Url, fingerprint: 'fp' },
});

describe('parsePairLink', () => {
  it('parses a well-formed link', () => {
    const link = parsePairLink(
      makeLink({ u: 'https://h:7684', a: ['http://h:7683'], s: 'sec', k: 'key', p: 'spki', n: 'box' }),
    );
    expect(link).toEqual({
      u: 'https://h:7684',
      a: ['http://h:7683'],
      s: 'sec',
      k: 'key',
      p: 'spki',
      n: 'box',
    });
  });

  it('rejects a link without the pinned key', () => {
    expect(parsePairLink(makeLink({ u: 'http://h:7683', s: 'sec' }))).toBeNull();
  });

  it.each([
    'https://example.com/pair#x',
    'axn-term://pair#not-valid-b64!!!',
    `axn-term://pair#${b64url(new TextEncoder().encode('{"u":1'))}`,
    'axn-term://pair',
    '',
  ])('rejects %s', (input) => {
    expect(parsePairLink(input)).toBeNull();
  });
});

describe('redeemPairLink', () => {
  it('keeps the answering origin and the link pin', async () => {
    const host = await mintHostKey();
    const body = await okBody(host);
    const fetches: string[] = [];
    const paired = await redeemPairLink(
      {
        u: 'https://h:7684',
        a: ['http://h:7683'],
        s: 'sec',
        k: host.publicKeyB64Url,
        p: 'spki-abc',
      },
      {
        fetchImpl: (async (url: string) => {
          fetches.push(url);
          return new Response(JSON.stringify(body), { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(paired.origin).toBe('https://h:7684');
    expect(paired.host.spki).toBe('spki-abc');
    expect(fetches.sort()).toEqual(['http://h:7683/pair', 'https://h:7684/pair']);
  });

  it('falls back to an alternate address', async () => {
    const host = await mintHostKey();
    const body = await okBody(host);
    const paired = await redeemPairLink(
      { u: 'https://down:7684', a: ['https://up:7684'], s: 'sec', k: host.publicKeyB64Url },
      {
        fetchImpl: (async (url: string) =>
          url.includes('down')
            ? Promise.reject(new Error('unreachable'))
            : new Response(JSON.stringify(body), { status: 200 })) as typeof fetch,
      },
    );
    expect(paired.origin).toBe('https://up:7684');
  });

  it('rejects a responder that cannot prove the pinned key', async () => {
    const linkKey = await mintHostKey();
    const other = await okBody(await mintHostKey()); // wrong publicKey
    await expect(
      redeemPairLink(
        { u: 'https://h:7684', s: 'sec', k: linkKey.publicKeyB64Url },
        { fetchImpl: (async () => new Response(JSON.stringify(other), { status: 200 })) as typeof fetch },
      ),
    ).rejects.toThrow('key mismatch');
  });

  it('rejects a responder signing with a different key', async () => {
    const linkKey = await mintHostKey();
    // Correct publicKey field, but the JWT is signed by a different key.
    const other = await mintHostKey();
    const body = {
      deviceId: 'd',
      refreshToken: 'r',
      accessToken: await other.sign({ sub: 'd' }),
      host: { id: 'h', publicKey: linkKey.publicKeyB64Url, fingerprint: 'f' },
    };
    await expect(
      redeemPairLink(
        { u: 'https://h:7684', s: 'sec', k: linkKey.publicKeyB64Url },
        { fetchImpl: (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch },
      ),
    ).rejects.toThrow('key mismatch');
  });
});

describe('refreshEmbeddedToken', () => {
  it('maps a 401 to sessionEnded', async () => {
    await expect(
      refreshEmbeddedToken('https://h:7684', 'rt', {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: 'revoked' }), { status: 401 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ sessionEnded: true });
  });

  it('returns rotated tokens', async () => {
    const set = await refreshEmbeddedToken('https://h:7684/', 'rt-old', {
      now: 1000,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ access_token: 'a', refresh_token: 'rt-new', expires_in: 60 }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(set).toEqual({ accessToken: 'a', refreshToken: 'rt-new', accessExpiresAt: 61_000 });
  });
});
