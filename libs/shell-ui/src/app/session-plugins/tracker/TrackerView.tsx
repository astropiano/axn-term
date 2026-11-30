import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import { ExternalLink, FolderGit2, Inbox, KanbanSquare, List, RefreshCw, Search, Shapes, Tag, User, UserCheck, X } from 'lucide-react';
import { fieldClass, ghostButtonClass, quietButtonClass } from '../../chromeStyles';
import { Dropdown } from '../../Dropdown';
import { PanelHeader, PanelHeaderButton, PanelHeaderSpacer } from '../../PanelHeader';
import { usePluginSettings } from '../../PluginSettingsProvider';
import { textTargetActions } from '../../textTargets';
import { shellServices } from '../../../services';
import { sessionDisplayName, type ShellSession } from '../../../types';
import type { PluginSettings } from '../../pluginSettings';
import { BoardSkeleton, BoardView, NO_STATUS_ID } from './BoardView';
import { FacetMenu, ToggleChip } from './FilterBar';
import { ListSkeleton, ListView } from './ListView';
import { DetailDrawer } from './DetailDrawer';
import { InboxSkeleton, InboxView, inboxGroup, type InboxFilter } from './InboxView';
import {
  boardFacets,
  filterTerm,
  parseFilter,
  setFilterTerm,
  trackerProviders,
  withPlacement,
  type SortOrder,
  type Board,
  type BoardColumn,
  type BoardRef,
  type ItemDetail,
  type TodoEntry,
  type TrackerItem,
  type TrackerProvider,
} from './model';
import { Segmented } from './parts';
import { invalidate, load, patch, peek, useResource } from './store';
import { sessionItemKeys } from './sessions';

export type TrackerMode = 'inbox' | 'board';

export interface TrackerAppState {
  provider?: string;
  mode?: TrackerMode;
  /** Last board per provider. */
  boards?: Record<string, string>;
  /** Board shown as lanes or as a grouped list. */
  layout?: 'board' | 'list';
  sort?: SortOrder;
  hideEmpty?: boolean;
  /** Collapsed column ids per board key. */
  collapsed?: Record<string, string[]>;
}

const BOARDS_TTL = 10 * 60_000;
const BOARD_TTL = 60_000;
const TODOS_TTL = 45_000;
const DETAIL_TTL = 30_000;

const openExternal = (url: string) =>
  (shellServices()?.openExternal ?? ((u: string) => window.open(u, '_blank', 'noopener')))(url);

export function enabledProviders(settings: PluginSettings): TrackerProvider[] {
  return trackerProviders().filter((p) => p.enabled(settings));
}

export const todosKey = (p: TrackerProvider) => `todos:${p.id}`;

/** The todos loader the rail badge and the inbox share. */
export const todosLoader = (p: TrackerProvider, settings: PluginSettings) => () => p.listTodos!(settings);

