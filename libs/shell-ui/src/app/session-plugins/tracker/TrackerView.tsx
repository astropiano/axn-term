import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { CheckCheck, ExternalLink, FolderGit2, Inbox, KanbanSquare, List, ListTodo, RefreshCw, Search, Shapes, Tag, User, UserCheck, X } from 'lucide-react';
import { fieldClass, ghostButtonClass, quietButtonClass, secondaryButtonClass } from '../../chromeStyles';
import { Dropdown } from '../../Dropdown';
import { PanelHeader, PanelHeaderButton, PanelHeaderSpacer } from '../../PanelHeader';
import { usePluginSettings } from '../../PluginSettingsProvider';
import { textTargetActions } from '../../textTargets';
import { shellServices } from '../../../services';
import { sessionDisplayName, type ShellSession } from '../../../types';
import { BoardSkeleton, BoardView, NO_STATUS_ID } from './BoardView';
import { FacetMenu, ToggleChip } from './FilterBar';
import { ListSkeleton, ListView } from './ListView';
import { DetailDrawer } from './DetailDrawer';
import { InboxSkeleton, InboxView, inboxIn, inboxShown, type InboxFilter } from './InboxView';
import {
  boardColumns,
  backlogAsBoard,
  boardFacets,
  filterTerm,
  matchesFilter,
  sortItems,
  parseFilter,
  setFilterTerm,
  withPlacement,
  type SortOrder,
  type Board,
  type BoardColumn,
  type BoardRef,
  type ItemDetail,
  type LinkedSession,
  type SessionJumpApi,
  type SwimlaneKey,
  type StateCategory,
  type TodoEntry,
  type TrackerItem,
  type TrackerProvider,
} from './model';
import { Segmented } from './parts';
import { invalidate, load, patch, peek, useResource } from './store';
import { sessionChipLabels, sessionItemKeys } from './sessions';
import { todosKey, todosLoader } from './todos';

export { todosKey, todosLoader, unreadTodos } from './todos';

export type TrackerMode = 'inbox' | 'board';

