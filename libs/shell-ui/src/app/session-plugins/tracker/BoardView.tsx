import { memo, useMemo, useState, type DragEvent } from 'react';
import { t } from '@lingui/core/macro';
import { ChevronsLeftRight, ChevronsRightLeft, Plus } from 'lucide-react';
import { ghostButtonClass } from '../../chromeStyles';
import {
  boardColumns,
  matchesFilter,
  shortAge,
  sortItems,
  type Board,
  type BoardColumn,
  type FilterTerm,
  type SortOrder,
  type TrackerItem,
} from './model';
import { useIncremental } from './incremental';
import { AvatarStack, CATEGORY_COLOR, LabelPill, Skeleton, itemIcon } from './parts';

const DRAG_TYPE = 'application/x-axn-tracker-item';
export const NO_STATUS_ID = '__none';

/** A card: state glyph + ref + age, the title, then labels and assignees. Memoised: a board re-renders often, cards rarely change. */
const Card = memo(function Card({
  item,
  selected,
  pending,
  draggable,
  linked,
  onOpen,
  onDragStart,
  onDragEnd,
}: {
  item: TrackerItem;
  selected: boolean;
  pending: boolean;
  draggable: boolean;
  /** A session works on this item. */
  linked: boolean;
  onOpen: (item: TrackerItem) => void;
  onDragStart: (e: DragEvent, item: TrackerItem) => void;
  onDragEnd: () => void;
}) {
  return (
    <button
      type="button"
      draggable={draggable}
      onDragStart={(e) => onDragStart(e, item)}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(item)}
      aria-pressed={selected}
      data-item-key={item.key}
      className={`group flex w-full shrink-0 flex-col gap-1.5 rounded-[var(--radius-md)] bg-[var(--raised)] px-2.5 py-2 text-left transition-[box-shadow,opacity,background-color] duration-[var(--dur-1)] [contain:content] hover:bg-[color-mix(in_srgb,var(--raised)_80%,var(--text-primary)_4%)] focus-visible:outline-none ${
        selected
          ? 'shadow-[inset_0_0_0_1px_var(--accent),0_1px_2px_rgb(0_0_0/0.2)]'
          : 'shadow-[inset_0_0_0_1px_var(--hairline),0_1px_2px_rgb(0_0_0/0.2)] focus-visible:shadow-[inset_0_0_0_1px_var(--accent),0_0_0_3px_var(--ring)]'
      } ${pending ? 'opacity-60' : ''} ${draggable ? 'cursor-grab active:cursor-grabbing' : ''}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {itemIcon(item, 'h-3.5 w-3.5 shrink-0')}
        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.ref}</span>
        {linked && (
          <span data-tip={t`A session works on this`} className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
        )}
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">{shortAge(item.updatedAt)}</span>
      </span>
      <span className="line-clamp-3 text-[12.5px] leading-snug text-[var(--text-primary)]">{item.title || t`Untitled`}</span>
      {(item.labels.length > 0 || item.assignees.length > 0 || item.type) && (
        <span className="flex min-w-0 items-center gap-1">
          <span className="flex min-w-0 flex-1 flex-wrap gap-1 overflow-hidden [max-height:38px]">
            {item.type && (
              <span className="inline-flex h-[18px] items-center rounded-full bg-[var(--fill-1)] px-1.5 text-[11px] text-[var(--text-secondary)]">
                {item.type}
              </span>
            )}
            {item.labels.slice(0, 4).map((l) => (
              <LabelPill key={l.name} label={l} />
            ))}
            {item.labels.length > 4 && (
              <span className="inline-flex h-[18px] items-center px-0.5 text-[11px] text-[var(--text-tertiary)]">+{item.labels.length - 4}</span>
            )}
          </span>
          <AvatarStack users={item.assignees} />
        </span>
      )}
    </button>
  );
});

export const columnDot = (column: BoardColumn) =>
  column.id === NO_STATUS_ID ? 'var(--text-tertiary)' : (column.color ?? CATEGORY_COLOR[column.category ?? 'new']);

/** `12` or `3 / 12` when the filter hides some. */
export const countLabel = (shown: number, all: number) => (shown === all ? `${all}` : `${shown} / ${all}`);

function CardSkeleton() {
  return (
    <div className="flex shrink-0 flex-col gap-2 rounded-[var(--radius-md)] px-2.5 py-2 shadow-[inset_0_0_0_1px_var(--hairline)]" aria-hidden>
      <Skeleton className="h-2.5 w-20" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-2/3" />
    </div>
  );
}

export function BoardSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 gap-2.5 overflow-hidden px-3 pb-3 pt-1" aria-busy="true">
      {[5, 3, 4, 2].map((n, c) => (
        <div key={c} className="flex w-[272px] shrink-0 flex-col gap-1.5 rounded-[var(--radius-lg)] bg-[color-mix(in_srgb,var(--fill-1)_60%,transparent)] px-1.5 pb-1.5">
          <div className="flex h-8 items-center gap-2 px-1.5">
            <Skeleton className="h-2 w-2 rounded-full" />
            <Skeleton className="h-3 w-24" />
          </div>
          {Array.from({ length: n }, (_, i) => (
            <CardSkeleton key={i} />
          ))}
        </div>
      ))}
    </div>
  );
}

interface LaneProps {
  column: BoardColumn;
  items: TrackerItem[];
  shown: TrackerItem[];
  resetKey: string;
  collapsed: boolean;
  /** More pages are still on their way. */
  loading: boolean;
  target: boolean;
  over: boolean;
  selectedKey?: string;
  pendingKeys: Set<string>;
  linkedKeys: Set<string>;
  canMove: boolean;
  onToggle: () => void;
  onOpen: (item: TrackerItem) => void;
  onDragStart: (e: DragEvent, item: TrackerItem) => void;
  onDragEnd: () => void;
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;
}

function Lane(p: LaneProps) {
  const { limit, more, sentinel } = useIncremental(p.shown.length, p.resetKey);
  const dropTone = p.over
    ? 'bg-[var(--fill-accent)] shadow-[inset_0_0_0_1px_var(--ring)]'
    : p.target
      ? 'bg-[var(--fill-1)] shadow-[inset_0_0_0_1px_var(--hairline)]'
      : 'bg-[color-mix(in_srgb,var(--fill-1)_60%,transparent)]';

  if (p.collapsed) {
    return (
      <section
        aria-label={p.column.name}
        onDragOver={p.onDragOver}
        onDragLeave={p.onDragLeave}
        onDrop={p.onDrop}
        className={`flex w-10 shrink-0 flex-col items-center gap-2 rounded-[var(--radius-lg)] py-2 transition-[background-color,box-shadow] duration-[var(--dur-1)] ${dropTone}`}
      >
        <button type="button" onClick={p.onToggle} className={ghostButtonClass} data-tip={t`Expand`} aria-label={t`Expand ${p.column.name}`}>
          <ChevronsLeftRight className="h-3.5 w-3.5" />
        </button>
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: columnDot(p.column) }} />
        <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{countLabel(p.shown.length, p.items.length)}</span>
        <button
          type="button"
          onClick={p.onToggle}
          className="min-h-0 truncate text-xs font-semibold text-[var(--text-primary)] [writing-mode:vertical-rl]"
        >
          {p.column.name}
        </button>
      </section>
    );
  }

  return (
    <section
      aria-label={p.column.name}
      onDragOver={p.onDragOver}
      onDragLeave={p.onDragLeave}
      onDrop={p.onDrop}
      className={`group/lane flex w-[272px] shrink-0 flex-col rounded-[var(--radius-lg)] transition-[background-color,box-shadow] duration-[var(--dur-1)] ${dropTone}`}
    >
      <div className="flex h-8 shrink-0 items-center gap-2 pl-3 pr-1">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: columnDot(p.column) }} />
        <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-primary)]">{p.column.name}</span>
        <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{countLabel(p.shown.length, p.items.length)}</span>
        <button
          type="button"
          onClick={p.onToggle}
          className={`${ghostButtonClass} ml-auto opacity-0 transition-opacity focus-visible:opacity-100 group-hover/lane:opacity-100`}
          data-tip={t`Collapse`}
          aria-label={t`Collapse ${p.column.name}`}
        >
          <ChevronsRightLeft className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="axn-tracker-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5">
        {p.shown.slice(0, limit).map((item) => (
          <Card
            key={item.key}
            item={item}
            selected={item.key === p.selectedKey}
            pending={p.pendingKeys.has(item.key)}
            linked={p.linkedKeys.has(item.key)}
            draggable={p.canMove && !p.pendingKeys.has(item.key)}
            onOpen={p.onOpen}
            onDragStart={p.onDragStart}
            onDragEnd={p.onDragEnd}
          />
        ))}
        {/* Remounts per slice so a sentinel still in view fires again. */}
        {more && <div key={limit} ref={sentinel} className="h-px shrink-0" aria-hidden />}
        {more && <CardSkeleton />}
        {!more && p.loading && (
          <>
            <CardSkeleton />
            <CardSkeleton />
          </>
        )}
        {p.shown.length === 0 && !p.loading && (
          <div className="flex h-16 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[11px] text-[var(--text-tertiary)] shadow-[inset_0_0_0_1px_var(--hairline)]">
            {p.over ? (
              <span className="inline-flex items-center gap-1">
                <Plus className="h-3 w-3" />
                {t`Move here`}
              </span>
            ) : p.items.length > 0 ? (
              t`Nothing matches the filter`
            ) : (
              t`Empty`
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * The board: one lane per column, cards draggable between droppable lanes.
 * A drop calls `onMove`; the parent applies it optimistically and reverts on
 * failure. Every item is loaded; each lane renders more as it scrolls.
 */
export function BoardView({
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
  canMove,
  onToggleLane,
  onOpen,
  onMove,
}: {
  board: Board;
  terms: FilterTerm[];
  /** Identity of filter + sort — lanes scroll back to the top slice when it changes. */
  filterKey: string;
  sort: SortOrder;
  loading: boolean;
  collapsed: Set<string>;
  hideEmpty: boolean;
  selectedKey?: string;
  pendingKeys: Set<string>;
  linkedKeys: Set<string>;
  canMove: boolean;
  onToggleLane: (columnId: string) => void;
  onOpen: (item: TrackerItem) => void;
  onMove: (item: TrackerItem, column: BoardColumn) => void;
}) {
  const [drag, setDrag] = useState<{ key: string; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const lanes = useMemo(
    () =>
      boardColumns(board).map((l) => ({
        ...l,
        shown: sortItems(
          l.items.filter((i) => matchesFilter(i, terms, board.viewer)),
          sort,
        ),
      })),
    [board, terms, sort],
  );
  const filtering = terms.length > 0;
  const visible = lanes.filter(
    (l) =>
      drag ||
      (l.column.id === NO_STATUS_ID ? l.items.length > 0 : !hideEmpty || l.shown.length > 0 || (!filtering && l.items.length > 0)),
  );

  const onDragStart = useMemo(
    () => (e: DragEvent, item: TrackerItem) => {
      e.dataTransfer.setData(DRAG_TYPE, item.key);
      e.dataTransfer.effectAllowed = 'move';
      const from = board.placement[item.key] ?? '';
      // WebKit cancels a drag whose source re-renders synchronously.
      setTimeout(() => setDrag({ key: item.key, from }), 0);
    },
    [board.placement],
  );
  const onDragEnd = useMemo(
    () => () => {
      setDrag(null);
      setOver(null);
    },
    [],
  );

  return (
    <div className="axn-tracker-scroll flex min-h-0 flex-1 gap-2.5 overflow-x-auto overflow-y-hidden px-3 pb-3 pt-1">
      {visible.map(({ column, items, shown }) => {
        const target = !!drag && !!column.droppable && canMove && drag.from !== column.id;
        return (
          <Lane
            key={column.id}
            column={column}
            items={items}
            shown={shown}
            resetKey={filterKey}
            collapsed={collapsed.has(column.id) && !(target && over === column.id)}
            loading={loading}
            target={target}
            over={over === column.id}
            selectedKey={selectedKey}
            pendingKeys={pendingKeys}
            linkedKeys={linkedKeys}
            canMove={canMove}
            onToggle={() => onToggleLane(column.id)}
            onOpen={onOpen}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragOver={(e) => {
              if (!target) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (over !== column.id) setOver(column.id);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
            }}
            onDrop={
              target
                ? (e) => {
                    e.preventDefault();
                    setOver(null);
                    const key = e.dataTransfer.getData(DRAG_TYPE) || drag?.key;
                    setDrag(null);
                    const item = board.items.find((i) => i.key === key);
                    if (!item || board.placement[item.key] === column.id) return;
                    onMove(item, column);
                  }
                : undefined
            }
          />
        );
      })}
    </div>
  );
}
