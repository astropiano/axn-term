import type { PluginSettings } from '../../pluginSettings';
import { shellQuote } from '../../../shellQuote';
import { forgeHost } from '../forge';
import { parseJson, runCli } from './exec';
import type {
  Board,
  DetailFact,
  BoardColumn,
  BoardRef,
  ItemDetail,
  TodoEntry,
  TodoReason,
  TrackerItem,
  TrackerKind,
  TrackerLabel,
  TrackerProvider,
  TrackerUser,
} from './model';
import { splitList, trackerSection } from './settings';

/**
 * GitLab through `glab api`: issue boards of the configured projects/groups
 * (columns = Open, one per board list label, Closed — GitLab's own board
 * model), to-dos as the inbox, and issues/MRs in detail with close/reopen,
 * comment and assign-me. A move between label lists swaps the list labels;
 * a move to Closed/Open changes the state, the way GitLab's board does.
 */

export const OPEN_COL = '__open';
export const CLOSED_COL = '__closed';
/** Guard against a runaway loop, not a page budget. */
const ISSUE_MAX = 50_000;
/** Closed issues older than this are history, not board state. */
const CLOSED_DAYS = 30;

export function gitlabHost(settings: PluginSettings): string {
  return forgeHost(trackerSection(settings).gitlabHost) ?? 'gitlab.com';
}

const hostArg = (host: string) => (host !== 'gitlab.com' ? ` --hostname ${shellQuote(host)}` : '');
const enc = encodeURIComponent;

async function api<T>(
  host: string,
  path: string,
  method = 'GET',
  fields: Record<string, string> | [string, string][] = {},
): Promise<T> {
  const args = [`api${hostArg(host)}`, method !== 'GET' ? `-X ${method}` : '', shellQuote(path)];
  const pairs = Array.isArray(fields) ? fields : Object.entries(fields);
  for (const [k, v] of pairs) args.push(`-f ${shellQuote(`${k}=${v}`)}`);
  const out = await runCli('glab', args.filter(Boolean).join(' '));
  return (out.trim() ? parseJson<T>(out, 'GitLab') : (undefined as T));
}

// ---------------------------------------------------------------------------
// Keys: `host/group/proj#12` (issues), `host/group/proj!7` (MRs)
// ---------------------------------------------------------------------------

export const glKey = (host: string, project: string, iid: number, mr = false) =>
  `${host}/${project}${mr ? '!' : '#'}${iid}`;

