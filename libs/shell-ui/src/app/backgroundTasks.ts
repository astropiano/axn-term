import { useSyncExternalStore } from 'react';
import { activeView } from './viewHost';

/**
 * Background tasks — work a plugin starts on a click (fetch a branch, create a
 * worktree, spawn a session) that must carry on when the user leaves the view
 * it was started from. The state lives here, not in the component: a view that
 * unmounts and mounts again finds its task still running (or failed), and the
 * task does not hijack the user's focus when it ends — see `stillHere`.
 *
 * Module-level store, same pattern as the plugin overview stores. One task per
 * `key`: starting a running key again returns the running one.
 */
export interface BackgroundTask {
  key: string;
  /** Short human label ("Review !104"). */
  label: string;
  status: 'running' | 'failed';
  /** Set when `status` is `failed`. */
  error?: string;
  startedAt: number;
}

/** What the task body is handed. */
export interface BackgroundTaskContext {
  /**
   * Whether the user is still on the view the task was started from. Ask it
   * when the task ends: true → it may take focus (select the session it made,
   * as a click on the button would); false → leave the user where they are
   * (open it in the background).
   */
  stillHere: () => boolean;
}

/** The task body resolves to an error message, or nothing on success. */
export type BackgroundTaskBody = (ctx: BackgroundTaskContext) => Promise<string | undefined | void>;

let tasks: readonly BackgroundTask[] = [];
const listeners = new Set<() => void>();
const running = new Map<string, Promise<void>>();

function set(next: readonly BackgroundTask[]) {
  tasks = next;
  for (const l of listeners) l();
}

const without = (key: string) => tasks.filter((t) => t.key !== key);

/**
 * Start `body` as the task `key`. A task already running under the key is not
 * started twice. Success removes the task; a returned message (or a throw) keeps
 * it as `failed` until it is dismissed or started again.
 */
export function runBackgroundTask(spec: { key: string; label: string; run: BackgroundTaskBody }): Promise<void> {
  const existing = running.get(spec.key);
  if (existing) return existing;
  const launchView = activeView()?.key ?? null;
  const ctx: BackgroundTaskContext = { stillHere: () => (activeView()?.key ?? null) === launchView };
  set([...without(spec.key), { key: spec.key, label: spec.label, status: 'running', startedAt: Date.now() }]);
  const p = (async () => {
    let error: string | undefined;
    try {
      error = (await spec.run(ctx)) || undefined;
    } catch (e) {
      error = `unexpected error: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`;
    }
    const base = without(spec.key);
    set(error ? [...base, { key: spec.key, label: spec.label, status: 'failed', error, startedAt: Date.now() }] : base);
  })().finally(() => {
    running.delete(spec.key);
  });
  running.set(spec.key, p);
  return p;
}

/** Drop a failed task from the list (the user has seen it). A running task stays. */
export function dismissBackgroundTask(key: string): void {
  if (running.has(key)) return;
  if (tasks.some((t) => t.key === key)) set(without(key));
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Every task, running first-started first, failed ones after. */
export function useBackgroundTasks(): readonly BackgroundTask[] {
  return useSyncExternalStore(subscribe, () => tasks);
}

export function useBackgroundTask(key: string): BackgroundTask | undefined {
  const all = useBackgroundTasks();
  return all.find((t) => t.key === key);
}

/** Test seam. */
export function resetBackgroundTasksForTests(): void {
  tasks = [];
  running.clear();
  listeners.clear();
}
