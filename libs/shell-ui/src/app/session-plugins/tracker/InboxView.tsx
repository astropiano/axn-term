import { t } from '@lingui/core/macro';
import { Check, ExternalLink, SquareTerminal } from 'lucide-react';
import { ghostButtonClass } from '../../chromeStyles';
import { shortAge, type LinkedSession, type StateCategory, type TodoEntry, type TodoReason } from './model';
import { Skeleton, StatusPill, todoIcon } from './parts';

export type InboxFilter = 'all' | 'inflight' | 'review' | 'assigned' | 'mentioned' | 'other';

const NO_KEYS: ReadonlySet<string> = new Set();

/** What the Inbox knows beyond the to-dos: the sessions' items and what the tracker calls in progress. */
export interface InboxContext {
  /** Item keys a session works on. */
  linkedKeys?: ReadonlySet<string>;
  /** Whether a status is in progress (default: the "in progress" category). */
  isActive?: (status: string, category: StateCategory | undefined) => boolean;
}

const GROUP: Record<TodoReason, InboxFilter> = {
  review_requested: 'review',
  assigned: 'assigned',
  mentioned: 'mentioned',
  comment: 'other',
  state_change: 'other',
  ci: 'other',
  author: 'other',
  subscribed: 'other',
  other: 'other',
};

export const inboxGroup = (todo: TodoEntry): InboxFilter => GROUP[todo.reason];

/** In flight: in progress in the tracker, or a session works on it. */
export function inFlight(todo: TodoEntry, ctx: InboxContext = {}): boolean {
  if (todo.itemKey && ctx.linkedKeys?.has(todo.itemKey)) return true;
  if (ctx.isActive && todo.status !== undefined) return ctx.isActive(todo.status, todo.category);
  return todo.category === 'indeterminate';
}

/** Whether `todo` belongs under `filter`. */
export function inboxIn(todo: TodoEntry, filter: InboxFilter, ctx: InboxContext = {}): boolean {
  if (filter === 'all') return true;
  return filter === 'inflight' ? inFlight(todo, ctx) : inboxGroup(todo) === filter;
}

export function reasonLabel(reason: TodoReason): string {
  switch (reason) {
    case 'review_requested':
      return t`Review requested`;
    case 'assigned':
      return t`Assigned`;
    case 'mentioned':
      return t`Mentioned`;
    case 'comment':
      return t`New comment`;
    case 'state_change':
      return t`State changed`;
    case 'ci':
      return t`CI activity`;
    case 'author':
      return t`Your thread`;
    case 'subscribed':
      return t`Subscribed`;
    default:
      return t`Update`;
  }
}

/** Reasons that ask for your action read in the accent; the rest stay quiet. */
const actionable = (r: TodoReason) => r === 'review_requested' || r === 'assigned' || r === 'mentioned';

/** The sessions that work on a to-do: a chip each that goes there (two, then `+n`). */
function SessionChips({ sessions, onJump }: { sessions: LinkedSession[]; onJump: (id: string) => void }) {
  const shown = sessions.slice(0, 2);
  const more = sessions.slice(2);
  return (
    <span className="flex min-w-0 items-center justify-start gap-1">
      {shown.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() => onJump(s.id)}
          data-tip={t`Go to session ${s.label}`}
          aria-label={t`Go to session ${s.label}`}
          className="inline-flex h-5 min-w-0 max-w-[9rem] items-center gap-1 rounded-[var(--radius-sm)] bg-[var(--fill-1)] px-1.5 text-[11px] text-[var(--accent)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-2)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
        >
          <SquareTerminal className="h-3 w-3 shrink-0" />
          <span className="truncate">{s.label}</span>
        </button>
      ))}
      {more.length > 0 && (
        <button
          type="button"
          onClick={() => onJump(more[0].id)}
          data-tip={more.map((s) => s.label).join('\n')}
          className="shrink-0 rounded-[var(--radius-sm)] px-1 text-[11px] tabular-nums text-[var(--text-tertiary)] hover:text-[var(--accent)]"
        >
          +{more.length}
        </button>
      )}
    </span>
  );
}

