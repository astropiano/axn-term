import { memo, useMemo } from 'react';
import { t } from '@lingui/core/macro';
import { ChevronRight } from 'lucide-react';
import { boardColumns, matchesFilter, shortAge, sortItems, type Board, type BoardColumn, type FilterTerm, type SortOrder, type TrackerItem } from './model';
import { useIncremental } from './incremental';
import { columnDot, countLabel, NO_STATUS_ID } from './BoardView';
import { AvatarStack, LabelPill, Skeleton, itemIcon } from './parts';

/**
 * The board as one dense list, grouped by column — for boards too big to
 * scan as lanes. Groups collapse (shared with the board's lanes); rows
 * render a slice at a time as the list scrolls.
 */

type Row = { kind: 'group'; column: BoardColumn; shown: number; all: number } | { kind: 'item'; item: TrackerItem };

const ItemRow = memo(function ItemRow({
  item,
  selected,
  linked,
  pending,
  onOpen,
  onHover,
}: {
  item: TrackerItem;
  selected: boolean;
  linked: boolean;
  pending: boolean;
  onOpen: (item: TrackerItem) => void;
  onHover?: (item: TrackerItem) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      onPointerEnter={onHover ? () => onHover(item) : undefined}
      aria-pressed={selected}
      data-item-key={item.key}
      className={`grid h-9 w-full shrink-0 grid-cols-[16px_160px_minmax(0,1fr)_auto_64px_40px] items-center gap-3 rounded-[var(--radius-md)] px-3 text-left [contain:strict] focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)] ${
        selected ? 'bg-[var(--fill-accent)]' : 'hover:bg-[var(--fill-1)]'
      } ${pending ? 'opacity-60' : ''}`}
    >
      {itemIcon(item, 'h-3.5 w-3.5')}
      <span className="truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.ref}</span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate text-[12.5px] text-[var(--text-primary)]">{item.title || t`Untitled`}</span>
        {linked && <span data-tip={t`A session works on this`} className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />}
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
      <span className="flex justify-end">
        <AvatarStack users={item.assignees} />
      </span>
      <span className="text-right text-[11px] tabular-nums text-[var(--text-tertiary)]">{shortAge(item.updatedAt)}</span>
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
  collapsed,
  hideEmpty,
  selectedKey,
  pendingKeys,
  linkedKeys,
  onToggleGroup,
  onOpen,
  onHover,
}: {
  board: Board;
  terms: FilterTerm[];
  filterKey: string;
  sort: SortOrder;
  loading: boolean;
  collapsed: Set<string>;
  hideEmpty: boolean;
  selectedKey?: string;
  pendingKeys: Set<string>;
  linkedKeys: Set<string>;
  onToggleGroup: (columnId: string) => void;
  onOpen: (item: TrackerItem) => void;
  onHover?: (item: TrackerItem) => void;
}) {
  const rows = useMemo(() => {
    const out: Row[] = [];
    for (const { column, items } of boardColumns(board)) {
      const shown = sortItems(
        items.filter((i) => matchesFilter(i, terms, board.viewer)),
        sort,
      );
      if (shown.length === 0 && (column.id === NO_STATUS_ID || hideEmpty || terms.length > 0)) continue;
      out.push({ kind: 'group', column, shown: shown.length, all: items.length });
      if (!collapsed.has(column.id)) for (const item of shown) out.push({ kind: 'item', item });
    }
    return out;
  }, [board, terms, sort, collapsed, hideEmpty]);
  const { limit, more, sentinel } = useIncremental(rows.length, filterKey, 80);

  if (rows.length === 0 && !loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
        <p className="text-[13px] font-medium text-[var(--text-primary)]">{t`Nothing matches the filter`}</p>
        <p className="text-xs text-[var(--text-secondary)]">{t`Clear a filter chip or the search to see more.`}</p>
      </div>
    );
  }

  return (
    <div className="axn-tracker-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      <div className="mx-auto flex w-full max-w-[1200px] flex-col">
        {rows.slice(0, limit).map((r) =>
          r.kind === 'group' ? (
            <button
              key={`g:${r.column.id}`}
              type="button"
              onClick={() => onToggleGroup(r.column.id)}
              aria-expanded={!collapsed.has(r.column.id)}
              className="sticky top-0 z-[1] mt-2 flex h-8 shrink-0 items-center gap-2 bg-[var(--bg)] px-2 text-left first:mt-0 focus-visible:outline-none"
            >
              <ChevronRight
                className={`h-3.5 w-3.5 text-[var(--text-tertiary)] transition-transform duration-[var(--dur-1)] ${collapsed.has(r.column.id) ? '' : 'rotate-90'}`}
              />
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: columnDot(r.column) }} />
              <span className="text-xs font-semibold text-[var(--text-primary)]">{r.column.name}</span>
              <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{countLabel(r.shown, r.all)}</span>
              <span className="ml-2 h-px flex-1 bg-[var(--hairline)]" />
            </button>
          ) : (
            <ItemRow
              key={r.item.key}
              item={r.item}
              selected={r.item.key === selectedKey}
              linked={linkedKeys.has(r.item.key)}
              pending={pendingKeys.has(r.item.key)}
              onOpen={onOpen}
              onHover={onHover}
            />
          ),
        )}
        {more && <div key={limit} ref={sentinel} className="h-px" aria-hidden />}
        {(more || loading) && <ListSkeleton />}
      </div>
    </div>
  );
}
