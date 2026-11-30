import { beforeEach, describe, expect, it } from 'vitest';
import { invalidate, load, patch, peek, resetTrackerStore } from './store';

beforeEach(() => resetTrackerStore());

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe('tracker store', () => {
  it('refetches when settings change mid-flight and drops the outdated answer', async () => {
    const first = deferred<string>();
    const a = load('k', () => first.promise, { ttl: 60_000, sk: 'old' });
    const b = load('k', async () => 'new data', { ttl: 60_000, sk: 'new' });
    await b;
    expect(peek<string>('k')).toMatchObject({ data: 'new data', sk: 'new' });
    first.resolve('old data');
    await a;
    expect(peek<string>('k')).toMatchObject({ data: 'new data', sk: 'new' });
  });

  it('shares one in-flight request per key and fingerprint', async () => {
    let calls = 0;
    const loader = async () => ++calls;
    await Promise.all([load('k', loader, { ttl: 1000, sk: 's' }), load('k', loader, { ttl: 1000, sk: 's' })]);
    expect(calls).toBe(1);
    await load('k', loader, { ttl: 1000, sk: 's' });
    expect(calls).toBe(1); // fresh
    invalidate('k');
    await load('k', loader, { ttl: 1000, sk: 's' });
    expect(calls).toBe(2);
  });

  it('keeps data on error and patches optimistically', async () => {
    await load('k', async () => [1, 2], { ttl: 0, sk: 's' });
    await load('k', async () => { throw new Error('offline'); }, { ttl: 0, sk: 's' });
    expect(peek<number[]>('k')).toMatchObject({ data: [1, 2], error: 'offline' });
    patch<number[]>('k', (d) => d.filter((n) => n !== 1));
    expect(peek<number[]>('k').data).toEqual([2]);
  });
});
