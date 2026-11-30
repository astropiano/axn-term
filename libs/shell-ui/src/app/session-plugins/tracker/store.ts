import { useEffect, useSyncExternalStore } from 'react';
import { readSnapshot, writeSnapshot } from './persist';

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
  /** Data is a snapshot from an earlier session, shown until the fetch lands. */
  stale?: boolean;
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
export function load<T>(
  key: string,
  loader: (progress: (partial: T) => void) => Promise<T>,
  opts: { ttl: number; sk?: string; force?: boolean; persist?: boolean },
): Promise<void> {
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
  // screen yet; a refresh of shown data (or of a snapshot) swaps in only the
  // complete answer.
  let partial = false;
  const progress = (data: T) => {
    const cur = peek<T>(key);
    if (!current() || (cur.data !== undefined && !partial)) return;
    partial = true;
    entries.set(key, { ...cur, data, loading: true, sk: opts.sk });
    notify();
  };
  const p = loader(progress)
    .then((data) => {
      if (!current()) return;
      const at = Date.now();
      entries.set(key, { data, at, loading: false, sk: opts.sk });
      if (opts.persist) writeSnapshot(key, { data, at, sk: opts.sk });
    })
    .catch((e: unknown) => {
      // A failed refresh keeps what is on screen (fetched data or a snapshot).
      if (current()) entries.set(key, { data: peek<T>(key).data ?? keep, at: Date.now(), loading: false, sk: opts.sk, error: message(e) });
    })
    .finally(() => {
      inflight.delete(flightKey);
      notify();
    });
  inflight.set(flightKey, p);
  return p;
}

const hydrated = new Set<string>();

/**
 * Paint the last snapshot of `key` while its first fetch runs — once per key
 * per session, and only while nothing fresher is on screen.
 */
function hydrate(key: string, sk: string | undefined): void {
  if (hydrated.has(key)) return;
  hydrated.add(key);
  void readSnapshot(key).then((snap) => {
    const cur = entries.get(key);
    if (!snap || snap.sk !== sk || cur?.data !== undefined || (cur && cur.at > 0 && !cur.error)) return;
    entries.set(key, { ...(cur ?? EMPTY), data: snap.data, sk, stale: true } as Resource<unknown>);
    notify();
  });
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
  opts: { ttl: number; poll?: number; sk?: string; persist?: boolean },
): Resource<T> & { reload: () => void } {
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (!key) return;
    if (opts.persist) hydrate(key, opts.sk);
    void load(key, loader, opts);
    if (!opts.poll) return;
    // No polling while the app is hidden; catch up as soon as it shows again.
    const tick = () => {
      if (typeof document === 'undefined' || !document.hidden) void load(key, loader, opts);
    };
    const timer = setInterval(tick, opts.poll);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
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
  hydrated.clear();
  inflight.clear();
  notify();
}
