import { memo, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
} from '@dnd-kit/core';
import { t } from '@lingui/core/macro';
import { ChevronsLeftRight, ChevronsRightLeft, Plus } from 'lucide-react';
import { ghostButtonClass } from '../../chromeStyles';
import {
  boardColumns,
  matchesFilter,
  shortAge,
  boardBands,
  sortItems,
  type Board,
  type BoardColumn,
  type FilterTerm,
  type SessionJumpApi,
  type SortOrder,
  type SwimlaneKey,
  type TrackerItem,
} from './model';
import { useIncremental } from './incremental';
import { AvatarStack, CATEGORY_COLOR, LabelPill, SessionJump, Skeleton, itemIcon } from './parts';

export const NO_STATUS_ID = '__none';

/** The card's face — shared by the card in its lane and the one under the pointer while dragging. */
function CardFace({ item, linked, jump }: { item: TrackerItem; linked: boolean; jump?: SessionJumpApi }) {
  return (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        {itemIcon(item, 'h-3.5 w-3.5 shrink-0')}
        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--text-tertiary)]">{item.ref}</span>
        {linked &&
          (jump ? (
            <SessionJump sessionsOf={() => jump.sessionsOf(item.key)} onJump={jump.go} />
          ) : (
            <span data-tip={t`A session works on this`} className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
          ))}
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">{shortAge(item.updatedAt)}</span>
      </span>
      <span className="line-clamp-3 text-[12.5px] leading-snug text-[var(--text-primary)]">{item.title || t`Untitled`}</span>
      {(item.labels.length > 0 || item.assignees.length > 0 || item.type) && (
        <span className="flex min-w-0 items-center gap-1">
          <span className="flex min-w-0 flex-1 flex-wrap gap-1 overflow-hidden [max-height:38px]">
            {item.type && (
              <span className="inline-flex h-[18px] items-center rounded-full bg-[var(--fill-1)] px-1.5 text-[11px] text-[var(--text-secondary)]">{item.type}</span>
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
    </>
  );
}

const CARD = 'flex w-full shrink-0 flex-col gap-1.5 rounded-[var(--radius-md)] px-2.5 py-2 text-left';

/** A card in its lane: opens on click, drags past a few pixels (dnd-kit pointer sensor). Memoised: cards rarely change. */
const Card = memo(function Card({
  item,
  selected,
  pending,
  draggable,
  linked,
  onOpen,
  onHover,
  jump,
}: {
  item: TrackerItem;
  selected: boolean;
  pending: boolean;
  draggable: boolean;
  /** A session works on this item. */
  linked: boolean;
  onOpen: (item: TrackerItem) => void;
  onHover?: (item: TrackerItem) => void;
  /** Go to the session working on this item. */
  jump?: SessionJumpApi;
}) {
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: item.key, disabled: !draggable });
  if (isDragging) {
    // The slot the card left: same height, dashed, so the lane does not jump.
    return (
      <div ref={setNodeRef} className={`${CARD} opacity-40 shadow-[inset_0_0_0_1px_var(--hairline-strong)] [border-style:dashed]`} aria-hidden>
        <div className="invisible flex flex-col gap-1.5">
          <CardFace item={item} linked={linked} jump={jump} />
        </div>
      </div>
    );
  }
  return (
    <button
      ref={setNodeRef}
      type="button"
      {...listeners}
      onClick={() => onOpen(item)}
      onPointerEnter={onHover ? () => onHover(item) : undefined}
      aria-pressed={selected}
      data-item-key={item.key}
      className={`${CARD} group touch-none bg-[var(--raised)] transition-[box-shadow,opacity,background-color] duration-[var(--dur-1)] [contain:content] hover:bg-[color-mix(in_srgb,var(--raised)_80%,var(--text-primary)_4%)] focus-visible:outline-none ${
        selected
          ? 'shadow-[inset_0_0_0_1px_var(--accent),0_1px_2px_rgb(0_0_0/0.2)]'
          : 'shadow-[inset_0_0_0_1px_var(--hairline),0_1px_2px_rgb(0_0_0/0.2)] focus-visible:shadow-[inset_0_0_0_1px_var(--accent),0_0_0_3px_var(--ring)]'
      } ${pending ? 'opacity-60' : ''} ${draggable ? 'cursor-grab' : ''}`}
    >
      <CardFace item={item} linked={linked} jump={jump} />
    </button>
  );
});