function Row({
  todo,
  selected,
  done,
  canDone,
  showRef,
  sessions,
  reserveSessions,
  statusColor,
  onOpen,
  onDone,
  onBrowser,
  onJump,
}: {
  todo: TodoEntry;
  selected: boolean;
  done: boolean;
  canDone: boolean;
  /** Some row of the list has a key: every row keeps its column, so titles line up. */
  showRef: boolean;
  sessions: LinkedSession[];
  /** Some row has sessions: every row keeps the column, so the right edge lines up. */
  reserveSessions: boolean;
  /** The configured colour of a status (Jira `status-colors`); absent = the category's tone. */
  statusColor?: (status: string, category: StateCategory | undefined) => string | undefined;
  onOpen: () => void;
  onDone: () => void;
  onBrowser?: () => void;
  onJump?: (sessionId: string) => void;
}) {
  const key = todo.ref ?? todo.itemKey;
  // `ABC` after `ABC-1` says nothing twice.
  const project = todo.project && key?.toUpperCase().startsWith(`${todo.project.toUpperCase()}-`) ? undefined : todo.project;
  return (
    <li
      className={`group relative flex items-center gap-3 rounded-[var(--radius-md)] pl-5 pr-1.5 transition-[background-color,opacity] duration-[var(--dur-1)] ${
        selected ? 'bg-[var(--fill-accent)]' : 'hover:bg-[var(--fill-1)]'
      } ${done ? 'opacity-40' : ''}`}
    >
      <span
        aria-hidden
        className={`absolute left-2 top-[15px] h-1.5 w-1.5 rounded-full ${todo.unread && !done ? 'bg-[var(--accent)]' : 'bg-transparent'}`}
      />
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-start gap-2.5 py-2 text-left focus-visible:outline-none">
        <span className="mt-0.5 flex h-5 shrink-0 items-center">{todoIcon(todo)}</span>
        {showRef && (
          <span
            data-tip={key}
            className="w-[6.5rem] shrink-0 truncate font-mono text-[11px] leading-5 text-[var(--text-secondary)]"
          >
            {key}
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={`truncate text-[13px] leading-5 ${todo.unread ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}>
            {todo.title || t`Untitled`}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
            <span className={actionable(todo.reason) ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'}>
              {reasonLabel(todo.reason)}
            </span>
            {project && (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 truncate font-mono">{project}</span>
              </>
            )}
            {todo.actor && (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">{todo.actor}</span>
              </>
            )}
          </span>
        </span>
        {todo.status !== undefined && (
          <span className="flex h-5 w-[8.5rem] shrink-0 items-center">
            <StatusPill status={todo.status} category={todo.category} color={todo.status ? statusColor?.(todo.status, todo.category) : undefined} />
          </span>
        )}
        <span className="w-8 shrink-0 text-right text-[11px] leading-5 tabular-nums text-[var(--text-tertiary)]">{shortAge(todo.updatedAt)}</span>
      </button>
      {reserveSessions && (
        <span className="flex w-[12rem] shrink-0 items-center">
          {sessions.length > 0 && onJump && <SessionChips sessions={sessions} onJump={onJump} />}
        </span>
      )}
      <span className="flex shrink-0 items-center opacity-0 transition-opacity duration-[var(--dur-1)] focus-within:opacity-100 group-hover:opacity-100">
        {onBrowser && (
          <button type="button" onClick={onBrowser} className={ghostButtonClass} data-tip={t`Open in browser`} aria-label={t`Open in browser`}>
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        )}
        {canDone && (
          <button type="button" onClick={onDone} disabled={done} className={ghostButtonClass} data-tip={t`Mark done`} aria-label={t`Mark done`}>
            <Check className="h-3.5 w-3.5" />
          </button>
        )}
      </span>
    </li>
  );
}

/**
 * The to-dos the inbox shows, in order: unread first, then newest — in the
 * In flight tab those with a session first, so the work in hand leads.
 */
export function inboxShown(
  todos: TodoEntry[],
  filter: InboxFilter,
  text: string,
  ctx: InboxContext = {},
): TodoEntry[] {
  const q = text.trim().toLowerCase();
  const linkedKeys = ctx.linkedKeys ?? NO_KEYS;
  const linked = (td: TodoEntry) => Number(!!td.itemKey && linkedKeys.has(td.itemKey));
  return todos
    .filter((td) => inboxIn(td, filter, ctx))
    .filter(
      (td) =>
        !q ||
        `${td.ref ?? td.itemKey ?? ''}\n${td.title}\n${td.project ?? ''}\n${td.actor ?? ''}\n${td.type ?? ''}\n${td.status ?? ''}`
          .toLowerCase()
          .includes(q),
    )
    .sort((a, b) =>
      filter === 'inflight'
        ? linked(b) - linked(a) || b.updatedAt.localeCompare(a.updatedAt)
        : Number(b.unread) - Number(a.unread) || b.updatedAt.localeCompare(a.updatedAt),
    );
}

export function InboxSkeleton() {
  return (
    <ul className="flex flex-col gap-1 p-3" aria-busy="true">
      {Array.from({ length: 7 }, (_, i) => (
        <li key={i} className="flex items-start gap-2.5 px-3 py-2">
          <Skeleton className="h-3.5 w-3.5 rounded-full" />
          <span className="flex flex-1 flex-col gap-1.5">
            <Skeleton className={`h-3 ${i % 3 === 0 ? 'w-2/3' : i % 3 === 1 ? 'w-1/2' : 'w-3/5'}`} />
            <Skeleton className="h-2.5 w-40" />
          </span>
        </li>
      ))}
    </ul>
  );
}

export function InboxView({
  todos,
  filter,
  text,
  selectedId,
  doneIds,
  canDone,
  linkedKeys = NO_KEYS,
  isActive,
  statusColor,
  sessionsOf,
  onOpen,
  onDone,
  onBrowser,
  onJump,
}: {
  todos: TodoEntry[];
  filter: InboxFilter;
  text: string;
  selectedId?: string;
  doneIds: Set<string>;
  canDone: boolean;
  /** Item keys a session works on (marks In flight and the session chips). */
  linkedKeys?: ReadonlySet<string>;
  isActive?: InboxContext['isActive'];
  statusColor?: (status: string, category: StateCategory | undefined) => string | undefined;
  sessionsOf?: (itemKey: string) => LinkedSession[];
  onOpen: (todo: TodoEntry) => void;
  onDone: (todo: TodoEntry) => void;
  onBrowser: (url: string) => void;
  /** Go to a session. */
  onJump?: (sessionId: string) => void;
}) {
  const shown = inboxShown(todos, filter, text, { linkedKeys, isActive });
  if (shown.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
        <Check className="mb-1 h-5 w-5 text-[var(--text-tertiary)]" />
        <p className="text-[13px] font-medium text-[var(--text-primary)]">
          {todos.length === 0 ? t`Inbox zero` : t`Nothing here`}
        </p>
        <p className="max-w-xs text-xs text-[var(--text-secondary)]">
          {todos.length === 0
            ? t`Review requests, assignments and mentions land here.`
            : filter === 'inflight'
              ? t`Nothing is in progress, and no session works on a to-do.`
              : t`No to-do matches this filter.`}
        </p>
      </div>
    );
  }
  const sessionsFor = (td: TodoEntry) => (td.itemKey && sessionsOf ? sessionsOf(td.itemKey) : []);
  const showRef = shown.some((td) => td.ref ?? td.itemKey);
  const reserveSessions = !!onJump && shown.some((td) => sessionsFor(td).length > 0);
  // The full width, left-aligned with the filter bar above.
  return (
    <ul className="flex w-full flex-col gap-px p-3">
      {shown.map((td) => (
        <Row
          key={td.id}
          todo={td}
          selected={td.id === selectedId}
          done={doneIds.has(td.id)}
          canDone={canDone}
          showRef={showRef}
          sessions={sessionsFor(td)}
          reserveSessions={reserveSessions}
          statusColor={statusColor}
          onOpen={() => onOpen(td)}
          onDone={() => onDone(td)}
          onBrowser={td.url ? () => onBrowser(td.url!) : undefined}
          onJump={onJump}
        />
      ))}
    </ul>
  );
}
