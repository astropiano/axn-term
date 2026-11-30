/**
 * A last-known-good snapshot of tracker lists in IndexedDB, so opening the
 * tracker (or the app) paints the boards and inbox at once while the fresh
 * fetch runs. Read once per key per session; written after each successful
 * fetch, debounced. Best effort: no IndexedDB (tests, a locked profile)
 * simply means no snapshot.
 */

export interface Snapshot<T> {
  data: T;
  at: number;
  sk?: string;
}

const DB = 'axn-tracker';
const STORE = 'snapshots';
/** Older snapshots are not worth painting: the board has moved on. */
const MAX_AGE = 7 * 86_400_000;

let opening: Promise<IDBDatabase | undefined> | undefined;

function db(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  opening ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
      req.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
  return opening;
}

export async function readSnapshot<T>(key: string): Promise<Snapshot<T> | undefined> {
  const d = await db();
  if (!d) return undefined;
  return new Promise((resolve) => {
    try {
      const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => {
        const v = req.result as Snapshot<T> | undefined;
        resolve(v && Date.now() - v.at < MAX_AGE ? v : undefined);
      };
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function writeSnapshot<T>(key: string, snap: Snapshot<T>): void {
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      void db().then((d) => {
        try {
          d?.transaction(STORE, 'readwrite').objectStore(STORE).put(snap, key);
        } catch {
          /* quota or a closed db: the snapshot is only a head start */
        }
      });
    }, 1000),
  );
}

export async function clearSnapshots(): Promise<void> {
  const d = await db();
  try {
    d?.transaction(STORE, 'readwrite').objectStore(STORE).clear();
  } catch {
    /* best effort */
  }
}
