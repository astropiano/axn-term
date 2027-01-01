import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { t } from '@lingui/core/macro';
import { stripUserHost } from './shellTitle';
import { perfMark } from '../perf';
import type { ShellStateStore } from '../platform';
import { clearSessionRestoring } from './restoring';
import type { PluginTabSet, ShellSession, WindowState, Workspace } from '../types';
import { axnLog } from './log';

function generateId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export const MAX_OUTPUT_LENGTH = 200_000;

/**
 * How often retained output is written to disk — up to 200,000 characters per
 * session, so a session that merely prints must not cause a write every 2 s.
 * A store that keeps output apart from the window state (`splitOutput`) gets
 * it only then, on close and on reload, and only for the sessions whose
 * output changed; any other store gets it inline with every save.
 */
export const OUTPUT_SAVE_INTERVAL_MS = 15_000;

/** Failed saves in a row before the user is told. One alone may be a blip. */
export const SAVE_FAILURES_BEFORE_NOTICE = 3;

// Session fields that change with terminal output and must NOT trigger an
// eager save — they stay on the interval flush. Everything else (tabs, cwd,
// names, workspaceId) is structural and persists immediately.
const RUNTIME_SESSION_PATCH_KEYS = new Set<keyof ShellSession>([
  'status',
  'tasks',
  'progress',
  'output',
  'agentInput',
  'process',
  'repo',
  'relatedFolderInfo',
  'pluginState',
]);

/** Equal as saved state: same JSON-like content, `undefined` as good as missing. */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameData(v, b[i]))
    );
  }
  // Anything but plain records (dates, maps) only equals itself.
  if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameData(x[k], y[k]));
}

/**
 * `target` with `patch` applied, or `target` itself when that changes nothing.
 * Plugins report their status again and again while a terminal prints; a
 * repeat must neither hand the app a new session list nor have the whole state
 * saved.
 */
function patched<T extends object>(target: T, patch: Partial<T>): T {
  const changes = (Object.keys(patch) as (keyof T)[]).some((k) => !sameData(target[k], patch[k]));
  return changes ? { ...target, ...patch } : target;
}

/** `list` with one session replaced, or `list` itself when it stays the same. */
function patchedIn(
  list: ShellSession[],
  sessionId: string,
  patch: (session: ShellSession) => ShellSession,
): ShellSession[] {
  const next = list.map((s) => (s.id === sessionId ? patch(s) : s));
  return next.some((s, i) => s !== list[i]) ? next : list;
}

function createDefaultWorkspace(): Workspace {
  return {
    id: generateId(),
    name: 'workspace-1',
    collapsed: false,
  };
}

function createDefaultSession(workspaceId: string, index = 1): ShellSession {
  return {
    id: generateId(),
    workspaceId,
    name: `session-${index}`,
    topic: 'New session',
    summary: '',
    tasks: [],
    progress: 0,
    output: '',
  };
}

/**
 * Plugin banners are runtime UI state, not session data — a persisted banner
 * would resurface on restored sessions long after it stopped being true.
 * Strip the reserved `banner` key from every plugin's pluginState slice
 * (on save so state.json never carries it, on load to clean files written
 * by versions that did).
 */
function stripPersistedBanners(
  pluginState: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!pluginState) return pluginState;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, slice] of Object.entries(pluginState)) {
    if (slice && typeof slice === 'object' && 'banner' in (slice as Record<string, unknown>)) {
      const rest = { ...(slice as Record<string, unknown>) };
      delete rest.banner;
      next[key] = rest;
      changed = true;
    } else {
      next[key] = slice;
    }
  }
  return changed ? next : pluginState;
}

function isWindowState(value: unknown): value is WindowState {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as WindowState).id === 'string' &&
    Array.isArray((value as WindowState).workspaces) &&
    Array.isArray((value as WindowState).sessions)
  );
}

/**
 * The saved state, or null when there is none. A store that could not be read
 * rejects: "unknown" must not pass for "nothing saved", or the next save
 * replaces the user's sessions. A mirror owns no saved state — it waits.
 */
async function loadWindowState(store: ShellStateStore, windowId: string): Promise<WindowState | null> {
  try {
    const value = await store.load(windowId);
    if (value && isWindowState(value)) {
      return value;
    }
  } catch (e) {
    console.error('Failed to load window state:', e);
    if (!store.attachOnly) throw e;
  }
  return null;
}

/**
 * Session fields only this device produces — the remote model never
 * carries them (retained PTY output, agent task/progress parses, summary
 * and topic annotations, agent-input detection, the device-local active
 * tab). A mirror reload synthesizes them empty, so they must be carried
 * over by id or every upstream patch blanks the card.
 */
const LOCAL_SESSION_FIELDS: (keyof ShellSession)[] = [
  'output',
  'tasks',
  'progress',
  'summary',
  'topic',
  'agentInput',
  'activeTab',
];

/**
 * Merge a mirror reload into the live sessions: the remote model doesn't
 * carry locally-derived fields — `repo` is probed by the git-status plugin
 * on each device — so they're carried over by id. Otherwise every upstream
 * patch blanks them and the panel entry flickers (folder appearing and
 * disappearing). A repo is only kept while the session's cwd is unchanged
 * (a moved session re-probes). `pluginState` merges per key — the remote
 * plane wins each shared plugin slice while device-local keys (and slices
 * still in flight to `/vm/setPluginState`) survive.
 */
export function mergeMirrorSessions(
  prev: ShellSession[],
  fresh: ShellSession[],
): ShellSession[] {
  const byId = new Map(prev.map((s) => [s.id, s]));
  // A selected remote is a CONTEXT, not a merge: the list is exactly the
  // remote's model — local sessions live in the Local store and reappear
  // when that context is selected. Rows stamped to *other* hosts drop the
  // same way: while mirroring kado you see what a user at kado sees.
  const merged = fresh.map((s) => {
    const old = byId.get(s.id);
    if (!old) return s;
    const patch: Partial<ShellSession> = {};
    for (const key of LOCAL_SESSION_FIELDS) {
      if (old[key] !== undefined) (patch as Record<string, unknown>)[key] = old[key];
    }
    if (s.repo === undefined && old.repo !== undefined && old.cwd === s.cwd) {
      patch.repo = old.repo;
    }
    // The remote model lists only sub-shells; files, views and other tabs
    // opened on this device exist here alone — as does a sub-shell the remote
    // is still opening for us.
    const localTabs =
      old.editors?.filter((tab) =>
        tab.kind === 'shell' ? tab.pending && !s.editors?.some((e) => e.id === tab.id) : true,
      ) ?? [];
    if (localTabs.length > 0) patch.editors = [...(s.editors ?? []), ...localTabs];
    if (old.pluginState) {
      const pluginState: Record<string, unknown> = { ...old.pluginState };
      for (const [pid, slice] of Object.entries(s.pluginState ?? {})) {
        const local = pluginState[pid];
        pluginState[pid] =
          local && typeof local === 'object' && slice && typeof slice === 'object'
            ? { ...local, ...slice }
            : slice;
      }
      patch.pluginState = pluginState;
    }
    return Object.keys(patch).length ? { ...s, ...patch } : s;
  });
  return merged;
}

