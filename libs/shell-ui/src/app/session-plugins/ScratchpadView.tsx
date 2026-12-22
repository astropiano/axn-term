import { t } from '@lingui/core/macro';
import { Fold, surfaceRef } from '../../motion';
import { FoldChevron } from '../FoldChevron';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Dropdown } from '../Dropdown';
import { PanelHeader, PanelHeaderButton } from '../PanelHeader';
import { PanelSearch } from '../SessionPanel';
import { ScratchpadCleanupModal } from '../ScratchpadCleanupModal';
import { FileText, Folder, NotebookPen, RefreshCw, Trash2 } from 'lucide-react';
import { relativeAgo } from './relativeTime';
import {
  dedupeEntries,
  filterEntries,
  groupByRepo,
  repoNames,
  trashScript,
  type DraftEntry,
  type RepoDrafts,
} from './scratchpadDrafts';
import type {
  PluginApi,
  SessionViewContext,
} from './plugin';
import type { ShellSession } from '../../types';

import { DraftMenu, isAbsoluteDir, type OpenKind, listDrafts, resolveScratchpad } from './scratchpad';

type Ctx = SessionViewContext & PluginApi;

// ---------------------------------------------------------------------------
// Full-area view — drafts across every open session's repo, by repo name
// ---------------------------------------------------------------------------


/**
 * The view's data lives at module level, like the Docker view's list: leaving
 * the view and coming back shows the last scan at once and only rescans in
 * the background once it is older than `DRAFTS_STALE_MS` (or the set of
 * sessions changed).
 */
const DRAFTS_STALE_MS = 30_000;
interface DraftsStore {
  key: string;
  entries: DraftEntry[] | null;
  fetchedAt: number;
  loading: boolean;
}
let draftsStore: DraftsStore = { key: '', entries: null, fetchedAt: 0, loading: false };
const draftsListeners = new Set<() => void>();
const collapsedRepos = new Set<string>();
let scanInFlight: Promise<void> | null = null;

function setDraftsStore(next: Partial<DraftsStore>) {
  draftsStore = { ...draftsStore, ...next };
  for (const listener of draftsListeners) listener();
}

/** Test seam: forget the cached scan and the collapsed repos. */
export function resetScratchpadCache() {
  scanInFlight = null;
  collapsedRepos.clear();
  setDraftsStore({ key: '', entries: null, fetchedAt: 0, loading: false });
}

function useDraftsStore(): DraftsStore {
  return useSyncExternalStore(
    (listener) => {
      draftsListeners.add(listener);
      return () => draftsListeners.delete(listener);
    },
    () => draftsStore,
  );
}

function useCollapsed(repo: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      draftsListeners.add(listener);
      return () => draftsListeners.delete(listener);
    },
    () => collapsedRepos.has(repo),
  );
}

function toggleCollapsed(repo: string) {
  if (collapsedRepos.has(repo)) collapsedRepos.delete(repo);
  else collapsedRepos.add(repo);
  setDraftsStore({});
}

async function scanDrafts(
  sessions: ShellSession[],
  apiFor: (sessionId: string) => Ctx | undefined,
): Promise<DraftEntry[]> {
  const seen = new Set<string>();
  const found: DraftEntry[] = [];
  for (const s of sessions) {
    const api = apiFor(s.id);
    if (!api) continue;
    const loc = await resolveScratchpad(api);
    if (!loc || seen.has(loc.repoRoot)) continue;
    seen.add(loc.repoRoot);
    for (const d of await listDrafts(api, loc, true)) {
      found.push({
        repo: loc.project,
        dir: d.dir,
        inRepo: !isAbsoluteDir(d.dir),
        name: d.name,
        path: d.path,
        modifiedAt: d.modifiedAt,
        sessionId: s.id,
      });
    }
  }
  return dedupeEntries(found);
}

/** Rescan; one scan at a time. The previous result stays on screen meanwhile. */
function refreshDrafts(
  key: string,
  sessions: ShellSession[],
  apiFor: (sessionId: string) => Ctx | undefined,
): Promise<void> {
  scanInFlight ??= (async () => {
    setDraftsStore({ loading: true });
    try {
      const entries = await scanDrafts(sessions, apiFor);
      setDraftsStore({ key, entries, fetchedAt: Date.now() });
    } finally {
      scanInFlight = null;
      setDraftsStore({ loading: false });
    }
  })();
  return scanInFlight;
}