/** The card under the pointer while dragging: lifted, tilted a touch, lane-width. */
function DragCard({ item, linked }: { item: TrackerItem; linked: boolean }) {
  return (
    <div
      className={`${CARD} w-[260px] cursor-grabbing bg-[var(--raised)] shadow-[inset_0_0_0_1px_var(--accent),0_12px_28px_rgb(0_0_0/0.35),0_2px_6px_rgb(0_0_0/0.25)] [transform:rotate(1.5deg)]`}
    >
      <CardFace item={item} linked={linked} />
    </div>
  );
}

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
  onHover?: (item: TrackerItem) => void;
  jump?: SessionJumpApi;
  /** Droppable id when the column repeats (one cell per swimlane): `<swimlane>::<column>`. */
  dropId?: string;
  /** A swimlane cell: no header of its own (the board's sticky column header row has it), capped in height. */
  headless?: boolean;
}

/** The column a droppable id names — the plain column id, or the column part of a swimlane cell's. */
export const columnOfDropId = (id: string | undefined): string | undefined => (id?.includes('::') ? id.split('::').pop() : id);

function Lane(p: LaneProps) {
  const { limit, more, sentinel } = useIncremental(p.shown.length, p.resetKey);
  const { setNodeRef } = useDroppable({ id: p.dropId ?? p.column.id, disabled: !p.target });
  const dropTone = p.over
    ? 'bg-[var(--fill-accent)] shadow-[inset_0_0_0_1px_var(--ring)]'
    : p.target
      ? 'bg-[var(--fill-1)] shadow-[inset_0_0_0_1px_var(--hairline)]'
      : 'bg-[color-mix(in_srgb,var(--fill-1)_60%,transparent)]';

  if (p.collapsed && p.headless) {
    return <section ref={setNodeRef} aria-label={p.column.name} className={`w-10 shrink-0 rounded-[var(--radius-lg)] ${dropTone}`} />;
  }
  if (p.collapsed) {
    return (
      <section
        ref={setNodeRef}
        aria-label={p.column.name}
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
      ref={setNodeRef}
      aria-label={p.column.name}
      className={`group/lane flex w-[272px] shrink-0 flex-col rounded-[var(--radius-lg)] transition-[background-color,box-shadow] duration-[var(--dur-1)] ${dropTone}`}
    >
      {!p.headless && (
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
      )}
      <div className={`axn-tracker-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5 ${p.headless ? 'max-h-[26rem] pt-1.5' : ''}`}>
        {p.shown.slice(0, limit).map((item) => (
          <Card
            key={item.key}
            item={item}
            selected={item.key === p.selectedKey}
            pending={p.pendingKeys.has(item.key)}
            linked={p.linkedKeys.has(item.key)}
            draggable={p.canMove && !p.pendingKeys.has(item.key)}
            onOpen={p.onOpen}
            onHover={p.onHover}
            jump={p.jump}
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

/** A column's header in the swimlane board — shown once, above all the swimlanes. */
function ColumnHead({ column, count, collapsed, onToggle }: { column: BoardColumn; count: string; collapsed: boolean; onToggle: () => void }) {
  if (collapsed) {
    return (
      <div className="flex w-10 shrink-0 flex-col items-center gap-1 py-1">
        <button type="button" onClick={onToggle} className={ghostButtonClass} data-tip={t`Expand`} aria-label={t`Expand ${column.name}`}>
          <ChevronsLeftRight className="h-3.5 w-3.5" />
        </button>
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: columnDot(column) }} />
      </div>
    );
  }
  return (
    <div className="group/lane flex h-8 w-[272px] shrink-0 items-center gap-2 pl-3 pr-1">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: columnDot(column) }} />
      <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-primary)]">{column.name}</span>
      <span className="text-[11px] tabular-nums text-[var(--text-tertiary)]">{count}</span>
      <button
        type="button"
        onClick={onToggle}
        className={`${ghostButtonClass} ml-auto opacity-0 transition-opacity focus-visible:opacity-100 group-hover/lane:opacity-100`}
        data-tip={t`Collapse`}
        aria-label={t`Collapse ${column.name}`}
      >
        <ChevronsRightLeft className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** What the lane of items without a value is called, per grouping. */
const noValueName = (by: SwimlaneKey) =>
  by === 'assignee' ? t`Unassigned` : by === 'type' ? t`No type` : by === 'project' ? t`No project` : t`No epic`;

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
  onHover,
  jump,
  onMove,
  swimlane = 'none',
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
  /** Pointer rests on a card — prefetch its detail. */
  onHover?: (item: TrackerItem) => void;
  /** Go to the session working on an item. */
  jump?: SessionJumpApi;
  onMove: (item: TrackerItem, column: BoardColumn) => void;
  /**
   * Group the cards into horizontal swimlanes; `none` = the plain columns,
   * `board` = the swimlanes configured on the board itself (`Board.swimlanes`).
   */
  swimlane?: SwimlaneKey | 'board';
}) {
  const [drag, setDrag] = useState<{ item: TrackerItem; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // A drag ends with a pointerup over the card's slot: swallow the click it would turn into.
  const justDragged = useRef(0);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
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
  // Swimlanes: the filtered items grouped; each band keeps the visible columns, so cells line up.
  const bands = useMemo(() => {
    if (swimlane === 'none') return undefined;
    const colOf = new Map<string, string>();
    for (const l of lanes) for (const i of l.items) colOf.set(i.key, l.column.id);
    const filtered = board.items.filter((i) => matchesFilter(i, terms, board.viewer));
    const groups = boardBands(filtered, swimlane, board.swimlanes);
    // The tracker's own lanes carry their names; a grouping names its no-value lane itself.
    return groups?.map((g) => ({ ...g, name: g.name || (g.grouping ? noValueName(g.grouping) : ''), colOf }));
  }, [board, lanes, terms, swimlane]);
  const open = useMemo(
    () => (item: TrackerItem) => {
      if (Date.now() - justDragged.current < 250) return;
      onOpen(item);
    },
    [onOpen],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={laneCollision}
      autoScroll={{ threshold: { x: 0.12, y: 0.18 }, acceleration: 14 }}
      onDragStart={(e) => {
        const item = board.items.find((i) => i.key === e.active.id);
        if (item) setDrag({ item, from: board.placement[item.key] ?? '' });
      }}
      onDragOver={(e) => setOver((e.over?.id as string | undefined) ?? null)}
      // (a swimlane cell's id is `<swimlane>::<column>`: see columnOfDropId)
      onDragCancel={() => {
        setDrag(null);
        setOver(null);
      }}
      onDragEnd={(e) => {
        justDragged.current = Date.now();
        const target = e.over?.id as string | undefined;
        const item = drag?.item;
        setDrag(null);
        setOver(null);
        const column = board.columns.find((c) => c.id === columnOfDropId(target));
        if (!item || !column || board.placement[item.key] === column.id) return;
        onMove(item, column);
      }}
    >
      {bands ? (
        <div className="axn-tracker-scroll flex min-h-0 flex-1 flex-col overflow-auto px-3 pb-3 pt-1">
          <div className="flex min-w-max flex-col gap-2">
            <div className="sticky top-0 z-[2] flex gap-2.5 bg-[var(--bg)] pb-0.5">
              {visible.map(({ column, items, shown }) => (
                <ColumnHead
                  key={column.id}
                  column={column}
                  count={countLabel(shown.length, items.length)}
                  collapsed={collapsed.has(column.id)}
                  onToggle={() => onToggleLane(column.id)}
                />
              ))}
            </div>
            {bands.map((band) => {
              const cells = visible.map(({ column }) => ({
                column,
                shown: sortItems(band.items.filter((i) => band.colOf.get(i.key) === column.id), sort),
              }));
              if (!drag && cells.every((c) => c.shown.length === 0)) return null;
              return (
                <section key={band.id} aria-label={band.name} className="flex flex-col gap-1">
                  <div className="sticky left-0 flex h-6 w-max items-center gap-2 px-1 text-xs font-semibold text-[var(--text-primary)]">
                    <span className="truncate">{band.name}</span>
                    <span className="text-[11px] font-normal tabular-nums text-[var(--text-tertiary)]">{band.items.length}</span>
                  </div>
                  <div className="flex gap-2.5">
                    {cells.map(({ column, shown }) => {
                      const dropId = `${band.id}::${column.id}`;
                      const target = !!drag && !!column.droppable && canMove && drag.from !== column.id;
                      return (
                        <Lane
                          key={dropId}
                          dropId={dropId}
                          headless
                          column={column}
                          items={shown}
                          shown={shown}
                          resetKey={filterKey}
                          collapsed={collapsed.has(column.id) && !(target && over === dropId)}
                          loading={false}
                          target={target}
                          over={target && over === dropId}
                          selectedKey={selectedKey}
                          pendingKeys={pendingKeys}
                          linkedKeys={linkedKeys}
                          canMove={canMove}
                          onToggle={() => onToggleLane(column.id)}
                          onOpen={open}
                          onHover={onHover}
                          jump={jump}
                        />
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      ) : (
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
              over={target && over === column.id}
              selectedKey={selectedKey}
              pendingKeys={pendingKeys}
              linkedKeys={linkedKeys}
              canMove={canMove}
              onToggle={() => onToggleLane(column.id)}
              onOpen={open}
              onHover={onHover}
              jump={jump}
            />
          );
        })}
      </div>
      )}
      <DragOverlay dropAnimation={{ duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }}>
        {drag ? <DragCard item={drag.item} linked={linkedKeys.has(drag.item.key)} /> : null}
      </DragOverlay>
    </DndContext>
  );
}

/** The lane under the pointer; when the pointer is between lanes, the one the card overlaps most. */
const laneCollision: CollisionDetection = (args) => {
  const hit = pointerWithin(args);
  return hit.length > 0 ? hit : rectIntersection(args);
};
