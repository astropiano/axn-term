// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearSession,
  EMBEDDED_CLIENT_ID,
  loadSession,
  saveSession,
  storedDeviceId,
  storedRefreshToken,
  storedServerIds,
  storedSession,
} from './session';

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, String(v));
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  clear(): void {
    this.m.clear();
  }
  get length(): number {
    return this.m.size;
  }
  key(i: number): string | null {
    return [...this.m.keys()][i] ?? null;
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: new MemStorage(),
    configurable: true,
  });
});

const tokens = (n: string) => ({
  accessToken: `at-${n}`,
  refreshToken: `rt-${n}`,
  accessExpiresAt: Date.now() + 60_000,
});

describe('session store (multi-server)', () => {
  it('holds one session per server — pairing a second host keeps the first', () => {
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a'), 'dev-a');
    saveSession('host-b', EMBEDDED_CLIENT_ID, tokens('b'), 'dev-b');
    expect(loadSession('host-a', EMBEDDED_CLIENT_ID)?.accessToken).toBe('at-a');
    expect(loadSession('host-b', EMBEDDED_CLIENT_ID)?.accessToken).toBe('at-b');
    expect(storedServerIds().sort()).toEqual(['host-a', 'host-b']);
    expect(storedDeviceId('host-a')).toBe('dev-a');
    expect(storedDeviceId('host-b')).toBe('dev-b');
  });

  it('overwrites a re-saved session for the same server', () => {
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a1'), 'dev-a');
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a2'), 'dev-a');
    expect(loadSession('host-a', EMBEDDED_CLIENT_ID)?.accessToken).toBe('at-a2');
    expect(storedServerIds()).toEqual(['host-a']);
  });

  it('keeps client slots apart on one server', () => {
    saveSession('host-a', 'embedded', tokens('emb'), 'dev-a');
    saveSession('host-a', 'web-client', tokens('oidc'));
    expect(loadSession('host-a', 'embedded')?.accessToken).toBe('at-emb');
    expect(loadSession('host-a', 'web-client')?.accessToken).toBe('at-oidc');
  });

  it('clearSession(serverId) drops only that server', () => {
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a'), 'dev-a');
    saveSession('host-b', EMBEDDED_CLIENT_ID, tokens('b'), 'dev-b');
    clearSession('host-a');
    expect(loadSession('host-a', EMBEDDED_CLIENT_ID)).toBeNull();
    expect(loadSession('host-b', EMBEDDED_CLIENT_ID)?.accessToken).toBe('at-b');
  });

  it('clearSession() drops everything', () => {
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a'));
    saveSession('host-b', EMBEDDED_CLIENT_ID, tokens('b'));
    clearSession();
    expect(storedServerIds()).toEqual([]);
  });

  it('storedSession / storedRefreshToken read the entry for one server', () => {
    saveSession('host-a', EMBEDDED_CLIENT_ID, tokens('a'), 'dev-a');
    expect(storedSession('host-a')).toMatchObject({
      clientId: EMBEDDED_CLIENT_ID,
      deviceId: 'dev-a',
    });
    expect(storedRefreshToken('host-a')).toEqual({
      clientId: EMBEDDED_CLIENT_ID,
      refreshToken: 'rt-a',
    });
    expect(storedSession('host-b')).toBeNull();
  });
});
