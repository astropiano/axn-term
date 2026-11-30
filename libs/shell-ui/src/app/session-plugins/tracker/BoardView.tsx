import { useState, type DragEvent } from 'react';
import { t } from '@lingui/core/macro';
import { Plus } from 'lucide-react';
import { boardColumns, matchesFilter, shortAge, type Board, type BoardColumn, type TrackerItem } from './model';
import { AvatarStack, CATEGORY_COLOR, LabelPill, Skeleton, itemIcon } from './parts';

const DRAG_TYPE = 'application/x-axn-tracker-item';

/** A card: state glyph + ref + age, the title, then labels and assignees. */
function Card({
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
  onOpen: () => void;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
}) {
  return (
    <button
      type="button"
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      aria-pressed={selected}
      className={`group flex w-full flex-col gap-1.5 rounded-[var(--radius-md)] bg-[var(--raised)] px-2.5 py-2 text-left transition-[box-shadow,opacity,background-color] duration-[var(--dur-1)] hover:bg-[color-mix(in_srgb,var(--raised)_80%,var(--text-primary)_4%)] focus-visible:outline-none ${
        selected
          ? 'shadow-[inset_0_0_0_1px_var(--accent),0_1px_2px_rgb(0_0_0/0.2)]'
          : 'shadow-[inset_0_0_0_1px_var(--hairline),0_1px_2px_rgb(0_0_0/0.2)] focus-visible:shadow-[inset_0_0_0_1px_var(--accent),0_0_0_3px_var(--ring)]'
      } ${pending ? 'opacity-60' : ''} ${draggable ? 'cursor-grab active:cursor-grabbing' : ''}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {itemIcon(item, 'h-3.5 w-3.5 shrink-0')}
        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.ref}</span>
        {linked && (
          <span
            data-tip={t`A session works on this`}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
          />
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
          </span>
          <AvatarStack users={item.assignees} />
        </span>
      )}
    </button>
  );
}

function ColumnHead({ column, count }: { column: BoardColumn; count: number }) {
  const dot = column.id === '__none' ? 'var(--text-tertiary)' : (column.color ?? CATEGORY_COLOR[column.category ?? 'new']);
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 px-1.5">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dot }} />
      <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-primary)]">{column.name}</span>
      <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{count}</span>
    </div>
  );
}

export function BoardSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 gap-3 overflow-hidden p-3" aria-busy="true">
      {[5, 3, 4, 2].map((n, c) => (
        <div key={c} className="flex w-[272px] shrink-0 flex-col gap-2">
          <Skeleton className="mx-1.5 mt-2 h-3 w-24" />
          {Array.from({ length: n }, (_, i) => (
            <Skeleton key={i} className="h-[74px] w-full" />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The board: one lane per column, cards draggable between droppable lanes.
 * A drop calls `onMove`; the parent applies it optimistically and reverts on
 * failure. Lanes that hide nothing behind the filter keep their count.
 */
export function BoardView({
  board,
  filter,
  selectedKey,
  pendingKeys,
  linkedKeys,
  canMove,
  onOpen,
  onMove,
}: {
  board: Board;
  filter: string;
  selectedKey?: string;
  pendingKeys: Set<string>;
  linkedKeys: Set<string>;
  canMove: boolean;
  onOpen: (item: TrackerItem) => void;
  onMove: (item: TrackerItem, column: BoardColumn) => void;
}) {
  const [drag, setDrag] = useState<{ key: string; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const lanes = boardColumns(board);
  // "No status" only earns a lane when something sits in it.
  const visible = lanes.filter((l) => l.column.id !== '__none' || l.items.length > 0 || drag);

  const drop = (column: BoardColumn) => (e: DragEvent) => {
    e.preventDefault();
    setOver(null);
    const key = e.dataTransfer.getData(DRAG_TYPE) || drag?.key;
    setDrag(null);
    const item = board.items.find((i) => i.key === key);
    if (!item || board.placement[item.key] === column.id) return;
    onMove(item, column);
  };

  return (
    <div className="axn-tracker-scroll flex min-h-0 flex-1 gap-2.5 overflow-x-auto overflow-y-hidden px-3 pb-3 pt-1">
      {visible.map(({ column, items }) => {
        const shown = items.filter((i) => matchesFilter(i, filter));
        const target = drag && column.droppable && canMove && drag.from !== column.id;
        return (
          <section
            key={column.id}
            aria-label={column.name}
            onDragOver={(e) => {
              if (!target) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (over !== column.id) setOver(column.id);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
            }}
            onDrop={target ? drop(column) : undefined}
            className={`flex w-[272px] shrink-0 flex-col rounded-[var(--radius-lg)] transition-[background-color,box-shadow] duration-[var(--dur-1)] ${
              over === column.id
                ? 'bg-[var(--fill-accent)] shadow-[inset_0_0_0_1px_var(--ring)]'
                : target
                  ? 'bg-[var(--fill-1)] shadow-[inset_0_0_0_1px_var(--hairline)]'
                  : 'bg-[color-mix(in_srgb,var(--fill-1)_60%,transparent)]'
            }`}
          >
            <ColumnHead column={column} count={items.length} />
            <div className="axn-tracker-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5">
              {shown.map((item) => (
                <Card
                  key={item.key}
                  item={item}
                  selected={item.key === selectedKey}
                  pending={pendingKeys.has(item.key)}
                  linked={linkedKeys.has(item.key)}
                  draggable={canMove && !pendingKeys.has(item.key)}
                  onOpen={() => onOpen(item)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_TYPE, item.key);
                    e.dataTransfer.effectAllowed = 'move';
                    const from = board.placement[item.key] ?? '';
                    // WebKit cancels a drag whose source re-renders synchronously.
                    setTimeout(() => setDrag({ key: item.key, from }), 0);
                  }}
                  onDragEnd={() => {
                    setDrag(null);
                    setOver(null);
                  }}
                />
              ))}
              {shown.length === 0 && (
                <div className="flex h-16 items-center justify-center rounded-[var(--radius-md)] text-[11px] text-[var(--text-tertiary)] shadow-[inset_0_0_0_1px_var(--hairline)] [border-style:dashed]">
                  {over === column.id ? (
                    <span className="inline-flex items-center gap-1">
                      <Plus className="h-3 w-3" />
                      {t`Move here`}
                    </span>
                  ) : items.length > 0 ? (
                    t`Nothing matches the filter`
                  ) : (
                    t`Empty`
                  )}
                </div>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
