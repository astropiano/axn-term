import type { PluginSettings } from '../../pluginSettings';

/**
 * Tracker model: one shape for GitHub (Projects v2, notifications, issues/PRs),
 * GitLab (issue boards, to-dos, issues/MRs) and Jira (agile boards, assigned
 * work, issues). Each provider maps its API onto these types; the tracker view
 * only ever sees the generic shapes, so a fourth tracker is one more provider.
 */

export type TrackerKind = 'issue' | 'pull' | 'draft' | 'other';

/** `new` | `indeterminate` | `done` (the Jira status categories), shared by every tracker. */
export type StateCategory = 'new' | 'indeterminate' | 'done';

export interface TrackerUser {
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface TrackerLabel {
  name: string;
  /** `#rrggbb` when the tracker has a colour. */
  color?: string;
}

/** An issue, PR/MR or draft as a card. */
export interface TrackerItem {
  /** Provider-unique key (`github.com/o/r#12`, `gitlab.com/g/p#3`, `ABC-1`). */
  key: string;
  /** Short label for the card (`o/r#12`, `ABC-1`). */
  ref: string;
  kind: TrackerKind;
  title: string;
  url?: string;
  /** Tracker status name (`open`, `In Progress`). */
  status: string;
  category: StateCategory;
  /** `owner/repo`, `group/proj` or the Jira project key. */
  project?: string;
  assignees: TrackerUser[];
  labels: TrackerLabel[];
  updatedAt?: string;
  /** Type name (Jira issuetype, `Bug`). */
  type?: string;
  /** Provider-specific handle, round-tripped untouched (project item id, issue id). */
  handle?: string;
}

export interface BoardColumn {
  id: string;
  name: string;
  /** Hex or a tracker colour name mapped by the view. */
  color?: string;
  /** Category the column stands for, when known (drives the column dot). */
  category?: StateCategory;
  /** Accepts drops — false for derived columns ("No status" on a required field). */
  droppable?: boolean;
}

export interface BoardRef {
  id: string;
  title: string;
  /** Where it lives: `@user`, `org`, `group/proj`, Jira project. */
  scope?: string;
  url?: string;
}

export interface Board {
  ref: BoardRef;
  columns: BoardColumn[];
  /** Item key → column id. */
  placement: Record<string, string>;
  items: TrackerItem[];
  /** True when the tracker returned more items than were loaded. */
  truncated?: boolean;
  /** Provider-private ids the board needs for moves (project/field ids, board id). */
  meta?: Record<string, string>;
}

export type TodoReason =
  | 'assigned'
  | 'review_requested'
  | 'mentioned'
  | 'comment'
  | 'state_change'
  | 'ci'
  | 'author'
  | 'subscribed'
  | 'other';

/** A GitHub notification, a GitLab to-do, a Jira issue awaiting you. */
export interface TodoEntry {
  id: string;
  title: string;
  reason: TodoReason;
  kind: TrackerKind;
  /** `owner/repo`, `group/proj`, Jira project. */
  project?: string;
  url?: string;
  /** Item key, when the subject is an issue/PR the tracker can open in detail. */
  itemKey?: string;
  unread: boolean;
  updatedAt: string;
  /** Who acted, when the tracker says. */
  actor?: string;
}

export interface TrackerComment {
  id: string;
  author: TrackerUser;
  body: string;
  createdAt: string;
}

export interface ItemDetail {
  item: TrackerItem;
  /** Markdown (GitHub/GitLab) or flattened text (Jira ADF). */
  body: string;
  author?: TrackerUser;
  createdAt?: string;
  comments: TrackerComment[];
  /** Whether the viewer is among the assignees. */
  assignedToMe: boolean;
  /** Transitions the tracker offers right now (Jira workflow, open/close elsewhere). */
  transitions: { id: string; name: string; category?: StateCategory }[];
}

/** What a provider can do; the view hides what is absent (the seam rule: absent, not stubbed). */
export interface TrackerProvider {
  id: string;
  name: string;
  /** Lucide icon name for the tab. */
  logo: string;
  enabled(settings: PluginSettings): boolean;
  /** Fingerprint of the settings a cached result was fetched under. */
  settingsKey?(settings: PluginSettings): string;

  listBoards?(settings: PluginSettings): Promise<BoardRef[]>;
  loadBoard?(board: BoardRef, settings: PluginSettings): Promise<Board>;
  /** Moves `item` into `column` on `board` (status field, labels, transition). */
  moveItem?(board: Board, item: TrackerItem, column: BoardColumn, settings: PluginSettings): Promise<void>;

  listTodos?(settings: PluginSettings): Promise<TodoEntry[]>;
  markTodoDone?(todo: TodoEntry, settings: PluginSettings): Promise<void>;

  loadDetail?(key: string, settings: PluginSettings): Promise<ItemDetail>;
  addComment?(key: string, body: string, settings: PluginSettings): Promise<void>;
  /** Runs one of `ItemDetail.transitions`. */
  transition?(key: string, transitionId: string, settings: PluginSettings): Promise<void>;
  /** Adds (true) or removes (false) the viewer as assignee. */
  assignMe?(key: string, assign: boolean, settings: PluginSettings): Promise<void>;
}

const providers = new Map<string, TrackerProvider>();

export function registerTrackerProvider(p: TrackerProvider): void {
  providers.set(p.id, p);
}

export function trackerProviders(): TrackerProvider[] {
  return [...providers.values()];
}

export function trackerProvider(id: string): TrackerProvider | undefined {
  return providers.get(id);
}

/** Test hook. */
export function resetTrackerProviders(): void {
  providers.clear();
}

/** Columns in order with their items, unplaced items under `fallback` (or dropped). */
export function boardColumns(board: Board): { column: BoardColumn; items: TrackerItem[] }[] {
  const byColumn = new Map(board.columns.map((c) => [c.id, [] as TrackerItem[]]));
  for (const item of board.items) {
    const col = board.placement[item.key];
    byColumn.get(col ?? '')?.push(item);
  }
  return board.columns.map((column) => ({ column, items: byColumn.get(column.id) ?? [] }));
}

/** Board after moving `key` into `columnId` (optimistic update). */
export function withPlacement(board: Board, key: string, columnId: string, category?: StateCategory): Board {
  return {
    ...board,
    placement: { ...board.placement, [key]: columnId },
    items: category
      ? board.items.map((i) => (i.key === key ? { ...i, category } : i))
      : board.items,
  };
}

/** Case-insensitive match over ref, title, project, labels and assignees. */
export function matchesFilter(item: TrackerItem, filter: string): boolean {
  const q = filter.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    item.ref,
    item.title,
    item.project ?? '',
    ...item.labels.map((l) => l.name),
    ...item.assignees.flatMap((a) => [a.login, a.name ?? '']),
  ]
    .join('\n')
    .toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

/** Short relative time — `now`, `5m`, `3h`, `2d`, `4w`, or the date. */
export function shortAge(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 7 * 8) return `${Math.floor(s / (86400 * 7))}w`;
  return new Date(t).toISOString().slice(0, 10);
}