/** While the view is open it rescans this often, in seconds. */
const VIEW_REFRESH_SECONDS = 60;
/** The saved snapshot keeps at most this many drafts. */
const SNAPSHOT_MAX = 500;

interface DraftsSnapshot {
  key: string;
  fetchedAt: number;
  entries: DraftEntry[];
}

export function ScratchpadView({
  sessions,
  sessionApi,
  openTab,
  appState,
  updateAppState,
}: {
  sessions: ShellSession[];
  sessionApi: (sessionId: string) => Ctx | undefined;
  /** Opens a tab inside this view (the plugin hosts tabs). */
  openTab?: (tab: { path: string; kind: 'editor' | 'browser' | 'preview' }) => void;
  appState?: unknown;
  updateAppState?: (patch: Record<string, unknown>) => void;
}) {
  const state = (appState ?? {}) as { query?: string; repo?: string | null; snapshot?: DraftsSnapshot };
  const query = state.query ?? '';
  const [localQuery, setLocalQuery] = useState(query);
  const [localRepo, setLocalRepo] = useState<string | null>(state.repo ?? null);
  const setQuery = (v: string) => {
    setLocalQuery(v);
    updateAppState?.({ query: v });
  };
  const setRepo = (v: string | null) => {
    setLocalRepo(v);
    updateAppState?.({ repo: v });
  };
  const [cleanup, setCleanup] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: DraftEntry } | null>(null);
  const store = useDraftsStore();
  const sessionApiRef = useRef(sessionApi);
  sessionApiRef.current = sessionApi;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const sessionsKey = sessions.map((s) => `${s.id}:${s.repo?.root ?? ''}`).join('|');

  const load = useCallback(
    () =>
      refreshDrafts(sessionsKey, sessionsRef.current, (id) => sessionApiRef.current(id)),
    [sessionsKey],
  );

  // Refresh only while the view is open: now if the list is stale, then on an
  // interval. The last result stays cached (in memory, and in the saved
  // snapshot for the first open after a restart), so opening never starts empty.
  useEffect(() => {
    const fresh = draftsStore.key === sessionsKey && Date.now() - draftsStore.fetchedAt < DRAFTS_STALE_MS;
    if (!fresh) void load();
    const timer = window.setInterval(() => void load(), VIEW_REFRESH_SECONDS * 1000);
    return () => window.clearInterval(timer);
  }, [load, sessionsKey]);

  // Save each new result so the next app start can show it at once.
  const persisted = useRef<string | null>(null);
  useEffect(() => {
    if (!store.entries || store.fetchedAt === 0) return;
    const entries = store.entries.slice(0, SNAPSHOT_MAX);
    const json = JSON.stringify(entries);
    if (json === persisted.current) return;
    persisted.current = json;
    updateAppState?.({ snapshot: { key: store.key, fetchedAt: store.fetchedAt, entries } satisfies DraftsSnapshot });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.fetchedAt]);

  // The last scan wins over the saved one; either is shown while a rescan runs.
  const saved = state.snapshot;
  const entries = store.entries ?? saved?.entries ?? null;
  const lastFetchedAt = store.fetchedAt || saved?.fetchedAt || 0;
  const repos = entries ? repoNames(entries) : [];
  // The repo filter is only offered — and only applied — when there is a choice.
  const activeRepo = repos.length > 1 && localRepo !== null && repos.includes(localRepo) ? localRepo : null;
  const visible = entries ? filterEntries(entries, localQuery, activeRepo) : [];
  const groups = groupByRepo(visible);
  const now = Date.now();

  const open = (entry: DraftEntry, kind: OpenKind) => openTab?.({ path: entry.path, kind });

  const trash = async (picked: DraftEntry[]) => {
    const api = picked.length ? sessionApi(picked[0].sessionId) : undefined;
    if (!api) throw new Error('No session available to run the cleanup.');
    await api.exec(trashScript(picked.map((e) => e.path)));
    setCleanup(false);
    await load();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader icon={<NotebookPen />} title={t`Scratchpad`}>
        <div className="min-w-0 flex-1">
          <PanelSearch value={localQuery} onChange={setQuery} placeholder={t`Filter drafts…`} />
        </div>
        {repos.length > 1 && (
          <Dropdown
            ariaLabel="Repo"
            value={activeRepo ?? ''}
            onChange={(v) => setRepo(v || null)}
            options={[{ value: '', label: 'All repos' }, ...repos.map((r) => ({ value: r, label: r }))]}
            className="w-40"
          />
        )}
        <span className="text-[11px] text-[var(--text-secondary)]" data-tip="drafts shown / total">
          {entries ? `${visible.length}/${entries.length}` : ''}
        </span>
        {lastFetchedAt > 0 && (
          <span className="text-[11px] text-[var(--text-secondary)]">
            updated {relativeAgo(lastFetchedAt, now)}
          </span>
        )}
        <PanelHeaderButton title={t`Refresh`} onClick={() => void load()}>
          <RefreshCw className={`h-3.5 w-3.5 ${store.loading ? 'animate-spin' : ''}`} />
        </PanelHeaderButton>
        <PanelHeaderButton title={t`Clean up old drafts…`} onClick={() => setCleanup(true)}>
          <Trash2 className="h-3.5 w-3.5" />
        </PanelHeaderButton>
      </PanelHeader>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {entries === null ? (
          <div className="p-4 text-xs text-[var(--text-secondary)]">Scanning session repos…</div>
        ) : entries.length === 0 ? (
          <div className="p-4 text-xs text-[var(--text-secondary)]">
            No drafts — create one from a session's menu or with `axn-scratch new &lt;name&gt;`.
          </div>
        ) : groups.length === 0 ? (
          <div className="p-4 text-xs italic text-[var(--text-secondary)]">No draft matches the filter.</div>
        ) : (
          <div ref={surfaceRef('content')}>
            {groups.map((g) => (
              <RepoGroup key={g.repo} group={g} now={now} onOpen={open} onMenu={setMenu} />
            ))}
          </div>
        )}
        {store.loading && entries !== null && (
          <div className="px-3 text-[11px] italic text-[var(--text-secondary)]">refreshing…</div>
        )}
      </div>

      {menu && (
        <DraftMenu
          x={menu.x}
          y={menu.y}
          path={menu.entry.path}
          onClose={() => setMenu(null)}
          openAs={(kind) => open(menu.entry, kind)}
        />
      )}

      {cleanup && entries && (
        <ScratchpadCleanupModal
          entries={activeRepo ? entries.filter((e) => e.repo === activeRepo) : entries}
          scope={activeRepo ?? 'all repos'}
          onCancel={() => setCleanup(false)}
          onConfirm={trash}
        />
      )}
    </div>
  );
}

