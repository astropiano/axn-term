import { t } from '@lingui/core/macro';
import { Check, ExternalLink } from 'lucide-react';
import { ghostButtonClass } from '../../chromeStyles';
import { shortAge, type TodoEntry, type TodoReason } from './model';
import { KindIcon, Skeleton } from './parts';

export type InboxFilter = 'all' | 'review' | 'assigned' | 'mentioned' | 'other';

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

function Row({
  todo,
  selected,
  done,
  canDone,
  onOpen,
  onDone,
  onBrowser,
}: {
  todo: TodoEntry;
  selected: boolean;
  done: boolean;
  canDone: boolean;
  onOpen: () => void;
  onDone: () => void;
  onBrowser?: () => void;
}) {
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
        <span className="mt-px flex shrink-0">
          <KindIcon kind={todo.kind} neutral />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={`truncate text-[13px] ${todo.unread ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}>
            {todo.title || t`Untitled`}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--text-tertiary)]">
            <span className={actionable(todo.reason) ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'}>
              {reasonLabel(todo.reason)}
            </span>
            {todo.project && (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 truncate font-mono">{todo.project}</span>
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
        <span className="mt-0.5 shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">{shortAge(todo.updatedAt)}</span>
      </button>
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

/** The to-dos the inbox shows, in order: unread first, then newest. */
export function inboxShown(todos: TodoEntry[], filter: InboxFilter, text: string): TodoEntry[] {
  const q = text.trim().toLowerCase();
  return todos
    .filter((td) => filter === 'all' || inboxGroup(td) === filter)
    .filter((td) => !q || `${td.title}\n${td.project ?? ''}\n${td.actor ?? ''}`.toLowerCase().includes(q))
    .sort((a, b) => Number(b.unread) - Number(a.unread) || b.updatedAt.localeCompare(a.updatedAt));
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
  onOpen,
  onDone,
  onBrowser,
}: {
  todos: TodoEntry[];
  filter: InboxFilter;
  text: string;
  selectedId?: string;
  doneIds: Set<string>;
  canDone: boolean;
  onOpen: (todo: TodoEntry) => void;
  onDone: (todo: TodoEntry) => void;
  onBrowser: (url: string) => void;
}) {
  const shown = inboxShown(todos, filter, text);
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
            : t`No to-do matches this filter.`}
        </p>
      </div>
    );
  }
  return (
    <ul className="axn-tracker-scroll mx-auto flex w-full max-w-[920px] flex-col gap-px overflow-y-auto p-3">
      {shown.map((td) => (
        <Row
          key={td.id}
          todo={td}
          selected={td.id === selectedId}
          done={doneIds.has(td.id)}
          canDone={canDone}
          onOpen={() => onOpen(td)}
          onDone={() => onDone(td)}
          onBrowser={td.url ? () => onBrowser(td.url!) : undefined}
        />
      ))}
    </ul>
  );
}