/** A requested save: `started` once it has read the state it writes. */
interface QueuedSave {
  promise: Promise<void>;
  withOutput: boolean;
  started: boolean;
}

export interface UseShellSessionsOptions {
  /**
   * Boot without the default session when the window has no saved state —
   * a window opened for a session tear-off, waiting to adopt that session.
   * `workspaceName` names its single workspace.
   */
  startEmpty?: { workspaceName?: string };
}

const NO_SESSIONS: ShellSession[] = [];

export function useShellSessions(
  windowId: string,
  stateStore: ShellStateStore,
  options: UseShellSessionsOptions = {},
) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [sessions, setSessions] = useState<ShellSession[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('');
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [pluginTabs, setPluginTabs] = useState<Record<string, PluginTabSet>>({});
  const [pluginData, setPluginData] = useState<Record<string, unknown>>({});
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  /** The store the model came from. While another one is loading (a remote or
   *  Local was selected) the model still belongs to the context left behind:
   *  its sessions must not meet the new backend, nor be saved to the new store. */
  const [loadedStore, setLoadedStore] = useState<ShellStateStore | null>(null);
  const loaded = loadedStore === stateStore;
  /** Why the saved state could not be read; nothing is written until it is. */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** The user gave up on the unreadable state: boot as if nothing was saved. */
  const startFreshRef = useRef(false);
  /**
   * The store the model below belongs to — the only one it may be saved to.
   * While another store loads this is still the previous one; null when the
   * model is nobody's (nothing loaded, or a mirror's stand-in).
   */
  const modelStoreRef = useRef<ShellStateStore | null>(null);
  const [modelStore, setModelStore] = useState<ShellStateStore | null>(null);
  /** True when this window booted empty for a tear-off (no saved state). */
  const [startedEmpty, setStartedEmpty] = useState(false);
  const startEmptyRef = useRef(options.startEmpty);
  /** Set when the backend loaded state.json.bak because state.json failed. */
  const [stateNotice, setStateNotice] = useState<string | null>(null);
  /** True when `stateNotice` is our own "waiting for remote" banner — so a
   * later mirror update can clear it without touching other notices. */
  const waitingNoticeRef = useRef(false);
  const setWaitingNotice = useCallback(
    (waiting: boolean, message?: string) => {
      waitingNoticeRef.current = waiting;
      setStateNotice(waiting ? (message ?? null) : null);
    },
    [setStateNotice],
  );

  const workspacesRef = useRef(workspaces);
  const sessionsRef = useRef(sessions);
  const selectedWorkspaceIdRef = useRef(selectedWorkspaceId);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const pluginTabsRef = useRef(pluginTabs);
  const pluginDataRef = useRef(pluginData);
  const windowIdRef = useRef(windowId);
  const dirtyRef = useRef(false);
  // Bumped on every change; a save only clears dirtyRef when no change
  // landed while it was in flight.
  const dirtyGenRef = useRef(0);
  /** The save being written, and the one waiting behind it (at most one). */
  const activeSaveRef = useRef<QueuedSave | null>(null);
  const queuedSaveRef = useRef<QueuedSave | null>(null);
  /** Saves that failed in a row; the notice shows from the third on. */
  const saveFailuresRef = useRef(0);
  const [saveFailureNotice, setSaveFailureNotice] = useState<string | null>(null);

  // Retained output lives here, not in React state: it changes many times a
  // second and nothing renders it, so keeping it in `sessions` re-rendered the
  // whole app for every batch. `sessions[].output` stays empty; read it with
  // `sessionOutput`. Saving it is separate from saving the rest — see
  // `writeState`.
  const outputsRef = useRef(new Map<string, string>());
  /** Sessions whose output is newer than what was saved → stamp of the change. */
  const unsavedOutputRef = useRef(new Map<string, number>());
  const outputStampRef = useRef(0);
  /**
   * Sessions whose output must go out with the very next save: they came from
   * another window or an import, so this window has never saved their output
   * and the window they left may drop it any moment.
   */
  const urgentOutputRef = useRef(new Set<string>());
  const lastOutputSaveAtRef = useRef(0);

  const sessionOutput = useCallback(
    (sessionId: string) => outputsRef.current.get(sessionId) ?? '',
    [],
  );

  /**
   * Move the output of sessions entering the model into `outputsRef`.
   * `saved` says it is what the store just loaded, so it needs no write.
   */
  const takeOutputs = useCallback((entering: ShellSession[], saved = false): ShellSession[] => {
    for (const s of entering) {
      outputsRef.current.set(s.id, s.output ?? '');
      if (saved) {
        unsavedOutputRef.current.delete(s.id);
        urgentOutputRef.current.delete(s.id);
      } else {
        unsavedOutputRef.current.set(s.id, (outputStampRef.current += 1));
        urgentOutputRef.current.add(s.id);
      }
    }
    return entering.map((s) => (s.output ? { ...s, output: '' } : s));
  }, []);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    dirtyGenRef.current += 1;
  }, []);

  /**
   * Write the window state once. `withOutput` also hands over the output of
   * every session whose output changed since it was last saved; without it a
   * `splitOutput` store gets no output at all (bar sessions that just moved
   * in), so a status or progress change costs a few KB, not every session's
   * scrollback. Stores without `splitOutput` get all output inline, always.
   */
  const writeState = useCallback(async (withOutput: boolean) => {
    // Closing or reloading the window saves too, loaded or not.
    const store = modelStoreRef.current;
    if (!store) return;
    const split = store.splitOutput === true;
    const gen = dirtyGenRef.current;
    const liveIds = new Set(sessionsRef.current.map((s) => s.id));
    for (const id of outputsRef.current.keys()) {
      // A session that just moved in may not be in the model yet (its state
      // update is still queued): its output is kept until a save carried it.
      if (liveIds.has(id) || urgentOutputRef.current.has(id)) continue;
      outputsRef.current.delete(id);
      unsavedOutputRef.current.delete(id);
    }
    // What this save carries, and how new it was when it left.
    const stamps = new Map(unsavedOutputRef.current);
    const carried = (
      !split
        ? [...liveIds]
        : withOutput
          ? [...new Set([...stamps.keys(), ...urgentOutputRef.current])]
          : [...urgentOutputRef.current]
    ).filter((id) => liveIds.has(id));
    const outputs =
      split && carried.length > 0
        ? Object.fromEntries(carried.map((id) => [id, outputsRef.current.get(id) ?? '']))
        : undefined;
    const state: WindowState = {
      id: windowIdRef.current,
      workspaces: workspacesRef.current,
      sessions: sessionsRef.current.map((s) => ({
        ...s,
        output: split ? '' : (outputsRef.current.get(s.id) ?? ''),
        ...(s.pluginState ? { pluginState: stripPersistedBanners(s.pluginState) } : {}),
      })),
      selectedWorkspaceId: selectedWorkspaceIdRef.current,
      selectedSessionId: selectedSessionIdRef.current,
      pluginTabs: pluginTabsRef.current,
      pluginData: pluginDataRef.current,
    };
    try {
      await (outputs
        ? store.save(windowIdRef.current, state, outputs)
        : store.save(windowIdRef.current, state));
    } catch (e) {
      dirtyRef.current = true;
      const failures = (saveFailuresRef.current += 1);
      // A full disk fails every 2 s: log the first few, then one in thirty.
      if (failures <= SAVE_FAILURES_BEFORE_NOTICE || failures % 30 === 0) {
        axnLog('error', 'shell', `saving the window state failed (${failures} in a row): ${String(e)}`);
      }
      if (failures === SAVE_FAILURES_BEFORE_NOTICE) {
        setSaveFailureNotice(
          t`Sessions and layout could not be saved. Changes will be lost if the app closes — check that the disk is not full.`,
        );
      }
      throw e;
    }
    if (dirtyGenRef.current === gen) dirtyRef.current = false;
    for (const id of carried) {
      // Output that grew while the save was under way stays unsaved.
      if (unsavedOutputRef.current.get(id) === stamps.get(id)) unsavedOutputRef.current.delete(id);
      urgentOutputRef.current.delete(id);
    }
    if (!split || withOutput) lastOutputSaveAtRef.current = Date.now();
    if (saveFailuresRef.current > 0) {
      axnLog('info', 'shell', `window state saved again after ${saveFailuresRef.current} failed saves`);
      saveFailuresRef.current = 0;
      setSaveFailureNotice(null);
    }
  }, []);

  /**
   * Ask for a save. Writes never overlap (state.json.tmp + rename must not be
   * written concurrently) and never pile up: while one is being written, any
   * number of requests share a single further write, which starts when the
   * first has finished and takes the state as it is then. The promise
   * resolves once a write that began after the request is on disk, and
   * rejects if that write failed.
   */
  const requestSave = useCallback(
    (withOutput: boolean): Promise<void> => {
      const active = activeSaveRef.current;
      // Not begun yet (requested in this same tick): it will see this change.
      const joinable = active && !active.started ? active : queuedSaveRef.current;
      if (joinable) {
        joinable.withOutput ||= withOutput;
        return joinable.promise;
      }
      const save: QueuedSave = { withOutput, started: false, promise: Promise.resolve() };
      const begin = async () => {
        if (queuedSaveRef.current === save) queuedSaveRef.current = null;
        activeSaveRef.current = save;
        save.started = true;
        try {
          await writeState(save.withOutput);
        } finally {
          activeSaveRef.current = null;
        }
      };
      if (active) {
        queuedSaveRef.current = save;
        save.promise = active.promise.then(begin, begin);
      } else {
        activeSaveRef.current = save;
        save.promise = Promise.resolve().then(begin);
      }
      return save.promise;
    },
    [writeState],
  );

  /** Save everything but output — what structural changes and the flush use. */
  const saveNow = useCallback(() => requestSave(false), [requestSave]);
  /** Save everything, output included — before a close, a reload, a hand-over. */
  const saveAllNow = useCallback(() => requestSave(true), [requestSave]);

  useEffect(() => {
    windowIdRef.current = windowId;
  }, [windowId]);

  useEffect(() => {
    workspacesRef.current = workspaces;
  }, [workspaces]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    selectedWorkspaceIdRef.current = selectedWorkspaceId;
  }, [selectedWorkspaceId]);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    pluginTabsRef.current = pluginTabs;
  }, [pluginTabs]);

  useEffect(() => {
    pluginDataRef.current = pluginData;
  }, [pluginData]);

  // Mark dirty whenever persisted data changes.
  useEffect(() => {
    if (loaded) {
      markDirty();
    }
  }, [workspaces, sessions, selectedWorkspaceId, selectedSessionId, pluginTabs, pluginData, loaded, markDirty]);

  // The setters below take `save`: save right away, but only if the updater
  // changed something — an updater that returns what it was given (a patch
  // that repeats the current values, a move to where the item already is)
  // must not cost a write.
  const changed = useCallback(
    (save: boolean) => {
      markDirty();
      if (save) saveNow().catch(() => {});
    },
    [markDirty, saveNow],
  );

  const setSessionsWithRef = useCallback(
    (updater: (prev: ShellSession[]) => ShellSession[], save = false) => {
      setSessions((prev) => {
        const next = updater(prev);
        sessionsRef.current = next;
        if (next !== prev) changed(save);
        return next;
      });
    },
    [setSessions, changed],
  );

  const setWorkspacesWithRef = useCallback(
    (updater: (prev: Workspace[]) => Workspace[], save = false) => {
      setWorkspaces((prev) => {
        const next = updater(prev);
        workspacesRef.current = next;
        if (next !== prev) changed(save);
        return next;
      });
    },
    [setWorkspaces, changed],
  );

  const setSelectedWorkspaceIdWithRef = useCallback(
    (id: string) => {
      setSelectedWorkspaceId(id);
      selectedWorkspaceIdRef.current = id;
      markDirty();
    },
    [setSelectedWorkspaceId, markDirty],
  );

  const setSelectedSessionIdWithRef = useCallback(
    (id: string) => {
      setSelectedSessionId(id);
      selectedSessionIdRef.current = id;
      markDirty();
    },
    [setSelectedSessionId, markDirty],
  );

  const setPluginTabsWithRef = useCallback(
    (
      updater: (prev: Record<string, PluginTabSet>) => Record<string, PluginTabSet>,
      save = false,
    ) => {
      setPluginTabs((prev) => {
        const next = updater(prev);
        pluginTabsRef.current = next;
        if (next !== prev) changed(save);
        return next;
      });
    },
    [setPluginTabs, changed],
  );

  const setPluginDataWithRef = useCallback(
    (updater: (prev: Record<string, unknown>) => Record<string, unknown>, save = false) => {
      setPluginData((prev) => {
        const next = updater(prev);
        pluginDataRef.current = next;
        if (next !== prev) changed(save);
        return next;
      });
    },
    [setPluginData, changed],
  );

  /** Show another model, one that belongs to `store`. */
  const replaceModel = useCallback(
    (
      store: ShellStateStore | null,
      model: Pick<WindowState, 'workspaces' | 'sessions' | 'pluginTabs' | 'pluginData'> &
        Required<Pick<WindowState, 'selectedWorkspaceId' | 'selectedSessionId'>>,
    ) => {
      const { workspaces, sessions, pluginTabs = {}, pluginData = {} } = model;
      // The updaters below may run only at the next render; a save that starts
      // before must not find the previous model under this store.
      workspacesRef.current = workspaces;
      sessionsRef.current = sessions;
      pluginTabsRef.current = pluginTabs;
      pluginDataRef.current = pluginData;
      modelStoreRef.current = store;
      setModelStore(store);
      setWorkspacesWithRef(() => workspaces);
      setSessionsWithRef(() => sessions);
      setPluginTabsWithRef(() => pluginTabs);
      setPluginDataWithRef(() => pluginData);
      setSelectedWorkspaceIdWithRef(model.selectedWorkspaceId);
      setSelectedSessionIdWithRef(model.selectedSessionId);
    },
    [setWorkspacesWithRef, setSessionsWithRef, setPluginTabsWithRef, setPluginDataWithRef, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef],
  );

  // Flush state to disk every couple of seconds while the app is running;
  // output waits for OUTPUT_SAVE_INTERVAL_MS.
  useEffect(() => {
    if (!loaded) return;
    const interval = setInterval(() => {
      const outputDue =
        unsavedOutputRef.current.size > 0 &&
        Date.now() - lastOutputSaveAtRef.current >= OUTPUT_SAVE_INTERVAL_MS;
      if (dirtyRef.current || outputDue) {
        requestSave(outputDue).catch(() => {});
      }
    }, 2000);
    return () => clearInterval(interval);
  }, [loaded, requestSave]);

  // Initial load — re-runs when the store itself swaps (remote-context
  // switch: the mirror store replaces the local one, so the whole model
  // reloads from the new context's own saved selection).
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);

    const previous = modelStoreRef.current;
    let settled: Promise<void> = Promise.resolve();
    if (previous && previous !== stateStore) {
      if (previous.attachOnly) {
        // Its connection is being closed; saving would open it again.
        modelStoreRef.current = null;
      } else if (dirtyRef.current || unsavedOutputRef.current.size > 0) {
        settled = saveAllNow().catch(() => {});
      }
    }

    settled
      .then(() => (startFreshRef.current ? null : loadWindowState(stateStore, windowId)))
      .then((saved) => {
        perfMark('state_loaded');
        if (cancelled) return;
        startFreshRef.current = false;
        // A tear-off window with no saved state boots without a shell: the
        // session it was opened for arrives by adoption.
        const bootEmpty = !saved && startEmptyRef.current !== undefined;
        const initial: WindowState = saved ?? {
          id: windowId,
          workspaces: [
            bootEmpty && startEmptyRef.current?.workspaceName
              ? { ...createDefaultWorkspace(), name: startEmptyRef.current.workspaceName }
              : createDefaultWorkspace(),
          ],
          sessions: [],
        };
        const defaultWorkspace = initial.workspaces[0] ?? createDefaultWorkspace();
        let workspaceSessions = initial.sessions.filter((s) => s.workspaceId === defaultWorkspace.id);
        // Attach-only mirrors (remote mode) never spawn a local session —
        // an empty model means the authority hasn't published anything yet.
        if (workspaceSessions.length === 0 && !bootEmpty && !stateStore.attachOnly) {
          workspaceSessions = [createDefaultSession(defaultWorkspace.id)];
        }
        const allSessions = [
          ...workspaceSessions,
          ...initial.sessions.filter((s) => s.workspaceId !== defaultWorkspace.id),
        ].map((s) => ({
          // Runtime-only fields must not survive a restart — no process is
          // running in a freshly spawned session, so a persisted 100% progress
          // bar or "running" status would be stale.
          ...s,
          process: undefined,
          status: 'idle' as const,
          progress: 0,
          tasks: [],
          pluginState: stripPersistedBanners(s.pluginState),
          agentInput: undefined,
        }));

        urgentOutputRef.current.clear();
        const ownedSessions = takeOutputs(allSessions, true);
        lastOutputSaveAtRef.current = Date.now();

        if (saved?.restoredFromBackup) {
          setStateNotice(
            `Session state was restored from a backup — the previous save failed${
              saved.failedStateFile ? ` (${saved.failedStateFile} kept for diagnosis)` : ''
            }.`,
          );
        }

        const fallbackWorkspace = defaultWorkspace.id;
        const fallbackSession = workspaceSessions[0]?.id ?? '';
        const selectedSessionId =
          saved?.selectedSessionId && allSessions.some((s) => s.id === saved.selectedSessionId)
            ? saved.selectedSessionId
            : fallbackSession;
        const selectedWorkspaceId =
          allSessions.find((s) => s.id === selectedSessionId)?.workspaceId ??
          (saved?.selectedWorkspaceId && initial.workspaces.some((w) => w.id === saved.selectedWorkspaceId)
            ? saved.selectedWorkspaceId
            : fallbackWorkspace);

        // A mirror without its model shows a stand-in, which nothing may save.
        const standIn = saved ? saved.connecting === true : stateStore.attachOnly === true;
        replaceModel(standIn ? null : stateStore, {
          ...initial,
          workspaces: [defaultWorkspace, ...initial.workspaces.slice(1)],
          sessions: ownedSessions,
          selectedWorkspaceId,
          selectedSessionId,
        });
        setStartedEmpty(bootEmpty);
        if (stateStore.attachOnly && allSessions.length === 0) {
          setWaitingNotice(
            true,
            'Waiting for remote sessions — the desktop is not publishing (check Settings → Remote).',
          );
        }
        setLoadedStore(stateStore);

        if (!saved) {
          saveNow().catch(() => {});
        }
      })
      .catch((e) => {
        if (cancelled) return;
        if (stateStore.attachOnly) {
          // Remote mirror unreachable/empty — surface a waiting state
          // instead of spawning a phantom local session.
          const workspace = createDefaultWorkspace();
          replaceModel(null, {
            workspaces: [workspace],
            sessions: [],
            selectedWorkspaceId: workspace.id,
            selectedSessionId: '',
          });
          setWaitingNotice(
            true,
            'No remote sessions — the desktop is not publishing yet (check Settings → Remote).',
          );
          setLoadedStore(stateStore);
          return;
        }
        axnLog('error', 'shell', `loading the window state failed: ${String(e)}`);
        modelStoreRef.current = null;
        setModelStore(null);
        setLoadedStore(null);
        setLoadError(String(e instanceof Error ? e.message : e));
      });

    return () => {
      cancelled = true;
    };
  }, [windowId, stateStore, loadAttempt, saveNow, saveAllNow, takeOutputs, replaceModel]);

  // Stores that mirror a remote model push changes through watch — reload
  // and merge upstream sessions/workspaces, keeping local selection when
  // it still exists.
  useEffect(() => {
    if (!loaded || !stateStore.watch) return;
    let stopped = false;
    const unwatch = stateStore.watch(windowId, () => {
      void loadWindowState(stateStore, windowIdRef.current).catch(() => null).then((fresh) => {
        if (stopped || !fresh || fresh.connecting) return;
        const has = (id?: string) => fresh.sessions.some((s) => s.id === id);
        const saved = has(fresh.selectedSessionId) ? fresh.selectedSessionId : undefined;
        if (modelStoreRef.current !== stateStore) {
          // The load timed out on the connection: this is the first real model.
          const selected = fresh.sessions.find((s) => s.id === saved) ?? fresh.sessions[0];
          replaceModel(stateStore, {
            ...fresh,
            selectedSessionId: selected?.id ?? '',
            selectedWorkspaceId: selected?.workspaceId ?? fresh.workspaces[0]?.id ?? '',
          });
          if (selected && waitingNoticeRef.current) setWaitingNotice(false);
          return;
        }
        const merged = mergeMirrorSessions(sessionsRef.current, fresh.sessions);
        // The mirrored context renders the remote's workspace set exactly —
        // device-local workspaces belong to the Local store's model.
        setWorkspacesWithRef(() => fresh.workspaces);
        setSessionsWithRef(() => merged);
        // The shared `app:` plane (plugin activation, rail order, icons)
        // lives in pluginData — mirror patches were dropping it entirely.
        setPluginDataWithRef((prev) => ({ ...prev, ...fresh.pluginData }));
        if (merged.length > 0 && waitingNoticeRef.current) setWaitingNotice(false);
        if (!merged.some((s) => s.id === selectedSessionIdRef.current)) {
          setSelectedSessionIdWithRef(saved ?? merged[0]?.id ?? '');
        }
        if (!fresh.workspaces.some((w) => w.id === selectedWorkspaceIdRef.current)) {
          setSelectedWorkspaceIdWithRef(
            merged.find((s) => s.id === selectedSessionIdRef.current)?.workspaceId ??
              fresh.workspaces[0]?.id ??
              '',
          );
        }
      });
    });
    return () => {
      stopped = true;
      unwatch();
    };
  }, [loaded, stateStore, windowId, replaceModel, setWaitingNotice, setWorkspacesWithRef, setSessionsWithRef, setPluginDataWithRef, setSelectedSessionIdWithRef, setSelectedWorkspaceIdWithRef]);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? workspaces[0],
    [workspaces, selectedWorkspaceId],
  );

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0],
    [sessions, selectedSessionId],
  );

  const addWorkspace = useCallback(
    (name?: string): string => {
      const id = generateId();
      setWorkspacesWithRef((prev) => {
        const names = new Set(prev.map((w) => w.name));
        // addWorkspace is also wired directly to onClick handlers, where the
        // argument is the MouseEvent — only a real string counts as a name.
        let workspaceName = typeof name === 'string' ? name.trim() : '';
        if (!workspaceName) {
          let index = 1;
          while (names.has(`workspace-${index}`)) {
            index++;
          }
          workspaceName = `workspace-${index}`;
        }
        const workspace: Workspace = { id, name: workspaceName, collapsed: false };
        return [...prev, workspace];
      });
      saveNow().catch(() => {});
      return id;
    },
    [setWorkspacesWithRef, saveNow],
  );

  const renameWorkspace = useCallback(
    (workspaceId: string, name: string) => {
      setWorkspacesWithRef((prev) => {
        const trimmed = name.trim();
        if (!trimmed) {
          const names = new Set(prev.map((w) => w.name));
          let index = 1;
          while (names.has(`workspace-${index}`)) {
            index++;
          }
          return prev.map((w) => (w.id === workspaceId ? { ...w, name: `workspace-${index}` } : w));
        }
        return prev.map((w) => (w.id === workspaceId ? { ...w, name: trimmed } : w));
      });
      saveNow().catch(() => {});
    },
    [setWorkspacesWithRef, saveNow],
  );

  const deleteWorkspace = useCallback(
    (workspaceId: string) => {
      setWorkspacesWithRef((prev) => {
        if (prev.length <= 1) return prev;
        const fallback = prev.find((w) => w.id !== workspaceId)?.id ?? prev[0].id;
        setSessionsWithRef((sessionsPrev) =>
          sessionsPrev.map((s) => (s.workspaceId === workspaceId ? { ...s, workspaceId: fallback } : s)),
        );
        if (selectedWorkspaceIdRef.current === workspaceId) {
          setSelectedWorkspaceIdWithRef(fallback);
        }
        return prev.filter((w) => w.id !== workspaceId);
      }, true);
    },
    [setWorkspacesWithRef, setSessionsWithRef, setSelectedWorkspaceIdWithRef],
  );

  const toggleWorkspaceCollapsed = useCallback(
    (workspaceId: string) => {
      setWorkspacesWithRef((prev) =>
        prev.map((w) => (w.id === workspaceId ? { ...w, collapsed: !w.collapsed } : w)),
      );
      saveNow().catch(() => {});
    },
    [setWorkspacesWithRef, saveNow],
  );

  const updateWorkspace = useCallback(
    (workspaceId: string, patch: Partial<Workspace>) => {
      setWorkspacesWithRef((prev) => {
        const next = prev.map((w) => (w.id === workspaceId ? patched(w, patch) : w));
        return next.some((w, i) => w !== prev[i]) ? next : prev;
      }, true);
    },
    [setWorkspacesWithRef],
  );

  const moveSessionToWorkspace = useCallback(
    (sessionId: string, workspaceId: string, beforeSessionId?: string | null) => {
      setSessionsWithRef((prev) => {
        const moving = prev.find((s) => s.id === sessionId);
        if (!moving || moving.id === beforeSessionId) return prev;
        const moved = { ...moving, workspaceId };
        const without = prev.filter((s) => s.id !== sessionId);
        let insertAt: number;
        if (beforeSessionId) {
          insertAt = without.findIndex((s) => s.id === beforeSessionId);
          if (insertAt === -1) insertAt = without.length;
        } else {
          // Append after the last session that belongs to the workspace.
          insertAt = without.length;
          for (let i = without.length - 1; i >= 0; i--) {
            if (without[i].workspaceId === workspaceId) {
              insertAt = i + 1;
              break;
            }
          }
        }
        return [...without.slice(0, insertAt), moved, ...without.slice(insertAt)];
      }, true);
      setSelectedWorkspaceIdWithRef(workspaceId);
    },
    [setSessionsWithRef, setSelectedWorkspaceIdWithRef],
  );

  const moveWorkspace = useCallback(
    (workspaceId: string, delta: -1 | 1) => {
      setWorkspacesWithRef((prev) => {
        const index = prev.findIndex((w) => w.id === workspaceId);
        const target = index + delta;
        if (index === -1 || target < 0 || target >= prev.length) return prev;
        const next = [...prev];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      }, true);
    },
    [setWorkspacesWithRef],
  );

  // Drag-and-drop reorder: inserts the workspace so it lands at `targetIndex`
  // in the list *after* removal (index i = before the i-th remaining entry,
  // length = end). No-op when the workspace is missing or stays in place.
  const reorderWorkspace = useCallback(
    (workspaceId: string, targetIndex: number) => {
      setWorkspacesWithRef((prev) => {
        const from = prev.findIndex((w) => w.id === workspaceId);
        if (from === -1) return prev;
        const next = [...prev];
        const [ws] = next.splice(from, 1);
        const to = Math.max(
          0,
          Math.min(targetIndex > from ? targetIndex - 1 : targetIndex, next.length),
        );
        if (to === from) return prev;
        next.splice(to, 0, ws);
        return next;
      }, true);
    },
    [setWorkspacesWithRef],
  );

  const addSession = useCallback(
    (
      workspaceId?: string,
      cwd?: string,
      name?: string,
      background?: boolean,
      opts?: {
        mainView?: 'shell' | 'agent';
        acpCommand?: string[];
        shell?: string;
        /** Remote session — PTYs spawn on the paired host, not locally. */
        remote?: { hostId: string; name?: string };
      },
    ) => {
      // Only ids that exist right now — a stale/unknown id would create a
      // session no workspace lists (invisible, yet selected), which surfaces
      // as "click → nothing happened" (MR review hit this).
      const known = (id?: string) =>
        workspacesRef.current.some((w) => w.id === id);
      const targetWorkspaceId = [
        workspaceId,
        selectedWorkspaceIdRef.current,
        workspacesRef.current[0]?.id,
      ].find(known);
      if (!targetWorkspaceId) return undefined;
      const session = createDefaultSession(targetWorkspaceId);
      session.name = name?.trim() || `session-${sessionsRef.current.length + 1}`;
      // A name the caller chose (plugin openSession — an MR review's
      // "!753 title", a worktree slug, a persona; `axn-session -n`) is a custom
      // name: the shell's terminal title must not replace it. The rename
      // reset still falls back to the terminal-reported name.
      if (name?.trim()) session.customName = name.trim();
      if (cwd) session.cwd = cwd;
      if (opts?.mainView) session.mainView = opts.mainView;
      if (opts?.acpCommand) session.acpCommand = opts.acpCommand;
      if (opts?.shell?.trim()) session.shell = opts.shell.trim();
      if (opts?.remote) session.remote = opts.remote;
      setSessionsWithRef((prev) => [...prev, session]);
      // `background` (agent-driven `axn-session --background`) leaves the
      // user's selection alone — the session spawns silently in its workspace.
      if (!background) {
        setSelectedWorkspaceIdWithRef(targetWorkspaceId);
        setSelectedSessionIdWithRef(session.id);
      }
      saveNow().catch(() => {});
      return session.id;
    },
    [setSessionsWithRef, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef, saveNow],
  );

  // Adopt a session object as-is — used when a sub-shell PTY is detached into
  // its own session ("turn into workspace") and when another window hands a
  // whole session over (its tabs, plugin state and scrollback ride along):
  // the id is the live PTY's backend session id, so the mounting
  // ShellTerminal reattaches instead of spawning.
  const adoptSession = useCallback(
    (workspaceId: string, init: { id: string; name: string; cwd?: string } & Partial<ShellSession>) => {
      const [session] = takeOutputs([
        { ...createDefaultSession(workspaceId), ...init, workspaceId },
      ]);
      setSessionsWithRef((prev) => [...prev, session]);
    },
    [setSessionsWithRef, takeOutputs],
  );

  const selectSession = useCallback(
    (sessionId: string) => {
      setSelectedSessionIdWithRef(sessionId);
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (session) {
        setSelectedWorkspaceIdWithRef(session.workspaceId);
      }
    },
    [setSelectedSessionIdWithRef, setSelectedWorkspaceIdWithRef],
  );

  const orderedSessions = useMemo(
    () => workspaces.flatMap((w) => sessions.filter((s) => s.workspaceId === w.id)),
    [workspaces, sessions],
  );

  const selectNextSession = useCallback(() => {
    if (orderedSessions.length === 0) return;
    const idx = orderedSessions.findIndex((s) => s.id === selectedSessionIdRef.current);
    const next = orderedSessions[(idx + 1) % orderedSessions.length];
    selectSession(next.id);
  }, [orderedSessions, selectSession]);

  const selectPrevSession = useCallback(() => {
    if (orderedSessions.length === 0) return;
    const idx = orderedSessions.findIndex((s) => s.id === selectedSessionIdRef.current);
    const next =
      idx <= 0 ? orderedSessions[orderedSessions.length - 1] : orderedSessions[idx - 1];
    selectSession(next.id);
  }, [orderedSessions, selectSession]);

  const selectNextWorkspace = useCallback(() => {
    if (workspaces.length === 0) return;
    const idx = workspaces.findIndex((w) => w.id === selectedWorkspaceIdRef.current);
    const next = workspaces[(idx + 1) % workspaces.length];
    const nextSession = orderedSessions.find((s) => s.workspaceId === next.id);
    setSelectedWorkspaceIdWithRef(next.id);
    if (nextSession) setSelectedSessionIdWithRef(nextSession.id);
  }, [workspaces, orderedSessions, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef]);

  const selectPrevWorkspace = useCallback(() => {
    if (workspaces.length === 0) return;
    const idx = workspaces.findIndex((w) => w.id === selectedWorkspaceIdRef.current);
    const next = workspaces[idx <= 0 ? workspaces.length - 1 : idx - 1];
    const nextSession = orderedSessions.find((s) => s.workspaceId === next.id);
    setSelectedWorkspaceIdWithRef(next.id);
    if (nextSession) setSelectedSessionIdWithRef(nextSession.id);
  }, [workspaces, orderedSessions, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef]);

  const selectWorkspace = useCallback(
    (workspaceId: string) => {
      setSelectedWorkspaceIdWithRef(workspaceId);
    },
    [setSelectedWorkspaceIdWithRef],
  );

  const renameSession = useCallback(
    (sessionId: string, name: string) => {
      const trimmed = name.trim();
      setSessionsWithRef((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          // An empty name clears the custom override and falls back to the
          // name last reported by the process (e.g. a devin session title).
          if (!trimmed) {
            return { ...s, customName: undefined, name: s.autoName ?? s.name };
          }
          return { ...s, name: trimmed, customName: trimmed };
        }),
      );
      saveNow().catch(() => {});
    },
    [setSessionsWithRef, saveNow],
  );

  /**
   * Applies a process-reported name (OSC title). The override wins: while a
   * customName is set the display name stays untouched, but autoName is always
   * kept current so clearing the custom name restores the latest process name.
   */
  const applySessionAutoName = useCallback(
    (sessionId: string, name: string) => {
      const trimmed = stripUserHost(name.trim());
      if (!trimmed) return;
      setSessionsWithRef((prev) =>
        // Shells report the same title with every prompt — a repeat is no change.
        patchedIn(prev, sessionId, (s) =>
          patched(s, { autoName: trimmed, name: s.customName ?? trimmed }),
        ),
      );
    },
    [setSessionsWithRef],
  );

  const duplicateSession = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find((s) => s.id === sessionId);
      if (!session) return;
      const copy: ShellSession = {
        ...session,
        id: generateId(),
        // The copy spawns its own PTY — mainPtyId only makes sense while it
        // points at a live backend session this session owns.
        mainPtyId: undefined,
        name: `${session.name} (copy)`,
        customName: session.customName ? `${session.customName} (copy)` : undefined,
        output: '',
        tasks: [],
        progress: 0,
        status: 'idle',
        process: undefined,
        agentInput: undefined,
        pluginState: {},
        editors: [],
        activeTab: 'shell',
      };
      setSessionsWithRef((prev) => {
        const idx = prev.findIndex((s) => s.id === sessionId);
        if (idx === -1) return [...prev, copy];
        return [...prev.slice(0, idx + 1), copy, ...prev.slice(idx + 1)];
      });
      setSelectedWorkspaceIdWithRef(copy.workspaceId);
      setSelectedSessionIdWithRef(copy.id);
      saveNow().catch(() => {});
    },
    [setSessionsWithRef, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef, saveNow],
  );

  const updateSession = useCallback(
    (sessionId: string, patch: Partial<ShellSession>) => {
      // Runtime churn (status/progress/tasks per output chunk) stays on the
      // interval flush; structural patches (tabs, cwd, names) persist now —
      // unless they repeat what the session already has.
      const structural = Object.keys(patch).some(
        (key) => !RUNTIME_SESSION_PATCH_KEYS.has(key as keyof ShellSession),
      );
      setSessionsWithRef((prev) => patchedIn(prev, sessionId, (s) => patched(s, patch)), structural);
    },
    [setSessionsWithRef],
  );

  /**
   * Patch a session computed from its *latest* state inside the state
   * updater, so back-to-back patches (two tabs opened before a re-render)
   * build on each other instead of the last one winning. Return null to
   * leave the session unchanged. A change persists at once (tab changes are
   * structural); a patch that changes nothing does not save.
   */
  const updateSessionWith = useCallback(
    (sessionId: string, patch: (session: ShellSession) => Partial<ShellSession> | null) => {
      setSessionsWithRef((prev) =>
        patchedIn(prev, sessionId, (s) => {
          const next = patch(s);
          return next ? patched(s, next) : s;
        }),
        true,
      );
    },
    [setSessionsWithRef],
  );

  /**
   * Merge a patch into a plugin's hosted tab set (window-level state). A
   * function patch is computed from the latest set, so back-to-back calls
   * build on each other; returning null leaves the set unchanged.
   */
  const updatePluginTabs = useCallback(
    (
      pluginId: string,
      patch: Partial<PluginTabSet> | ((set: PluginTabSet) => Partial<PluginTabSet> | null),
    ) => {
      setPluginTabsWithRef((prev) => {
        const current = prev[pluginId] ?? { editors: [] };
        const next = typeof patch === 'function' ? patch(current) : patch;
        if (!next) return prev;
        const merged = patched(current, next);
        // Same values as the set already stored: nothing to save.
        return merged === prev[pluginId] ? prev : { ...prev, [pluginId]: merged };
      }, true);
    },
    [setPluginTabsWithRef],
  );

  /**
   * Merge a patch into a plugin's app-level persisted data — the plugin-view
   * counterpart of `mergePluginState`.
   */
  const mergePluginData = useCallback(
    (key: string, patch: Record<string, unknown>) => {
      setPluginDataWithRef((prev) => {
        const current = prev[key] as Record<string, unknown> | undefined;
        // The rail order arrives from a remote as a bare list, not a record.
        const next = patched(current && !Array.isArray(current) ? current : {}, patch);
        return next === current ? prev : { ...prev, [key]: next };
      }, true);
    },
    [setPluginDataWithRef],
  );

  /**
   * Merge a per-plugin state patch into the *latest* session state inside the
   * state updater. Building the merged pluginState from a captured snapshot
   * (as a plain updateSession patch would) lets a stale update resurrect old
   * fields — e.g. a tasks update written on an older snapshot reintroducing an
   * outdated devinSessionName.
   */
  const mergePluginState = useCallback(
    (sessionId: string, stateKey: string, patch: Record<string, unknown>) => {
      setSessionsWithRef((prev) =>
        patchedIn(prev, sessionId, (s) => {
          const pluginState = (s.pluginState ?? {}) as Record<string, unknown>;
          const current = pluginState[stateKey] as Record<string, unknown> | undefined;
          const next = patched(current ?? {}, patch);
          return next === current ? s : { ...s, pluginState: { ...pluginState, [stateKey]: next } };
        }),
      );
    },
    [setSessionsWithRef],
  );

  const appendSessionOutput = useCallback((sessionId: string, text: string) => {
    if (!text) return;
    const combined = (outputsRef.current.get(sessionId) ?? '') + text;
    outputsRef.current.set(
      sessionId,
      combined.length > MAX_OUTPUT_LENGTH ? combined.slice(-MAX_OUTPUT_LENGTH) : combined,
    );
    unsavedOutputRef.current.set(sessionId, (outputStampRef.current += 1));
  }, []);

  const closeSession = useCallback(
    (sessionId: string, reason = 'unknown') => {
      axnLog('info', 'shell', `closeSession ${sessionId} (${reason})`);
      clearSessionRestoring(sessionId);
      outputsRef.current.delete(sessionId);
      unsavedOutputRef.current.delete(sessionId);
      urgentOutputRef.current.delete(sessionId);
      setSessionsWithRef((prev) => {
        const next = prev.filter((s) => s.id !== sessionId);
        if (selectedSessionIdRef.current === sessionId) {
          const fallback =
            next.find((s) => s.workspaceId === selectedWorkspaceIdRef.current)?.id ?? next[0]?.id;
          if (fallback) setSelectedSessionIdWithRef(fallback);
        }
        return next;
      });
      saveNow().catch(() => {});
    },
    [setSessionsWithRef, setSelectedSessionIdWithRef, saveNow],
  );

  const importWindowState = useCallback(
    (state: Partial<WindowState>) => {
      const importedWorkspaces =
        state.workspaces && state.workspaces.length > 0
          ? state.workspaces
          : [createDefaultWorkspace()];
      const defaultWorkspace = importedWorkspaces[0];
      const importedSessions = state.sessions && state.sessions.length > 0
        ? state.sessions
        : [createDefaultSession(defaultWorkspace.id)];
      const sanitized = importedSessions.map((s) => ({
        ...s,
        process: undefined,
        status: 'idle' as const,
        progress: 0,
        tasks: [],
        agentInput: undefined,
      }));
      const fallbackSession = sanitized[0].id;
      const selectedSessionId =
        state.selectedSessionId && sanitized.some((s) => s.id === state.selectedSessionId)
          ? state.selectedSessionId
          : fallbackSession;
      const fallbackWorkspace = defaultWorkspace.id;
      const selectedWorkspaceId =
        sanitized.find((s) => s.id === selectedSessionId)?.workspaceId ??
        (state.selectedWorkspaceId &&
        importedWorkspaces.some((w) => w.id === state.selectedWorkspaceId)
          ? state.selectedWorkspaceId
          : fallbackWorkspace);

      setWorkspacesWithRef(() => importedWorkspaces);
      urgentOutputRef.current.clear();
      const owned = takeOutputs(sanitized);
      setSessionsWithRef(() => owned);
      // A set may lack these (older files) or name only some plugins: what it
      // does not name stays as it is.
      setPluginTabsWithRef((prev) => ({ ...prev, ...state.pluginTabs }));
      setPluginDataWithRef((prev) => ({ ...prev, ...state.pluginData }));
      setSelectedWorkspaceIdWithRef(selectedWorkspaceId);
      setSelectedSessionIdWithRef(selectedSessionId);
      saveNow().catch(() => {});
    },
    [setWorkspacesWithRef, setSessionsWithRef, setPluginTabsWithRef, setPluginDataWithRef, setSelectedWorkspaceIdWithRef, setSelectedSessionIdWithRef, saveNow, takeOutputs],
  );

  return {
    workspaces,
    sessions: loaded ? sessions : NO_SESSIONS,
    selectedWorkspaceId,
    selectedSessionId,
    selectedWorkspace,
    selectedSession: loaded ? selectedSession : undefined,
    hoveredId,
    setHoveredId,
    setSelectedSessionId: selectSession,
    setSelectedWorkspaceId: selectWorkspace,
    selectNextSession,
    selectPrevSession,
    selectNextWorkspace,
    selectPrevWorkspace,
    addWorkspace,
    renameWorkspace,
    deleteWorkspace,
    toggleWorkspaceCollapsed,
    updateWorkspace,
    moveWorkspace,
    reorderWorkspace,
    moveSessionToWorkspace,
    addSession,
    adoptSession,
    renameSession,
    applySessionAutoName,
    duplicateSession,
    updateSession,
    updateSessionWith,
    mergePluginState,
    pluginTabs,
    pluginData,
    updatePluginTabs,
    mergePluginData,
    appendSessionOutput,
    sessionOutput,
    closeSession,
    loaded,
    /** The model above is `stateStore`'s — not the previous store's, nor a stand-in. */
    modelReady: loaded && modelStore === stateStore,
    loadError,
    retryLoad: () => setLoadAttempt((n) => n + 1),
    /** Give up on the unreadable state: a new window that replaces it. */
    startFresh: () => {
      startFreshRef.current = true;
      setLoadAttempt((n) => n + 1);
    },
    /** Something has been loaded: show the app, not the start screen. */
    booted: loadedStore !== null,
    startedEmpty,
    // Callers outside save before a close, a reload or a hand-over to
    // another window: output goes along.
    saveNow: saveAllNow,
    importWindowState,
    stateNotice: saveFailureNotice ?? stateNotice,
    dismissStateNotice: () => (saveFailureNotice ? setSaveFailureNotice(null) : setStateNotice(null)),
  };
}