export function parseGlKey(key: string): { host: string; project: string; iid: number; mr: boolean } | undefined {
  const m = /^([^/\s]+)\/(.+)([#!])(\d+)$/.exec(key);
  return m ? { host: m[1], project: m[2], iid: Number(m[4]), mr: m[3] === '!' } : undefined;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface RawUser {
  id?: number;
  username?: string;
  name?: string;
  avatar_url?: string;
}
interface RawIssue {
  id?: number;
  iid?: number;
  title?: string;
  state?: string;
  web_url?: string;
  updated_at?: string;
  created_at?: string;
  description?: string | null;
  labels?: (string | { name?: string; color?: string })[];
  assignees?: RawUser[];
  author?: RawUser;
  references?: { full?: string };
  draft?: boolean;
  issue_type?: string;
  milestone?: { title?: string; web_url?: string } | null;
  due_date?: string | null;
  weight?: number | null;
  user_notes_count?: number;
  source_branch?: string;
  target_branch?: string;
  detailed_merge_status?: string;
  has_conflicts?: boolean;
  head_pipeline?: { status?: string; web_url?: string } | null;
  changes_count?: string | null;
  time_stats?: { human_time_estimate?: string | null } | null;
}

const PIPELINE: Record<string, string> = { success: 'success', failed: 'failure', canceled: 'error', running: 'pending', pending: 'pending', created: 'pending' };

export function gitlabFacts(raw: RawIssue): DetailFact[] {
  const out: DetailFact[] = [];
  if (raw.source_branch) out.push({ kind: 'branch', value: raw.target_branch ? `${raw.source_branch} → ${raw.target_branch}` : raw.source_branch });
  const pipe = raw.head_pipeline?.status;
  if (pipe && PIPELINE[pipe]) out.push({ kind: 'checks', value: PIPELINE[pipe]!, url: raw.head_pipeline?.web_url });
  if (raw.has_conflicts) out.push({ kind: 'mergeable', value: 'conflicting' });
  else if (raw.detailed_merge_status === 'not_approved') out.push({ kind: 'review', value: 'review_required' });
  else if (raw.detailed_merge_status === 'mergeable') out.push({ kind: 'mergeable', value: 'mergeable' });
  if (raw.changes_count) out.push({ kind: 'changes', value: `${raw.changes_count}` });
  if (raw.milestone?.title) out.push({ kind: 'milestone', value: raw.milestone.title, url: raw.milestone.web_url });
  if (raw.due_date) out.push({ kind: 'due', value: raw.due_date });
  if (raw.weight != null) out.push({ kind: 'weight', value: String(raw.weight) });
  if (raw.time_stats?.human_time_estimate) out.push({ kind: 'estimate', value: raw.time_stats.human_time_estimate });
  return out;
}

const users = (list?: RawUser[]): TrackerUser[] =>
  (list ?? [])
    .filter((u) => !!u.username)
    .map((u) => ({ login: u.username!, name: u.name, avatarUrl: u.avatar_url }));

function labelsOf(list: RawIssue['labels'], colors: Map<string, string>): TrackerLabel[] {
  return (list ?? [])
    .map((l) => (typeof l === 'string' ? { name: l } : { name: l.name ?? '', color: l.color }))
    .filter((l) => l.name)
    .map((l) => ({ name: l.name, color: l.color ?? colors.get(l.name) }));
}

/** `group/proj` from `references.full` (`group/proj#12`) or the web URL. */
export function projectOf(raw: RawIssue): string | undefined {
  const full = raw.references?.full;
  const m = full ? /^(.+?)[#!]\d+$/.exec(full) : null;
  if (m) return m[1];
  const u = raw.web_url ? /^https?:\/\/[^/]+\/(.+?)\/-\//.exec(raw.web_url) : null;
  return u?.[1];
}

export function issueToItem(host: string, raw: RawIssue, colors = new Map<string, string>(), mr = false): TrackerItem | undefined {
  const project = projectOf(raw);
  if (!project || !raw.iid) return undefined;
  const state = raw.state ?? 'opened';
  const done = state === 'closed' || state === 'merged';
  return {
    key: glKey(host, project, raw.iid, mr),
    ref: `${project}${mr ? '!' : '#'}${raw.iid}`,
    kind: mr ? 'pull' : 'issue',
    title: raw.title ?? '',
    url: raw.web_url,
    status: state === 'opened' ? (raw.draft ? 'draft' : 'open') : state,
    category: done ? 'done' : raw.draft ? 'indeterminate' : 'new',
    project,
    assignees: users(raw.assignees),
    labels: labelsOf(raw.labels, colors),
    updatedAt: raw.updated_at,
    type: raw.issue_type && raw.issue_type !== 'issue' ? raw.issue_type : undefined,
    handle: raw.id ? String(raw.id) : undefined,
  };
}

interface RawBoard {
  id?: number;
  name?: string;
  project?: { path_with_namespace?: string; web_url?: string } | null;
  group?: { full_path?: string; web_url?: string } | null;
  lists?: { id?: number; position?: number; label?: { name?: string; color?: string } | null }[];
}

/** Board refs carry their scope in the id: `project:group/proj:12` / `group:group:3`. */
export function boardRefs(scope: 'project' | 'group', path: string, boards: RawBoard[]): BoardRef[] {
  return boards
    .filter((b) => b.id)
    .map((b) => {
      const web = scope === 'project' ? b.project?.web_url : b.group?.web_url;
      return {
        id: `${scope}:${path}:${b.id}`,
        title: b.name || 'Development',
        scope: path,
        url: web ? `${web}/-/boards/${b.id}` : undefined,
      };
    });
}

export function parseBoardId(id: string): { scope: 'project' | 'group'; path: string; board: number } | undefined {
  const m = /^(project|group):(.+):(\d+)$/.exec(id);
  return m ? { scope: m[1] as 'project' | 'group', path: m[2], board: Number(m[3]) } : undefined;
}

/** Open, one column per list label (in board order), Closed. */
export function columnsOfBoard(board: RawBoard): BoardColumn[] {
  const lists = [...(board.lists ?? [])]
    .filter((l) => l.label?.name)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  return [
    { id: OPEN_COL, name: 'Open', category: 'new', droppable: true },
    ...lists.map((l) => ({
      id: `label:${l.label!.name}`,
      name: l.label!.name!,
      color: l.label!.color,
      category: 'indeterminate' as const,
      droppable: true,
    })),
    { id: CLOSED_COL, name: 'Closed', category: 'done', droppable: true },
  ];
}

/** Each issue goes to Closed, its first board-list label in board order, or Open. */
export function placeIssues(columns: BoardColumn[], items: TrackerItem[]): Record<string, string> {
  const placement: Record<string, string> = {};
  for (const item of items) {
    if (item.category === 'done') {
      placement[item.key] = CLOSED_COL;
      continue;
    }
    const names = new Set(item.labels.map((l) => l.name));
    const col = columns.find((c) => c.id.startsWith('label:') && names.has(c.name));
    placement[item.key] = col?.id ?? OPEN_COL;
  }
  return placement;
}

interface RawTodo {
  id?: number;
  action_name?: string;
  target_type?: string;
  target_url?: string;
  body?: string;
  state?: string;
  updated_at?: string;
  created_at?: string;
  author?: RawUser;
  project?: { path_with_namespace?: string } | null;
  target?: RawIssue | null;
}

const TODO_REASONS: Record<string, TodoReason> = {
  assigned: 'assigned',
  review_requested: 'review_requested',
  approval_required: 'review_requested',
  mentioned: 'mentioned',
  directly_addressed: 'mentioned',
  build_failed: 'ci',
  unmergeable: 'state_change',
  merge_train_removed: 'state_change',
  marked: 'subscribed',
};

export function todoToEntry(host: string, t: RawTodo): TodoEntry | undefined {
  if (!t.id) return undefined;
  const type = t.target_type ?? '';
  const mr = type === 'MergeRequest';
  const kind: TrackerKind = mr ? 'pull' : type === 'Issue' || type === 'WorkItem' ? 'issue' : 'other';
  const project = t.project?.path_with_namespace;
  const iid = t.target?.iid;
  return {
    id: String(t.id),
    title: t.target?.title ?? t.body ?? '',
    reason: TODO_REASONS[t.action_name ?? ''] ?? 'other',
    kind,
    project,
    url: t.target_url,
    itemKey: project && iid && kind !== 'other' ? glKey(host, project, iid, mr) : undefined,
    unread: t.state === 'pending',
    updatedAt: t.updated_at ?? t.created_at ?? '',
    actor: t.author?.username,
  };
}

interface RawNote {
  id?: number;
  body?: string;
  system?: boolean;
  created_at?: string;
  author?: RawUser;
}

export function detailOf(
  host: string,
  raw: RawIssue,
  notes: RawNote[],
  me: string | undefined,
  mr: boolean,
): ItemDetail {
  const item = issueToItem(host, raw, undefined, mr);
  if (!item) throw new Error('GitLab: issue not found');
  const state = raw.state ?? 'opened';
  const transitions: ItemDetail['transitions'] =
    state === 'opened'
      ? [{ id: 'close', name: mr ? 'Close merge request' : 'Close issue', category: 'done' }]
      : state === 'closed'
        ? [{ id: 'reopen', name: mr ? 'Reopen merge request' : 'Reopen issue', category: 'new' }]
        : [];
  return {
    item,
    body: raw.description ?? '',
    author: raw.author?.username ? { login: raw.author.username, name: raw.author.name, avatarUrl: raw.author.avatar_url } : undefined,
    createdAt: raw.created_at,
    comments: notes
      .filter((n) => n.id && !n.system)
      .map((n) => ({
        id: String(n.id),
        body: n.body ?? '',
        createdAt: n.created_at ?? '',
        author: { login: n.author?.username ?? 'ghost', name: n.author?.name, avatarUrl: n.author?.avatar_url },
      })),
    assignedToMe: !!me && item.assignees.some((a) => a.login === me),
    facts: gitlabFacts(raw),
    commentCount: raw.user_notes_count,
    transitions,
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

let me: { host: string; id: number; username: string } | undefined;
async function currentUser(host: string): Promise<{ id: number; username: string }> {
  if (me?.host === host) return me;
  const u = await api<{ id?: number; username?: string }>(host, 'user');
  if (!u?.id || !u.username) throw new Error('GitLab: not signed in (glab auth login)');
  me = { host, id: u.id, username: u.username };
  return me;
}

const itemPath = (k: { project: string; iid: number; mr: boolean }) =>
  `projects/${enc(k.project)}/${k.mr ? 'merge_requests' : 'issues'}/${k.iid}`;

export const gitlabProvider: TrackerProvider = {
  id: 'gitlab',
  name: 'GitLab',
  logo: 'Gitlab',
  enabled: (settings) => trackerSection(settings).gitlab !== false,
  settingsKey: (settings) => `${gitlabHost(settings)}|${splitList(trackerSection(settings).gitlabBoards).join(',')}`,

  async listBoards(settings) {
    const host = gitlabHost(settings);
    const paths = splitList(trackerSection(settings).gitlabBoards);
    const out: BoardRef[] = [];
    for (const path of paths) {
      // A path is a project or a group; try the project first.
      try {
        out.push(...boardRefs('project', path, await api<RawBoard[]>(host, `projects/${enc(path)}/boards`)));
        continue;
      } catch {
        /* not a project */
      }
      out.push(...boardRefs('group', path, await api<RawBoard[]>(host, `groups/${enc(path)}/boards`)));
    }
    return out;
  },

  async loadBoard(ref, settings, onProgress) {
    const host = gitlabHost(settings);
    const b = parseBoardId(ref.id);
    if (!b) throw new Error(`GitLab: bad board id ${ref.id}`);
    const base = `${b.scope === 'project' ? 'projects' : 'groups'}/${enc(b.path)}`;
    const [board, viewer] = await Promise.all([api<RawBoard>(host, `${base}/boards/${b.board}`), currentUser(host).catch(() => undefined)]);
    const columns = columnsOfBoard(board);
    const colors = new Map(columns.filter((c) => c.color).map((c) => [c.name, c.color!]));
    const items: TrackerItem[] = [];
    const meta = { base, board: String(b.board) };
    const snapshot = (more: boolean): Board => ({
      ref,
      columns,
      items: [...items],
      placement: placeIssues(columns, items),
      viewer: viewer?.username,
      truncated: more,
      meta,
    });
    const since = new Date(Date.now() - CLOSED_DAYS * 86_400_000).toISOString();
    const queries = [
      `${base}/issues?state=opened&order_by=updated_at&with_labels_details=true`,
      `${base}/issues?state=closed&updated_after=${since}&order_by=updated_at&with_labels_details=true`,
    ];
    for (const [qi, q] of queries.entries()) {
      for (let page = 1; items.length < ISSUE_MAX; page++) {
        const list = await api<RawIssue[]>(host, `${q}&per_page=100&page=${page}`);
        for (const r of list) {
          const item = issueToItem(host, r, colors);
          if (item) items.push(item);
        }
        const more = list.length === 100;
        if (more || qi < queries.length - 1) onProgress?.(snapshot(true));
        if (!more) break;
      }
    }
    return snapshot(false);
  },

  async moveItem(board, item, column, settings) {
    const host = gitlabHost(settings);
    const k = parseGlKey(item.key);
    if (!k) throw new Error(`GitLab: not an issue key: ${item.key}`);
    const listLabels = board.columns.filter((c) => c.id.startsWith('label:')).map((c) => c.name);
    const remove = listLabels.filter((l) => l !== column.name).join(',');
    const fields: Record<string, string> = {};
    if (column.id === CLOSED_COL) fields.state_event = 'close';
    else {
      if (item.category === 'done') fields.state_event = 'reopen';
      if (column.id.startsWith('label:')) fields.add_labels = column.name;
      if (remove) fields.remove_labels = remove;
    }
    await api(host, itemPath(k), 'PUT', fields);
  },

  async listTodos(settings) {
    const host = gitlabHost(settings);
    const list = await api<RawTodo[]>(host, 'todos?state=pending&per_page=50');
    return (list ?? []).map((t) => todoToEntry(host, t)).filter((t): t is TodoEntry => !!t);
  },

  async markTodoDone(todo, settings) {
    await api(gitlabHost(settings), `todos/${enc(todo.id)}/mark_as_done`, 'POST');
  },

  async loadDetail(key) {
    const k = parseGlKey(key);
    if (!k) throw new Error(`GitLab: not an issue key: ${key}`);
    const [raw, notes, user] = await Promise.all([
      api<RawIssue>(k.host, itemPath(k)),
      // The newest 100, shown oldest first.
      api<RawNote[]>(k.host, `${itemPath(k)}/notes?sort=desc&order_by=created_at&per_page=100`).then((n) => (n ?? []).reverse()),
      currentUser(k.host).catch(() => undefined),
    ]);
    return detailOf(k.host, raw, notes ?? [], user?.username, k.mr);
  },

  async addComment(key, body) {
    const k = parseGlKey(key);
    if (!k) throw new Error(`GitLab: not an issue key: ${key}`);
    await api(k.host, `${itemPath(k)}/notes`, 'POST', { body });
  },

  async transition(key, transitionId) {
    const k = parseGlKey(key);
    if (!k) throw new Error(`GitLab: not an issue key: ${key}`);
    await api(k.host, itemPath(k), 'PUT', { state_event: transitionId === 'reopen' ? 'reopen' : 'close' });
  },

  async assignMe(key, assign) {
    const k = parseGlKey(key);
    if (!k) throw new Error(`GitLab: not an issue key: ${key}`);
    const user = await currentUser(k.host);
    const raw = await api<RawIssue>(k.host, itemPath(k));
    const ids = new Set((raw.assignees ?? []).map((a) => a.id).filter((n): n is number => !!n));
    if (assign) ids.add(user.id);
    else ids.delete(user.id);
    // An empty list unassigns everyone: GitLab wants `assignee_ids=0` then.
    const pairs: [string, string][] = ids.size
      ? [...ids].map((id) => ['assignee_ids[]', String(id)])
      : [['assignee_ids', '0']];
    await api(k.host, itemPath(k), 'PUT', pairs);
  },
};