/** A tracker plugin's view state (persisted per plugin). */
export interface TrackerAppState {
  mode?: TrackerMode;
  /** Last board per provider id. */
  boards?: Record<string, string>;
  /** Board shown as lanes or as a grouped list. */
  /** `backlog` where the tracker keeps one apart from the board (Jira), shown left of Board and List. */
  layout?: 'backlog' | 'board' | 'list';
  /** The board's swimlanes: `board` = as configured on the board itself (default where it has some), else a grouping. */
  swimlanes?: SwimlaneKey | 'board';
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

/** Branch-safe worktree key: `issue-12` for forge items (the gh-issues convention), the Jira key otherwise. */
export function worktreeKey(item: TrackerItem): string {
  const m = /[#!](\d+)$/.exec(item.ref);
  return m ? `${item.kind === 'pull' ? 'mr' : 'issue'}-${m[1]}` : item.ref;
}

export interface TrackerViewProps {
  /** The tracker this view shows (one per plugin: gh-issues, glab-issues, jira). */
  provider: TrackerProvider;
  /** Header title (the plugin's name). */
  title: string;
  /** Header icon (the plugin's icon). */
  icon?: ReactNode;
  /** Empty state while the provider is not set up: what to configure. */
  setupHint: string;
  /** Empty state when the provider lists no boards: how to get one. */
  boardsHint: string;
  appState: TrackerAppState;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessions: ShellSession[];
  selectedSessionId?: string;
  selectSession: (id: string) => void;
  close: () => void;
}

export function TrackerView({
  provider: scoped,
  title,
  icon,
  setupHint,
  boardsHint,
  appState,
  updateAppState,
  sessions,
  selectedSessionId,
  selectSession,
  close,
}: TrackerViewProps) {
  const { pluginSettings: settings } = usePluginSettings();
  const provider = scoped.enabled(settings) ? scoped : undefined;
  const headerIcon = icon ?? <KanbanSquare />;
  const sk = provider?.settingsKey?.(settings) ?? '';
  const supportsBoard = !!provider?.listBoards;
  const supportsInbox = !!provider?.listTodos;
  const supportsBacklog = !!provider?.hasBacklog && supportsBoard;
  const mode: TrackerMode =
    (appState.mode === 'board' && supportsBoard) || !supportsInbox ? 'board' : 'inbox';
  const onBoard = mode === 'board';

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
    { ttl: BOARDS_TTL, sk, persist: true },
  );
  const boardId = appState.boards?.[provider?.id ?? ''];
  const boardRef = boards.data?.find((b) => b.id === boardId) ?? boards.data?.[0];
  const boardKey = provider && boardRef && onBoard ? `board:${provider.id}:${boardRef.id}` : undefined;
  // A big board is a page per 100 items: refetch it less often (rate limits, CPU).
  const boardSize = peek<Board>(boardKey ?? '').data?.items.length ?? 0;
  const boardPoll = boardSize > 2000 ? 10 * BOARD_TTL : boardSize > 500 ? 3 * BOARD_TTL : BOARD_TTL;
  const board = useResource<Board>(boardKey, (progress) => provider!.loadBoard!(boardRef!, settings, progress), {
    ttl: boardPoll,
    poll: boardPoll,
    sk,
    persist: true,
  });
  const todos = useResource<TodoEntry[]>(
    provider && supportsInbox && mode === 'inbox' ? todosKey(provider) : undefined,
    todosLoader(provider!, settings),
    { ttl: TODOS_TTL, poll: TODOS_TTL, sk, persist: true },
  );
  const detailKey = provider && selected?.key && provider.loadDetail ? `detail:${provider.id}:${selected.key}` : undefined;
  const detail = useResource<ItemDetail>(detailKey, () => provider!.loadDetail!(selected!.key, settings), {
    ttl: DETAIL_TTL,
    sk,
  });

  const linked = useMemo(() => sessionItemKeys(sessions, settings), [sessions, settings]);
  const linkedKeys = useMemo(() => new Set(linked.keys()), [linked]);
  // The sessions that work on an item, and going to one. Both read the latest map through refs,
  // so the callbacks stay stable and memoised cards/rows do not re-render with every session update.
  const linkedRef = useRef(linked);
  linkedRef.current = linked;
  const selectSessionRef = useRef(selectSession);
  selectSessionRef.current = selectSession;
  const sessionsFor = useCallback((itemKey: string): LinkedSession[] => {
    const list = linkedRef.current.get(itemKey) ?? [];
    const labels = sessionChipLabels(list);
    return list.map((s, i) => ({
      id: s.id,
      label: labels[i]!,
      tip: [sessionDisplayName(s), s.repo?.branch, s.cwd].filter(Boolean).join('\n'),
    }));
  }, []);
  const jump = useMemo<SessionJumpApi>(
    () => ({ sessionsOf: sessionsFor, go: (id) => selectSessionRef.current(id) }),
    [sessionsFor],
  );
  const isActive = useCallback(
    (status: string, category: StateCategory | undefined) =>
      provider?.isActive ? provider.isActive(status, category, settings) : category === 'indeterminate',
    [provider, settings],
  );
  const statusColorOf = useCallback(
    (status: string, category: StateCategory | undefined) => provider?.statusColor?.(status, category, settings),
    [provider, settings],
  );
  const inboxCtx = useMemo(() => ({ linkedKeys, isActive }), [linkedKeys, isActive]);
  const terms = useMemo(() => parseFilter(filter), [filter]);
  // The backlog is shown as a one-column list; its filters offer what is in it.
  const backlogBoard = useMemo(() => (board.data?.backlog ? backlogAsBoard(board.data) : undefined), [board.data]);
  // Backlog is a layout of the board view, left of Board and List — only where the tracker has one.
  const layoutPref = appState.layout ?? 'board';
  const layout: 'backlog' | 'board' | 'list' =
    layoutPref === 'backlog' ? (supportsBacklog && (!board.data || backlogBoard) ? 'backlog' : 'board') : layoutPref;
  const viewBoard = layout === 'backlog' ? backlogBoard : board.data;
  const facets = useMemo(() => boardFacets(viewBoard?.items ?? []), [viewBoard?.items]);
  const sort: SortOrder = appState.sort ?? 'board';
  // Epic / parent lanes only make sense when the board's items have one.
  const hasParents = useMemo(() => (board.data?.items ?? []).some((i) => i.parent), [board.data?.items]);
  // The swimlanes the tracker configured on the board are the default — the board shows what its own settings say.
  const boardSwimlanes = board.data?.swimlanes && board.data.swimlanes.strategy !== 'none' ? board.data.swimlanes : undefined;
  const swimlanePref = appState.swimlanes ?? (boardSwimlanes ? 'board' : 'none');
  const swimlane: SwimlaneKey | 'board' =
    swimlanePref === 'board' && !boardSwimlanes ? 'none' : swimlanePref === 'parent' && !hasParents ? 'none' : swimlanePref;
  const collapsed = useMemo(() => new Set(boardKey ? (appState.collapsed?.[boardKey] ?? []) : []), [appState.collapsed, boardKey]);
  const filterInput = useRef<HTMLInputElement>(null);

  // A stable card handler, so memoised cards skip re-rendering.
  const openItemRef = useRef<(item: TrackerItem) => void>(() => {});
  const openItem = useCallback((item: TrackerItem) => openItemRef.current(item), []);
  const refreshRef = useRef<() => void>(() => {});
  const stepRef = useRef<(dir: 1 | -1) => void>(() => {});
  // Rest the pointer on a card for a moment and its detail is fetched, so the drawer opens filled.
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const prefetchRef = useRef<(item: TrackerItem) => void>(() => {});
  const onHover = useCallback((item: TrackerItem) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => prefetchRef.current(item), 180);
  }, []);

  // `/` focuses the filter, `r` refreshes, Esc closes the drawer — outside text fields.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || el?.closest('input, textarea, [contenteditable="true"], .xterm')) return;
      if (e.key === '/') {
        e.preventDefault();
        filterInput.current?.focus();
      } else if (e.key === 'r') refreshRef.current();
      else if (e.key === 'j') stepRef.current(1);
      else if (e.key === 'k') stepRef.current(-1);
      else if (e.key === 'Escape') setSelected(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Before the no-provider early return: hooks must run on every render.
  const [confirmAll, setConfirmAll] = useState(false);
  useEffect(() => {
    if (!confirmAll) return;
    const t = setTimeout(() => setConfirmAll(false), 4000);
    return () => clearTimeout(t);
  }, [confirmAll]);

  if (!provider) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
        <PanelHeader icon={headerIcon} title={title}>
          <PanelHeaderSpacer />
          <PanelHeaderButton title={t`Close`} onClick={close}>
            <X className="h-3.5 w-3.5" />
          </PanelHeaderButton>
        </PanelHeader>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          <KanbanSquare className="h-6 w-6 text-[var(--text-tertiary)]" />
          <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`${scoped.name} is not set up`}</p>
          <p className="max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">{setupHint}</p>
        </div>
      </div>
    );
  }

  const setMode = (m: TrackerMode) => updateAppState({ mode: m });
  const setBoard = (id: string) => {
    setSelected(undefined);
    updateAppState({ boards: { ...(appState.boards ?? {}), [provider.id]: id } });
  };

  openItemRef.current = (item) =>
    item.kind === 'draft' || !provider.loadDetail
      ? item.url && openExternal(item.url)
      : setSelected((cur) => (cur?.key === item.key ? undefined : { key: item.key, item }));
  prefetchRef.current = (item) => {
    if (!provider.loadDetail || item.kind === 'draft') return;
    void load(`detail:${provider.id}:${item.key}`, () => provider.loadDetail!(item.key, settings), { ttl: DETAIL_TTL, sk });
  };
  // j / k walk the cards in the order shown (lane by lane, or the inbox list).
  stepRef.current = (dir) => {
    if (onBoard && viewBoard) {
      const order = boardColumns(viewBoard).flatMap((l) =>
        collapsed.has(l.column.id) ? [] : sortItems(l.items.filter((i) => matchesFilter(i, terms, viewBoard.viewer)), sort),
      );
      const at = order.findIndex((i) => i.key === selected?.key);
      const next = order[at < 0 ? 0 : Math.min(order.length - 1, Math.max(0, at + dir))];
      if (next && next.kind !== 'draft') {
        setSelected({ key: next.key, item: next });
        document.querySelector(`[data-item-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    } else if (mode === 'inbox' && todos.data) {
      const order = inboxShown(todos.data, inboxFilter, filter, inboxCtx).filter((td) => td.itemKey);
      const at = order.findIndex((td) => td.id === selected?.todoId);
      const next = order[at < 0 ? 0 : Math.min(order.length - 1, Math.max(0, at + dir))];
      if (next) setSelected({ key: next.itemKey!, todoId: next.id });
    }
  };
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

  const markAllDone = async () => {
    if (!confirmAll) return setConfirmAll(true);
    setConfirmAll(false);
    const list = inboxShown(todos.data ?? [], inboxFilter, filter, inboxCtx);
    // A few at a time: fast, without a burst the tracker would throttle.
    for (let i = 0; i < list.length; i += 6) await Promise.all(list.slice(i, i + 6).map((td) => markDone(td)));
  };

  const refreshDetailAndLists = () => {
    if (detailKey) void load(detailKey, () => provider.loadDetail!(selected!.key, settings), { ttl: DETAIL_TTL, sk, force: true });
    invalidate(`board:${provider.id}:`);
    invalidate(todosKey(provider));
    if (onBoard) board.reload();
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
  const counts = (f: InboxFilter) => (todos.data ?? []).filter((x) => inboxIn(x, f, inboxCtx)).length;
  const reloading = onBoard ? board.loading || boards.loading : todos.loading;
  // Pages still arriving for a board on screen (first load of a big board).
  const boardFilling = board.loading && !!board.data?.truncated;
  const boardTotal = viewBoard ? Math.max(viewBoard.total ?? 0, viewBoard.items.length) : 0;
  const filterKey = `${boardKey}|${filter}|${sort}`;
  const assigneeValue = filterTerm(filter, 'assignee');
  const anyFilter = terms.length > 0;
  const placementOf = selected && board.data ? board.data.placement[selected.key] : undefined;
  const listError = onBoard ? (boards.error ?? board.error) : todos.error;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader icon={headerIcon} title={title}>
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
            placeholder={onBoard ? t`Filter — try label:bug is:pr` : t`Filter to-dos`}
            aria-label={t`Filter`}
            className={`${fieldClass} w-64 !pl-7`}
            data-tip={t`Press / to focus. Qualifiers: assignee:@me, label:, repo:, type:, status:, is:open|closed|pr|issue — prefix - to exclude.`}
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
        {onBoard ? (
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
            {mode === 'board' && layout === 'board' && (
              <Dropdown
                ariaLabel={t`Swimlanes`}
                value={swimlane}
                onChange={(v) => updateAppState({ swimlanes: v as SwimlaneKey | 'board' })}
                widthClass="w-60"
                options={[
                  ...(boardSwimlanes ? [{ value: 'board', label: t`Swimlanes: as on the board` }] : []),
                  { value: 'none', label: t`No swimlanes` },
                  { value: 'assignee', label: t`Swimlanes: assignee` },
                  { value: 'type', label: t`Swimlanes: type` },
                  ...(hasParents ? [{ value: 'parent', label: t`Swimlanes: epic` }] : []),
                  ...(facets.projects.length > 1 ? [{ value: 'project', label: t`Swimlanes: project` }] : []),
                ]}
              />
            )}
            {mode === 'board' && (
              <Segmented
                ariaLabel={t`Layout`}
                value={layout}
                onChange={(v) => updateAppState({ layout: v })}
                options={[
                  ...(supportsBacklog
                    ? [{ value: 'backlog' as const, label: t`Backlog`, icon: <ListTodo />, count: board.data?.backlog?.length }]
                    : []),
                  { value: 'board', label: t`Board`, icon: <KanbanSquare /> },
                  { value: 'list', label: t`List`, icon: <List /> },
                ]}
              />
            )}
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
                {board.stale && board.loading ? (
                  <>
                    <RefreshCw className="h-3 w-3 animate-spin" />
                    {t`Saved copy · refreshing`}
                  </>
                ) : boardFilling ? (
                  <>
                    <RefreshCw className="h-3 w-3 animate-spin" />
                    {board.data.total
                      ? t`Loading ${board.data.items.length.toLocaleString()} of ${boardTotal.toLocaleString()}`
                      : t`Loading ${board.data.items.length.toLocaleString()}…`}
                  </>
                ) : (
                  t`${(viewBoard ?? board.data).items.length.toLocaleString()} items`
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
          <>
          <Segmented
            ariaLabel={t`Inbox filter`}
            value={inboxFilter}
            onChange={setInboxFilter}
            options={[
              { value: 'all', label: t`All`, count: counts('all') },
              { value: 'inflight', label: t`In flight`, count: counts('inflight') },
              { value: 'review', label: t`Reviews`, count: counts('review') },
              { value: 'assigned', label: t`Assigned`, count: counts('assigned') },
              { value: 'mentioned', label: t`Mentions`, count: counts('mentioned') },
              { value: 'other', label: t`Other`, count: counts('other') },
            ]}
          />
          <span className="flex-1" />
          {provider.markTodoDone && inboxShown(todos.data ?? [], inboxFilter, filter, inboxCtx).length > 0 && (
            <button type="button" className={confirmAll ? secondaryButtonClass : quietButtonClass} onClick={() => void markAllDone()}>
              <CheckCheck className="h-3.5 w-3.5" />
              {confirmAll
                ? t`Mark ${inboxShown(todos.data ?? [], inboxFilter, filter, inboxCtx).length} done?`
                : t`Mark all done`}
            </button>
          )}
          </>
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
          {onBoard ? (
            board.data ? (
              layout === 'backlog' ? (
                backlogBoard ? (
                  <ListView
                    board={backlogBoard}
                    terms={terms}
                    filterKey={filterKey}
                    sort={sort}
                    loading={boardFilling}
                    selectedKey={selected?.key}
                    pendingKeys={pending}
                    linkedKeys={linkedKeys}
                    onOpen={openItem}
                    onHover={onHover}
                    jump={jump}
                    statusColor={statusColorOf}
                  />
                ) : (
                  <EmptyBoards hint={t`This board has no backlog apart from its columns.`} />
                )
              ) : layout === 'list' ? (
                <ListView
                  board={board.data}
                  terms={terms}
                  filterKey={filterKey}
                  sort={sort}
                  loading={boardFilling}
                  selectedKey={selected?.key}
                  pendingKeys={pending}
                  linkedKeys={linkedKeys}
                  onOpen={openItem}
                  onHover={onHover}
                  jump={jump}
                  statusColor={statusColorOf}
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
                  onHover={onHover}
                  jump={jump}
                  swimlane={swimlane}
                  onMove={(item, column) => void move(item, column)}
                />
              )
            ) : boards.data && boards.data.length === 0 ? (
              <EmptyBoards hint={boardsHint} />
            ) : listError ? null : layout !== 'board' ? (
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
                linkedKeys={linkedKeys}
                isActive={isActive}
                statusColor={statusColorOf}
                sessionsOf={sessionsFor}
                onJump={jump.go}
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

function EmptyBoards({ hint }: { hint: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
      <KanbanSquare className="h-6 w-6 text-[var(--text-tertiary)]" />
      <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`No boards yet`}</p>
      <p className="max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">{hint}</p>
    </div>
  );
}