/** One repo's drafts under a collapsible header, in the Docker view's list style. */
function RepoGroup({
  group,
  now,
  onOpen,
  onMenu,
}: {
  group: RepoDrafts;
  now: number;
  onOpen: (entry: DraftEntry, kind: OpenKind) => void;
  onMenu: (menu: { x: number; y: number; entry: DraftEntry }) => void;
}) {
  const collapsed = useCollapsed(group.repo);
  return (
    <div>
      <button
        type="button"
        onClick={() => toggleCollapsed(group.repo)}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-1 px-2 pb-0.5 pt-1 text-[11px] font-semibold text-[var(--text-secondary)]"
      >
        <FoldChevron open={!collapsed} />
        <Folder className="h-3 w-3" />
        {group.repo}
        <span className="font-normal">{group.entries.length}</span>
      </button>
      <Fold open={!collapsed} className="border-l border-[var(--border)]" style={{ marginLeft: '14px' }}>
        {group.entries.map((f) => (
          <button
            key={f.path}
            type="button"
            onClick={() => onOpen(f, 'preview')}
            onContextMenu={(e) => {
              e.preventDefault();
              onMenu({ x: e.clientX, y: e.clientY, entry: f });
            }}
            data-tip={f.path}
            className="flex w-full items-center gap-2 px-3 py-1 text-left text-xs hover:bg-[var(--surface)]"
          >
            <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">{f.name}</span>
            <span className="hidden w-32 shrink-0 truncate text-[11px] text-[var(--text-secondary)] sm:block">
              {f.inRepo ? f.dir : 'central'}
            </span>
            <span className="w-16 shrink-0 text-right text-[11px] text-[var(--text-tertiary)]">
              {f.modifiedAt !== undefined ? relativeAgo(f.modifiedAt, now) : ''}
            </span>
          </button>
        ))}
      </Fold>
    </div>
  );
}

