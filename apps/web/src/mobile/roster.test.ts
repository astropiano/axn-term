// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { seedRosterEntry } from './roster';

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

const read = () =>
  JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as {
    remoteEnabled?: boolean;
    remoteDevices?: { hostId: string; url: string }[];
  };

beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: new MemStorage(),
    configurable: true,
  });
});

describe('seedRosterEntry', () => {
  it('appends a second pairing instead of clobbering the first', () => {
    seedRosterEntry({ hostId: 'kado', deviceId: 'd1', url: 'http://a:7683', name: 'kado' });
    seedRosterEntry({ hostId: 'workbox', deviceId: 'd2', url: 'http://b:7683', name: 'work' });
    const s = read();
    expect(s.remoteEnabled).toBe(true);
    expect(s.remoteDevices?.map((d) => d.hostId)).toEqual(['kado', 'workbox']);
  });

  it('re-pairing a host replaces its entry — no duplicates', () => {
    seedRosterEntry({ hostId: 'kado', deviceId: 'd1', url: 'http://a:7683' });
    seedRosterEntry({ hostId: 'kado', deviceId: 'd1b', url: 'http://a2:7683' });
    const s = read();
    expect(s.remoteDevices).toHaveLength(1);
    expect(s.remoteDevices?.[0]?.url).toBe('http://a2:7683');
  });
});
