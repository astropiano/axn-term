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
  /** The epic / parent issue, when the tracker says (Jira `parent`). */
  parent?: { key: string; title: string };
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
  /**
   * Items that are on the tracker's backlog, not on the board — Jira's
   * backlog: a Scrum board's issues outside the active sprint, a Kanban
   * board's "Backlog" column. Absent = the tracker has no backlog apart from
   * the board; `items` never include them.
   */
  backlog?: TrackerItem[];
  /**
   * The swimlanes the tracker itself has configured for the board (Jira's
   * board settings → Layout → Swimlanes). `custom` — JQL lanes the tracker
   * has already sorted the items into (`lanes` in order, the default one last,
   * `laneOf` the lane of each item key); any other strategy is a grouping the
   * view computes itself.
   */
  swimlanes?: BoardSwimlanes;
  /** True when the tracker returned more items than were loaded. */
  truncated?: boolean;
  /** Items the tracker reports for the board, when it says (may exceed `items` while loading). */
  total?: number;
  /** The viewer's login as it appears in `TrackerUser.login` — drives `assignee:@me`. */
  viewer?: string;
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
  /** Short label of the subject (`ABC-1`), when it has a key. */
  ref?: string;
  /** Issue type (Jira issuetype, `Bug`). */
  type?: string;
  /** Tracker status (`In Progress`) and its category, when the tracker says. */
  status?: string;
  category?: StateCategory;
}

/** How a list row gets to the sessions working on its item: who they are, and going to one. Stable, so memoised rows stay cheap. */
export interface SessionJumpApi {
  sessionsOf: (itemKey: string) => LinkedSession[];
  go: (sessionId: string) => void;
}

/** A session that works on an item — what the views offer as a jump target. */
export interface LinkedSession {
  id: string;
  label: string;
  /** Longer description for the tooltip (the session's title, branch and folder). */
  tip?: string;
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
  /** Extra properties the tracker knows (branch, review, checks, priority…), shown in the meta grid. */
  facts?: DetailFact[];
  /** Comments on the item in all; `comments` may hold only the latest. */
  commentCount?: number;
  /** Transitions the tracker offers right now (Jira workflow, open/close elsewhere). */
  transitions: { id: string; name: string; category?: StateCategory }[];
}

/** A known property kind: the view owns the (translated) label and how the value reads. */
export type FactKind =
  | 'branch'
  | 'review'
  | 'checks'
  | 'changes'
  | 'mergeable'
  | 'milestone'
  | 'priority'
  | 'due'
  | 'weight'
  | 'linked'
  | 'estimate';

/**
 * `review`: approved | changes_requested | review_required.
 * `checks`: success | failure | pending | error (pipeline / status rollup).
 * `mergeable`: mergeable | conflicting | blocked.
 */
export interface DetailFact {
  kind: FactKind;
  value: string;
  url?: string;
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
  /** Whether a status counts as in progress for the Inbox's In flight tab; absent = the "in progress" category. */
  isActive?(status: string, category: StateCategory | undefined, settings: PluginSettings): boolean;
  /** The configured chip colour of a status (Jira `status-colors`); absent = the category's own tone. */
  statusColor?(status: string, category: StateCategory | undefined, settings: PluginSettings): string | undefined;

