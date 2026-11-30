import { useEffect, useSyncExternalStore } from 'react';

/**
 * A tiny keyed resource cache for the tracker view: one entry per
 * (provider, what) key, shared by every component that asks for it, polled
 * while mounted, refetched when stale or when its settings fingerprint
 * changes, and patchable for optimistic updates (a dragged card, a done
 * to-do) that a later fetch confirms or replaces.
 */

export interface Resource<T> {
  data?: T;
  /** Last successful fetch; 0 = never. */
  at: number;
  loading: boolean;
  error?: string;
  /** Fingerprint the data was fetched under. */
  sk?: string;
}

const EMPTY: Resource<never> = { at: 0, loading: false };
const entries = new Map<string, Resource<unknown>>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version += 1;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function peek<T>(key: string): Resource<T> {
  return (entries.get(key) as Resource<T> | undefined) ?? EMPTY;
}

const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 400);

/** Settings fingerprint of the latest request per key — an older in-flight answer must not land over it. */
const wanted = new Map<string, string | undefined>();

/**
 * Fetch `key` unless fresh (`ttl`) under the same fingerprint or already in
 * flight under it. A request under a new fingerprint (settings changed while
 * one was running) starts its own fetch; the outdated answer is dropped.
 */
export function load<T>(key: string, loader: (progress: (partial: T) => void) => Promise<T>, opts: { ttl: number; sk?: string; force?: boolean }): Promise<void> {
  const prev = peek<T>(key);
  const fresh = prev.at > 0 && Date.now() - prev.at < opts.ttl && prev.sk === opts.sk && !prev.error;
  const flightKey = `${key}\u0000${opts.sk ?? ''}`;
  const running = inflight.get(flightKey);
  if (running) return running;
  if (fresh && !opts.force) return Promise.resolve();
  wanted.set(key, opts.sk);
  // Data fetched under other settings is not shown while the new fetch runs.
  const keep = prev.sk === opts.sk ? prev.data : undefined;
  entries.set(key, { ...prev, data: keep, loading: true });
  notify();
  const current = () => wanted.get(key) === opts.sk;
  // Pages that arrive before the last one show right away when nothing is on
  // screen yet; a refresh of shown data swaps in only the complete answer.
  const progress = (partial: T) => {
    if (keep !== undefined || !current()) return;
    entries.set(key, { ...peek<T>(key), data: partial, loading: true, sk: opts.sk });
    notify();
  };
  const p = loader(progress)
    .then((data) => {
      if (current()) entries.set(key, { data, at: Date.now(), loading: false, sk: opts.sk });
    })
    .catch((e: unknown) => {
      if (current()) entries.set(key, { data: keep, at: Date.now(), loading: false, sk: opts.sk, error: message(e) });
    })
    .finally(() => {
      inflight.delete(flightKey);
      notify();
    });
  inflight.set(flightKey, p);
  return p;
}

/** Replace the cached data in place (optimistic update); no-op without data. */
export function patch<T>(key: string, fn: (data: T) => T): void {
  const prev = peek<T>(key);
  if (prev.data === undefined) return;
  entries.set(key, { ...prev, data: fn(prev.data) });
  notify();
}

/** Mark every key starting with `prefix` stale, so the next `load` refetches. */
export function invalidate(prefix: string): void {
  for (const [k, v] of entries) if (k.startsWith(prefix)) entries.set(k, { ...v, at: 0 });
  notify();
}

/**
 * Subscribe to `key`, loading it when stale and re-polling every `poll` ms
 * while mounted. `key` undefined = nothing to load (no provider/board yet).
 */
export function useResource<T>(
  key: string | undefined,
  loader: (progress: (partial: T) => void) => Promise<T>,
  opts: { ttl: number; poll?: number; sk?: string },
): Resource<T> & { reload: () => void } {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (!key) return;
    void load(key, loader, opts);
    if (!opts.poll) return;
    const timer = setInterval(() => void load(key, loader, opts), opts.poll);
    return () => clearInterval(timer);
    // The loader is rebuilt every render; key + fingerprint identify it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, opts.sk, opts.poll, opts.ttl]);
  const res = key ? peek<T>(key) : EMPTY;
  const shown = res.sk === opts.sk ? res : { ...res, data: undefined };
  return { ...shown, reload: () => key && void load(key, loader, { ...opts, force: true }) };
}

/** Re-render on any cache change (badges reading several keys through `peek`). */
export function useStoreVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}

/** Test hook. */
export function resetTrackerStore(): void {
  entries.clear();
  wanted.clear();
  inflight.clear();
  notify();
}
