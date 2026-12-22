import { memo, useMemo } from 'react';
import { MotionList, surfaceRef } from '../../../motion';
import { t } from '@lingui/core/macro';
import { boardColumns, matchesFilter, shortAge, sortItems, type Board, type FilterTerm, type SessionJumpApi, type SortOrder, type StateCategory, type TrackerItem } from './model';
import { useIncremental } from './incremental';
import { AvatarStack, LabelPill, SessionJump, Skeleton, StatusPill, itemIcon } from './parts';

/**
 * The board as one flat, full-width list — for boards too big to scan as
 * lanes. Each row leads with its status dot (the status name as tooltip and
 * in a column); in `board` order the rows keep the board's column order. Rows
 * render a slice at a time as the list scrolls.
 */

const ItemRow = memo(function ItemRow({
  item,
  selected,
  linked,
  pending,
  onOpen,
  onHover,
  jump,
  statusColor,
}: {
  item: TrackerItem;
  selected: boolean;
  linked: boolean;
  pending: boolean;
  statusColor?: (status: string, category: StateCategory | undefined) => string | undefined;
  onOpen: (item: TrackerItem) => void;
  onHover?: (item: TrackerItem) => void;
  /** Go to the session working on this item. */
  jump?: SessionJumpApi;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      onPointerEnter={onHover ? () => onHover(item) : undefined}
      aria-pressed={selected}
      data-item-key={item.key}
      data-motion-key={item.key}
      className={`grid h-9 w-full shrink-0 grid-cols-[16px_132px_minmax(0,1fr)_auto_128px_64px_76px] items-center gap-3 rounded-[var(--radius-md)] px-3 text-left [contain:strict] focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)] ${
        selected ? 'bg-[var(--fill-accent)]' : 'hover:bg-[var(--fill-1)]'
      } ${pending ? 'opacity-60' : ''}`}
    >
      {itemIcon(item, 'h-3.5 w-3.5')}
      <span className="truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.ref}</span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-[12.5px] text-[var(--text-primary)]">{item.title || t`Untitled`}</span>
        {linked &&
          (jump ? (
            <SessionJump sessionsOf={() => jump.sessionsOf(item.key)} onJump={jump.go} />
          ) : (
            <span data-tip={t`A session works on this`} className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
          ))}
      </span>
      <span className="flex max-w-[280px] items-center justify-end gap-1 overflow-hidden">
        {item.type && (
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-[var(--fill-1)] px-1.5 text-[11px] text-[var(--text-secondary)]">{item.type}</span>
        )}
        {item.labels.slice(0, 3).map((l) => (
          <LabelPill key={l.name} label={l} />
        ))}
        {item.labels.length > 3 && <span className="shrink-0 text-[11px] text-[var(--text-tertiary)]">+{item.labels.length - 3}</span>}
      </span>
      <span className="flex min-w-0">
        <StatusPill status={item.status} category={item.category} color={item.status ? statusColor?.(item.status, item.category) : undefined} />
      </span>
      <span className="flex justify-end">
        <AvatarStack users={item.assignees} />
      </span>
      <span className="whitespace-nowrap text-right text-[11px] tabular-nums text-[var(--text-tertiary)]">{shortAge(item.updatedAt)}</span>
    </button>
  );
});

export function ListSkeleton() {
  return (
    <div className="flex flex-col gap-1 px-3 pt-1" aria-busy="true">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} className="flex h-9 items-center gap-3 px-3">
          <Skeleton className="h-3.5 w-3.5 rounded-full" />
          <Skeleton className="h-2.5 w-16" />
          <Skeleton className={`h-3 ${i % 3 === 0 ? 'w-1/2' : i % 3 === 1 ? 'w-1/3' : 'w-2/5'}`} />
        </div>
      ))}
    </div>
  );
}

export function ListView({
  board,
  terms,
  filterKey,
  sort,
  loading,
  selectedKey,
  pendingKeys,
  linkedKeys,
  onOpen,
  onHover,
  jump,
  statusColor,
}: {
  board: Board;
  terms: FilterTerm[];
  filterKey: string;
  sort: SortOrder;
  loading: boolean;
  selectedKey?: string;
  pendingKeys: Set<string>;
  linkedKeys: Set<string>;
  onOpen: (item: TrackerItem) => void;
  onHover?: (item: TrackerItem) => void;
  jump?: SessionJumpApi;
  /** The configured colour of a status (Jira `status-colors`); absent = the category's tone. */
  statusColor?: (status: string, category: StateCategory | undefined) => string | undefined;
}) {
  const rows = useMemo(() => {
    // Column order first (the board's, empty columns drop out), then the
    // chosen sort over everything; `board` keeps the column order as is.
    const all = boardColumns(board).flatMap(({ items }) => items.filter((i) => matchesFilter(i, terms, board.viewer)));
    return sortItems(all, sort);
  }, [board, terms, sort]);
  const { limit, more, sentinel } = useIncremental(rows.length, filterKey, 80);

  if (rows.length === 0 && !loading) {
    return (
      <div ref={surfaceRef('page')} className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
        <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`Nothing matches the filter`}</p>
        <p className="text-xs text-[var(--text-secondary)]">{t`Clear a filter chip or the search to see more.`}</p>
      </div>
    );
  }

  return (
    <div className="axn-tracker-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      <MotionList
        surface="content"
        arrangement={rows.slice(0, limit).map((r) => r.key).join(' ')}
        // Pages still coming in take their places at once.
        instantKey={`${filterKey} ${loading ? rows.length : ''}`}
        className="relative flex w-full flex-col"
      >
        {rows.slice(0, limit).map((item) => (
          <ItemRow
            key={item.key}
            item={item}
            selected={item.key === selectedKey}
            linked={linkedKeys.has(item.key)}
            pending={pendingKeys.has(item.key)}
            onOpen={onOpen}
            onHover={onHover}
            jump={jump}
            statusColor={statusColor}
          />
        ))}
        {more && <div key={limit} ref={sentinel} className="h-px" aria-hidden />}
        {(more || loading) && <ListSkeleton />}
      </MotionList>
    </div>
  );
}