  /** The tracker keeps a backlog apart from the board (Jira): the view offers it as its own view. */
  hasBacklog?: boolean;
  listBoards?(settings: PluginSettings): Promise<BoardRef[]>;
  /**
   * Loads every item of the board. `onProgress` receives the board so far
   * after each page, so a large board paints before its last page lands.
   */
  loadBoard?(board: BoardRef, settings: PluginSettings, onProgress?: (partial: Board) => void): Promise<Board>;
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

export type BoardSwimlanes =
  | { strategy: 'none' }
  | { strategy: Exclude<SwimlaneKey, 'none'> }
  | {
      strategy: 'custom';
      lanes: { id: string; name: string }[];
      /** Item key → lane id; an item missing from it belongs to `defaultLane`. */
      laneOf: Record<string, string>;
      defaultLane?: string;
    };

/** How the board's items are grouped into horizontal swimlanes (Jira's "Group by"). */
export type SwimlaneKey = 'none' | 'assignee' | 'type' | 'parent' | 'project';

export interface Swimlane {
  /** Stable id; `''` is the lane of items without a value (unassigned, no epic …). */
  id: string;
  /** Display name; empty for the no-value lane — the view says what it is. */
  name: string;
  items: TrackerItem[];
}

/**
 * Items grouped by `by`: named lanes alphabetically, the no-value lane last.
 * `none` is one nameless lane with everything. An item with several assignees
 * sits in the lane of the first.
 */
export function swimlanesOf(items: TrackerItem[], by: SwimlaneKey): Swimlane[] {
  if (by === 'none') return [{ id: '__all', name: '', items }];
  const valueOf = (i: TrackerItem): { id: string; name: string } => {
    if (by === 'assignee') {
      const a = i.assignees[0];
      return a ? { id: a.login, name: a.name || a.login } : { id: '', name: '' };
    }
    if (by === 'type') return { id: i.type ?? '', name: i.type ?? '' };
    if (by === 'project') return { id: i.project ?? '', name: i.project ?? '' };
    return i.parent ? { id: i.parent.key, name: i.parent.title ? `${i.parent.key} · ${i.parent.title}` : i.parent.key } : { id: '', name: '' };
  };
  const groups = new Map<string, Swimlane>();
  for (const item of items) {
    const v = valueOf(item);
    const g = groups.get(v.id) ?? { id: v.id, name: v.name, items: [] };
    g.items.push(item);
    groups.set(v.id, g);
  }
  return [...groups.values()].sort((a, b) => (a.id === '' ? 1 : b.id === '' ? -1 : a.name.localeCompare(b.name)));
}

/**
 * The bands a board shows for `swimlane`: `none` — no bands (undefined); `board` —
 * the swimlanes the tracker configured (its own JQL lanes in its order, an
 * item the tracker did not place in its default lane; or the configured
 * grouping); any other key — that grouping.
 */
export function boardBands(items: TrackerItem[], swimlane: SwimlaneKey | 'board', configured?: BoardSwimlanes): (Swimlane & { grouping?: SwimlaneKey })[] | undefined {
  if (swimlane === 'none') return undefined;
  if (swimlane !== 'board') return swimlanesOf(items, swimlane).map((g) => ({ ...g, grouping: swimlane }));
  if (!configured || configured.strategy === 'none') return [{ id: '', name: '', items }];
  if (configured.strategy === 'custom') {
    const groups: Swimlane[] = configured.lanes.map((l) => ({ id: l.id, name: l.name, items: [] }));
    const fallback = groups.find((g) => g.id === configured.defaultLane) ?? groups[groups.length - 1];
    for (const item of items) (groups.find((g) => g.id === configured.laneOf[item.key]) ?? fallback)?.items.push(item);
    return groups;
  }
  return swimlanesOf(items, configured.strategy).map((g) => ({ ...g, grouping: configured.strategy as SwimlaneKey }));
}

/** The backlog as a one-column board, so the list view can show it like any other. */
export function backlogAsBoard(board: Board): Board {
  const items = board.backlog ?? [];
  return {
    ...board,
    columns: [{ id: 'backlog', name: 'Backlog', category: 'new', droppable: false }],
    items,
    placement: Object.fromEntries(items.map((i) => [i.key, 'backlog'])),
    total: items.length,
    backlog: undefined,
  };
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

/**
 * A parsed filter: free words plus `key:value` qualifiers, each negatable
 * with a leading `-`. Keys: `assignee:` (`@me`, `none`), `label:`, `repo:` /
 * `project:`, `type:`, `is:` (`issue`, `pr`, `draft`, `open`, `closed`,
 * `done`), `status:`. Values match case-insensitively by substring, quoted
 * values may hold spaces (`label:"good first issue"`).
 */
export interface FilterTerm {
  key?: string;
  value: string;
  negate: boolean;
}

export function parseFilter(filter: string): FilterTerm[] {
  const terms: FilterTerm[] = [];
  const re = /(-?)(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi;
  for (const m of filter.matchAll(re)) {
    const value = (m[3] ?? m[4] ?? '').toLowerCase();
    if (!value && !m[2]) continue;
    terms.push({ key: m[2]?.toLowerCase(), value, negate: m[1] === '-' });
  }
  return terms;
}

const KEY_ALIAS: Record<string, string> = { repo: 'project', proj: 'project', label: 'label', labels: 'label', assignee: 'assignee', author: 'assignee', is: 'is', type: 'type', status: 'status', state: 'status' };

function termMatches(item: TrackerItem, term: FilterTerm, viewer?: string): boolean {
  const v = term.value;
  const has = (s: string | undefined) => !!s && s.toLowerCase().includes(v);
  switch (term.key ? (KEY_ALIAS[term.key] ?? term.key) : undefined) {
    case 'assignee':
      if (v === 'none') return item.assignees.length === 0;
      if (v === '@me') return !!viewer && item.assignees.some((a) => a.login === viewer);
      return item.assignees.some((a) => has(a.login) || has(a.name));
    case 'label':
      if (v === 'none') return item.labels.length === 0;
      return item.labels.some((l) => has(l.name));
    case 'project':
      return has(item.project);
    case 'type':
      return has(item.type) || item.kind === v;
    case 'status':
      return has(item.status);
    case 'is':
      if (v === 'pr' || v === 'mr' || v === 'pull') return item.kind === 'pull';
      if (v === 'issue') return item.kind === 'issue';
      if (v === 'draft') return item.kind === 'draft';
      if (v === 'open') return item.category !== 'done';
      if (v === 'closed' || v === 'done') return item.category === 'done';
      return false;
    default: {
      const hay = [item.ref, item.title, item.project ?? '', item.type ?? '', ...item.labels.map((l) => l.name), ...item.assignees.flatMap((a) => [a.login, a.name ?? ''])]
        .join('\n')
        .toLowerCase();
      // An unknown `key:` is plain text (`http://…`, `fix:`).
      return hay.includes(term.key ? `${term.key}:${v}` : v);
    }
  }
}

/** Every term must hold (negated ones must not). */
export function matchesFilter(item: TrackerItem, filter: string | FilterTerm[], viewer?: string): boolean {
  const terms = typeof filter === 'string' ? parseFilter(filter) : filter;
  return terms.every((t) => termMatches(item, t, viewer) !== t.negate);
}

export type SortOrder = 'board' | 'updated' | 'oldest' | 'title' | 'ref';

const refNumber = (ref: string) => Number(/(\d+)$/.exec(ref)?.[1] ?? 0);

/** Items in `order`; `board` keeps the tracker's order (rank, project position). */
export function sortItems(items: TrackerItem[], order: SortOrder): TrackerItem[] {
  if (order === 'board') return items;
  const out = [...items];
  const ts = (i: TrackerItem) => (i.updatedAt ? Date.parse(i.updatedAt) || 0 : 0);
  if (order === 'updated') out.sort((a, b) => ts(b) - ts(a));
  else if (order === 'oldest') out.sort((a, b) => ts(a) - ts(b));
  else if (order === 'title') out.sort((a, b) => a.title.localeCompare(b.title));
  else out.sort((a, b) => (a.project ?? '').localeCompare(b.project ?? '') || refNumber(b.ref) - refNumber(a.ref));
  return out;
}

export interface Facet {
  value: string;
  label: string;
  count: number;
}

/** Assignees, labels and projects on the board, most used first — the quick-filter menus. */
export function boardFacets(items: TrackerItem[]): { assignees: Facet[]; labels: Facet[]; projects: Facet[]; types: Facet[] } {
  const tally = (m: Map<string, Facet>, value: string, label = value) => {
    const f = m.get(value);
    if (f) f.count += 1;
    else m.set(value, { value, label, count: 1 });
  };
  const a = new Map<string, Facet>();
  const l = new Map<string, Facet>();
  const p = new Map<string, Facet>();
  const ty = new Map<string, Facet>();
  for (const i of items) {
    for (const u of i.assignees) tally(a, u.login, u.name || u.login);
    for (const x of i.labels) tally(l, x.name);
    if (i.project) tally(p, i.project);
    if (i.type) tally(ty, i.type);
  }
  const sorted = (m: Map<string, Facet>) => [...m.values()].sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
  return { assignees: sorted(a), labels: sorted(l), projects: sorted(p), types: sorted(ty) };
}

/** Puts `key:value` into `filter` (replacing that key's earlier positive term), or removes it when `value` is undefined. */
export function setFilterTerm(filter: string, key: string, value: string | undefined): string {
  const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);
  const kept = filter
    .match(/-?(?:[a-z]+:)?(?:"[^"]*"|\S+)/gi)
    ?.filter((tok) => !tok.toLowerCase().startsWith(`${key}:`)) ?? [];
  if (value !== undefined) kept.push(`${key}:${quote(value)}`);
  return kept.join(' ');
}

/** The positive value of `key` in `filter`, if any. */
export function filterTerm(filter: string, key: string): string | undefined {
  return parseFilter(filter).find((t) => t.key === key && !t.negate)?.value;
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