/** Branch-safe worktree key: `issue-12` for forge items (the gh-issues convention), the Jira key otherwise. */
export function worktreeKey(item: TrackerItem): string {
  const m = /[#!](\d+)$/.exec(item.ref);
  return m ? `${item.kind === 'pull' ? 'mr' : 'issue'}-${m[1]}` : item.ref;
}

export function TrackerView({
  appState,
  updateAppState,
  sessions,
  selectedSessionId,
  selectSession,
  close,
}: {
  appState: TrackerAppState;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessions: ShellSession[];
  selectedSessionId?: string;
  selectSession: (id: string) => void;
  close: () => void;
}) {
  const { pluginSettings: settings } = usePluginSettings();
  const providers = enabledProviders(settings);
  const provider = providers.find((p) => p.id === appState.provider) ?? providers[0];
  const sk = provider?.settingsKey?.(settings) ?? '';
  const supportsBoard = !!provider?.listBoards;
  const supportsInbox = !!provider?.listTodos;
  const mode: TrackerMode =
    (appState.mode === 'board' && supportsBoard) || !supportsInbox ? 'board' : 'inbox';

  const [filter, setFilter] = useState('');
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('all');
  const [selected, setSelected] = useState<{ key: string; item?: TrackerItem; todoId?: string } | undefined>();
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();

  const boards = useResource<BoardRef[]>(
    provider && supportsBoard ? `boards:${provider.id}` : undefined,
    () => provider!.listBoards!(settings),
    { ttl: BOARDS_TTL, sk },
  );
  const boardId = appState.boards?.[provider?.id ?? ''];
  const boardRef = boards.data?.find((b) => b.id === boardId) ?? boards.data?.[0];
  const boardKey = provider && boardRef && mode === 'board' ? `board:${provider.id}:${boardRef.id}` : undefined;
  const board = useResource<Board>(boardKey, (progress) => provider!.loadBoard!(boardRef!, settings, progress), {
    ttl: BOARD_TTL,
    poll: BOARD_TTL,
    sk,
  });
  const todos = useResource<TodoEntry[]>(
    provider && supportsInbox && mode === 'inbox' ? todosKey(provider) : undefined,
    todosLoader(provider!, settings),
    { ttl: TODOS_TTL, poll: TODOS_TTL, sk },
  );
  const detailKey = provider && selected?.key && provider.loadDetail ? `detail:${provider.id}:${selected.key}` : undefined;
  const detail = useResource<ItemDetail>(detailKey, () => provider!.loadDetail!(selected!.key, settings), {
    ttl: DETAIL_TTL,
    sk,
  });

  const linked = useMemo(() => sessionItemKeys(sessions, settings), [sessions, settings]);
  const linkedKeys = useMemo(() => new Set(linked.keys()), [linked]);

  const terms = useMemo(() => parseFilter(filter), [filter]);
  const facets = useMemo(() => boardFacets(board.data?.items ?? []), [board.data?.items]);
  const layout = appState.layout ?? 'board';
  const sort: SortOrder = appState.sort ?? 'board';
  const collapsed = useMemo(() => new Set(boardKey ? (appState.collapsed?.[boardKey] ?? []) : []), [appState.collapsed, boardKey]);
  const filterInput = useRef<HTMLInputElement>(null);

  // A stable card handler, so memoised cards skip re-rendering.
  const openItemRef = useRef<(item: TrackerItem) => void>(() => {});
  const openItem = useCallback((item: TrackerItem) => openItemRef.current(item), []);
  const refreshRef = useRef<() => void>(() => {});

  // `/` focuses the filter, `r` refreshes, Esc closes the drawer — outside text fields.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || el?.closest('input, textarea, [contenteditable="true"], .xterm')) return;
      if (e.key === '/') {
        e.preventDefault();
        filterInput.current?.focus();
      } else if (e.key === 'r') refreshRef.current();
      else if (e.key === 'Escape') setSelected(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!provider) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
        <PanelHeader icon={<KanbanSquare />} title={t`Tracker`}>
          <PanelHeaderSpacer />
          <PanelHeaderButton title={t`Close`} onClick={close}>
            <X className="h-3.5 w-3.5" />
          </PanelHeaderButton>
        </PanelHeader>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          <KanbanSquare className="h-6 w-6 text-[var(--text-tertiary)]" />
          <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`No tracker is connected`}</p>
          <p className="max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">
            {t`Turn on GitHub or GitLab in the tracker section of Settings → Plugins (they use your gh / glab login), or set up the Jira plugin.`}
          </p>
        </div>
      </div>
    );
  }

  const setMode = (m: TrackerMode) => updateAppState({ mode: m });
  const setProvider = (id: string) => {
    setSelected(undefined);
    setFilter('');
    updateAppState({ provider: id });
  };
  const setBoard = (id: string) => {
    setSelected(undefined);
    updateAppState({ boards: { ...(appState.boards ?? {}), [provider.id]: id } });
  };

  openItemRef.current = (item) =>
    item.kind === 'draft' || !provider.loadDetail
      ? item.url && openExternal(item.url)
      : setSelected((cur) => (cur?.key === item.key ? undefined : { key: item.key, item }));
  const toggleLane = (columnId: string) => {
    if (!boardKey) return;
    const next = new Set(collapsed);
    if (next.has(columnId)) next.delete(columnId);
    else next.add(columnId);
    updateAppState({ collapsed: { ...(appState.collapsed ?? {}), [boardKey]: [...next] } });
  };
  const setTerm = (key: string, value: string | undefined) => setFilter((f) => setFilterTerm(f, key, value));

  const fail = (e: unknown) => setBanner(String(e instanceof Error ? e.message : e).slice(0, 300));

  const move = async (item: TrackerItem, column: BoardColumn) => {
    if (!boardKey || !board.data || !provider.moveItem) return;
    const before = board.data;
    setBanner(undefined);
    setPending((s) => new Set(s).add(item.key));
    patch<Board>(boardKey, (b) => withPlacement(b, item.key, column.id, column.category));
    try {
      await provider.moveItem(before, item, column, settings);
      invalidate(`detail:${provider.id}:${item.key}`);
      // Confirm with the tracker's view of the board (labels, automations).
      void load(boardKey, (progress) => provider.loadBoard!(before.ref, settings, progress), { ttl: BOARD_TTL, sk, force: true });
    } catch (e) {
      patch<Board>(boardKey, () => before);
      fail(e);
    } finally {
      setPending((s) => {
        const n = new Set(s);
        n.delete(item.key);
        return n;
      });
    }
  };

  const markDone = async (todo: TodoEntry) => {
    if (!provider.markTodoDone) return;
    setDone((s) => new Set(s).add(todo.id));
    try {
      await provider.markTodoDone(todo, settings);
      patch<TodoEntry[]>(todosKey(provider), (list) => list.filter((x) => x.id !== todo.id));
    } catch (e) {
      fail(e);
    } finally {
      setDone((s) => {
        const n = new Set(s);
        n.delete(todo.id);
        return n;
      });
    }
  };

  const refreshDetailAndLists = () => {
    if (detailKey) void load(detailKey, () => provider.loadDetail!(selected!.key, settings), { ttl: DETAIL_TTL, sk, force: true });
    invalidate(`board:${provider.id}:`);
    invalidate(todosKey(provider));
    if (mode === 'board') board.reload();
    else todos.reload();
  };
  refreshRef.current = refreshDetailAndLists;

  const run = (name: string, fn: () => Promise<void>) => async () => {
    setBusy(name);
    try {
      await fn();
      refreshDetailAndLists();
    } finally {
      setBusy(undefined);
    }
  };

  const shownItem = detail.data?.item ?? selected?.item;
  const startWorktree = () => {
    if (!shownItem) return;
    const origin = selectedSessionId ?? sessions[0]?.id;
    const action = textTargetActions(
      { kind: 'ticket', key: worktreeKey(shownItem), url: shownItem.url, source: 'tracker', summary: shownItem.title },
      origin,
    ).find((a) => a.id === 'start-worktree');
    if (!action) {
      setBanner(t`Enable the worktrees plugin and open a session to start a worktree.`);
      return;
    }
    void action.run();
  };
  const sessionsOf = shownItem ? (linked.get(shownItem.key) ?? []) : [];

  const unreadCount = (todos.data ?? []).filter((x) => x.unread).length;
  const counts = (f: InboxFilter) => (todos.data ?? []).filter((x) => f === 'all' || inboxGroup(x) === f).length;
  const reloading = mode === 'board' ? board.loading || boards.loading : todos.loading;
  // Pages still arriving for a board on screen (first load of a big board).
  const boardFilling = board.loading && !!board.data?.truncated;
  const boardTotal = board.data ? Math.max(board.data.total ?? 0, board.data.items.length) : 0;
  const filterKey = `${boardKey}|${filter}|${sort}`;
  const assigneeValue = filterTerm(filter, 'assignee');
  const anyFilter = terms.length > 0;
  const placementOf = selected && board.data ? board.data.placement[selected.key] : undefined;
  const listError = mode === 'board' ? (boards.error ?? board.error) : todos.error;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader icon={<KanbanSquare />} title={t`Tracker`}>
        {providers.length > 1 && (
          <Segmented
            ariaLabel={t`Tracker`}
            value={provider.id}
            onChange={setProvider}
            options={providers.map((p) => ({ value: p.id, label: p.name }))}
          />
        )}
        {supportsInbox && supportsBoard && (
          <Segmented
            ariaLabel={t`View`}
            value={mode}
            onChange={setMode}
            options={[
              { value: 'inbox', label: t`Inbox`, icon: <Inbox />, count: mode === 'inbox' ? unreadCount : undefined },
              { value: 'board', label: t`Board`, icon: <KanbanSquare /> },
            ]}
          />
        )}
        <PanelHeaderSpacer />
        <label className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-[var(--text-tertiary)]" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
            ref={filterInput}
            placeholder={mode === 'board' ? t`Filter — try label:bug is:pr` : t`Filter to-dos`}
            aria-label={t`Filter`}
            className={`${fieldClass} w-64 !pl-7`}
            title={t`Press / to focus. Qualifiers: assignee:@me, label:, repo:, type:, status:, is:open|closed|pr|issue — prefix - to exclude.`}
          />
        </label>
        <PanelHeaderButton title={t`Refresh`} onClick={refreshDetailAndLists}>
          <RefreshCw className={`h-3.5 w-3.5 ${reloading ? 'animate-spin' : ''}`} />
        </PanelHeaderButton>
        <PanelHeaderButton title={t`Close`} onClick={close}>
          <X className="h-3.5 w-3.5" />
        </PanelHeaderButton>
      </PanelHeader>

      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 px-3 py-1.5">
        {mode === 'board' ? (
          <>
            {boards.data && boards.data.length > 0 && boardRef && (
              <Dropdown
                ariaLabel={t`Board`}
                value={boardRef.id}
                onChange={setBoard}
                widthClass="w-72"
                options={boards.data.map((b) => ({ value: b.id, label: b.scope ? `${b.title} · ${b.scope}` : b.title }))}
              />
            )}
            <Segmented
              ariaLabel={t`Layout`}
              value={layout}
              onChange={(v) => updateAppState({ layout: v })}
              options={[
                { value: 'board', label: t`Board`, icon: <KanbanSquare /> },
                { value: 'list', label: t`List`, icon: <List /> },
              ]}
            />
            <span className="mx-0.5 h-4 w-px bg-[var(--hairline)]" aria-hidden />
            {board.data?.viewer && (
              <ToggleChip
                label={t`Mine`}
                icon={<UserCheck />}
                on={assigneeValue === '@me'}
                onChange={(on) => setTerm('assignee', on ? '@me' : undefined)}
              />
            )}
            <FacetMenu
              label={t`Assignee`}
              icon={<User />}
              value={assigneeValue === '@me' && board.data?.viewer ? undefined : assigneeValue}
              facets={facets.assignees}
              extra={[{ value: 'none', label: t`Unassigned` }]}
              onPick={(v) => setTerm('assignee', v)}
            />
            <FacetMenu
              label={t`Label`}
              icon={<Tag />}
              value={filterTerm(filter, 'label')}
              facets={facets.labels}
              extra={[{ value: 'none', label: t`No label` }]}
              onPick={(v) => setTerm('label', v)}
            />
            {facets.projects.length > 1 && (
              <FacetMenu
                label={t`Repository`}
                icon={<FolderGit2 />}
                value={filterTerm(filter, 'repo')}
                facets={facets.projects}
                onPick={(v) => setTerm('repo', v)}
              />
            )}
            {facets.types.length > 1 && (
              <FacetMenu label={t`Type`} icon={<Shapes />} value={filterTerm(filter, 'type')} facets={facets.types} onPick={(v) => setTerm('type', v)} />
            )}
            {anyFilter && (
              <button type="button" className={quietButtonClass} onClick={() => setFilter('')}>
                {t`Clear`}
              </button>
            )}
            <span className="flex-1" />
            {board.data && (
              <span className="flex items-center gap-1.5 text-[11px] tabular-nums text-[var(--text-tertiary)]" aria-live="polite">
                {boardFilling ? (
                  <>
                    <RefreshCw className="h-3 w-3 animate-spin" />
                    {board.data.total
                      ? t`Loading ${board.data.items.length.toLocaleString()} of ${boardTotal.toLocaleString()}`
                      : t`Loading ${board.data.items.length.toLocaleString()}…`}
                  </>
                ) : (
                  t`${board.data.items.length.toLocaleString()} items`
                )}
              </span>
            )}
            <Dropdown<SortOrder>
              ariaLabel={t`Sort`}
              value={sort}
              onChange={(v) => updateAppState({ sort: v })}
              widthClass="w-48"
              options={[
                { value: 'board', label: t`Board order` },
                { value: 'updated', label: t`Recently updated` },
                { value: 'oldest', label: t`Least recently updated` },
                { value: 'ref', label: t`Number` },
                { value: 'title', label: t`Title` },
              ]}
            />
            <ToggleChip label={t`Hide empty`} on={!!appState.hideEmpty} onChange={(on) => updateAppState({ hideEmpty: on })} />
            {boardRef?.url && (
              <button
                type="button"
                className={ghostButtonClass}
                onClick={() => openExternal(boardRef.url!)}
                data-tip={t`Open in ${provider.name}`}
                aria-label={t`Open in ${provider.name}`}
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
          </>
        ) : (
          <Segmented
            ariaLabel={t`Inbox filter`}
            value={inboxFilter}
            onChange={setInboxFilter}
            options={[
              { value: 'all', label: t`All`, count: counts('all') },
              { value: 'review', label: t`Reviews`, count: counts('review') },
              { value: 'assigned', label: t`Assigned`, count: counts('assigned') },
              { value: 'mentioned', label: t`Mentions`, count: counts('mentioned') },
              { value: 'other', label: t`Other`, count: counts('other') },
            ]}
          />
        )}
      </div>

      {(banner || listError) && (
        <div role="alert" className="mx-3 mb-2 flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--fill-attention)] px-3 py-2 text-xs text-[var(--text-primary)]">
          <span className="min-w-0 flex-1 break-words">{banner ?? listError}</span>
          <button type="button" className={ghostButtonClass} onClick={() => (banner ? setBanner(undefined) : refreshDetailAndLists())} aria-label={banner ? t`Dismiss` : t`Retry`} data-tip={banner ? t`Dismiss` : t`Retry`}>
            {banner ? <X className="h-3.5 w-3.5" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {mode === 'board' ? (
            board.data ? (
              layout === 'list' ? (
                <ListView
                  board={board.data}
                  terms={terms}
                  filterKey={filterKey}
                  sort={sort}
                  loading={boardFilling}
                  collapsed={collapsed}
                  hideEmpty={!!appState.hideEmpty}
                  selectedKey={selected?.key}
                  pendingKeys={pending}
                  linkedKeys={linkedKeys}
                  onToggleGroup={toggleLane}
                  onOpen={openItem}
                />
              ) : (
                <BoardView
                  board={board.data}
                  terms={terms}
                  filterKey={filterKey}
                  sort={sort}
                  loading={boardFilling}
                  collapsed={collapsed}
                  hideEmpty={!!appState.hideEmpty}
                  selectedKey={selected?.key}
                  pendingKeys={pending}
                  linkedKeys={linkedKeys}
                  canMove={!!provider.moveItem}
                  onToggleLane={toggleLane}
                  onOpen={openItem}
                  onMove={(item, column) => void move(item, column)}
                />
              )
            ) : boards.data && boards.data.length === 0 ? (
              <EmptyBoards provider={provider} />
            ) : listError ? null : layout === 'list' ? (
              <ListSkeleton />
            ) : (
              <BoardSkeleton />
            )
          ) : todos.data ? (
            <div className="axn-tracker-scroll min-h-0 flex-1 overflow-y-auto">
              <InboxView
                todos={todos.data}
                filter={inboxFilter}
                text={filter}
                selectedId={selected?.todoId}
                doneIds={done}
                canDone={!!provider.markTodoDone}
                onOpen={(td) =>
                  td.itemKey && provider.loadDetail
                    ? setSelected({ key: td.itemKey, todoId: td.id })
                    : td.url && openExternal(td.url)
                }
                onDone={(td) => void markDone(td)}
                onBrowser={openExternal}
              />
            </div>
          ) : listError ? null : (
            <InboxSkeleton />
          )}
        </div>

        {selected && (
          <DetailDrawer
            key={provider.id}
            item={selected.item}
            detail={detail.data}
            loading={detail.loading}
            error={detail.error}
            busy={busy}
            onClose={() => setSelected(undefined)}
            onRetry={() => detail.reload()}
            actions={{
              onBrowser: openExternal,
              onCopy: (text) => void shellServices()?.copyText(text),
              onStartWorktree: sessions.length > 0 ? startWorktree : undefined,
              onAssign: provider.assignMe ? (assign) => run('assign', () => provider.assignMe!(selected.key, assign, settings))() : undefined,
              onTransition: provider.transition ? (id) => run('transition', () => provider.transition!(selected.key, id, settings))() : undefined,
              board:
                mode === 'board' && board.data && placementOf !== undefined && provider.moveItem
                  ? {
                      columns: board.data.columns.filter((c) => c.droppable || c.id === placementOf).filter((c) => c.id !== NO_STATUS_ID || placementOf === NO_STATUS_ID),
                      current: placementOf,
                      onMove: (id) => {
                        const col = board.data!.columns.find((c) => c.id === id);
                        const it = board.data!.items.find((i) => i.key === selected.key);
                        if (col && it) void move(it, col);
                      },
                    }
                  : undefined,
              onComment: provider.addComment ? (body) => run('comment', () => provider.addComment!(selected.key, body, settings))() : undefined,
            }}
            sessions={sessionsOf.map((s) => ({
              id: s.id,
              label: sessionDisplayName(s),
              branch: s.repo?.branch ?? undefined,
              onSelect: () => selectSession(s.id),
            }))}
          />
        )}
      </div>
    </div>
  );
}

function EmptyBoards({ provider }: { provider: TrackerProvider }) {
  const hint =
    provider.id === 'gitlab'
      ? t`List the projects or groups whose boards you want under gitlab-boards in the tracker settings.`
      : provider.id === 'jira'
        ? t`No board was found for the Jira project keys in your jira settings.`
        : t`Create a project on GitHub — its Status field becomes the board's columns.`;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
      <KanbanSquare className="h-6 w-6 text-[var(--text-tertiary)]" />
      <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`No boards yet`}</p>
      <p className="max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">{hint}</p>
    </div>
  );
}

/** Unread to-dos across providers — the rail badge. */
export function unreadTodos(settings: PluginSettings): number {
  let n = 0;
  for (const p of enabledProviders(settings)) {
    if (!p.listTodos) continue;
    const res = peek<TodoEntry[]>(todosKey(p));
    if (res.sk !== (p.settingsKey?.(settings) ?? '')) continue;
    n += (res.data ?? []).filter((x) => x.unread).length;
  }
  return n;
}
