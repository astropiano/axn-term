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
  StateCategory,
  TodoEntry,
  TodoReason,
  TrackerItem,
  TrackerKind,
  TrackerLabel,
  TrackerProvider,
  TrackerUser,
} from './model';
import { trackerSection } from './settings';

/**
 * GitHub through `gh`: Projects v2 as boards (columns = the options of the
 * project's single-select status field), notifications as the inbox, and
 * issues/PRs in detail with close/reopen, comment and assign-me. gh carries
 * its own login; `github-host` covers GHES.
 */

export const NO_STATUS = '__none';
const ITEM_PAGE = 100;
/** Projects v2 hold at most 50k items; this is a guard against a runaway loop, not a page budget. */
const ITEM_MAX = 50_000;

export function githubHost(settings: PluginSettings): string {
  return forgeHost(trackerSection(settings).githubHost) ?? 'github.com';
}

const hostArg = (host: string) => (host !== 'github.com' ? ` --hostname ${shellQuote(host)}` : '');

/** `gh api graphql` with string (`-f`) and number (`-F`) variables; the `data` object or a thrown error. */
export async function gql<T>(
  host: string,
  query: string,
  vars: Record<string, string | number | undefined> = {},
): Promise<T> {
  const args = [`api graphql${hostArg(host)}`, `-f query=${shellQuote(query)}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) continue;
    args.push(typeof v === 'number' ? `-F ${k}=${v}` : `-f ${k}=${shellQuote(v)}`);
  }
  const res = parseJson<{ data?: T; errors?: { message?: string }[] }>(
    await runCli('gh', args.join(' ')),
    'GitHub',
  );
  if (res.errors?.length) throw new Error(`GitHub: ${res.errors.map((e) => e.message).join('; ')}`);
  if (!res.data) throw new Error('GitHub: empty response');
  return res.data;
}

async function rest<T>(host: string, args: string): Promise<T> {
  const out = await runCli('gh', `api${hostArg(host)} ${args}`);
  return (out.trim() ? parseJson<T>(out, 'GitHub') : (undefined as T));
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export const ghKey = (host: string, repo: string, n: number) => `${host}/${repo}#${n}`;

export function parseGhKey(key: string): { host: string; owner: string; name: string; number: number } | undefined {
  const m = /^([^/\s]+)\/([^/\s]+)\/([^/\s#]+)#(\d+)$/.exec(key);
  return m ? { host: m[1], owner: m[2], name: m[3], number: Number(m[4]) } : undefined;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface RawUser {
  login?: string;
  name?: string | null;
  avatarUrl?: string;
}
interface RawContent {
  __typename?: string;
  id?: string;
  number?: number;
  title?: string;
  url?: string;
  state?: string;
  isDraft?: boolean;
  updatedAt?: string;
  repository?: { nameWithOwner?: string } | null;
  assignees?: { nodes?: (RawUser | null)[] } | null;
  labels?: { nodes?: ({ name?: string; color?: string } | null)[] } | null;
}

const users = (nodes?: (RawUser | null)[] | null): TrackerUser[] =>
  (nodes ?? [])
    .filter((u): u is RawUser => !!u?.login)
    .map((u) => ({ login: u.login!, name: u.name ?? undefined, avatarUrl: u.avatarUrl }));

const labels = (nodes?: ({ name?: string; color?: string } | null)[] | null): TrackerLabel[] =>
  (nodes ?? [])
    .filter((l): l is { name: string; color?: string } => !!l?.name)
    .map((l) => ({ name: l.name, color: l.color ? `#${l.color.replace(/^#/, '')}` : undefined }));

/** GitHub issue/PR state → status name + category. */
function stateOf(c: RawContent): { status: string; category: StateCategory } {
  const s = (c.state ?? '').toUpperCase();
  if (s === 'MERGED') return { status: 'merged', category: 'done' };
  if (s === 'CLOSED') return { status: 'closed', category: 'done' };
  if (c.isDraft) return { status: 'draft', category: 'indeterminate' };
  return { status: 'open', category: 'new' };
}

/** A project item's content → a card; undefined for redacted/unknown content. */
export function contentToItem(host: string, c: RawContent | null | undefined, itemId?: string): TrackerItem | undefined {
  if (!c) return undefined;
  const type = c.__typename;
  if (type === 'DraftIssue') {
    if (!itemId) return undefined;
    return {
      key: `draft:${itemId}`,
      ref: 'Draft',
      kind: 'draft',
      title: c.title ?? '',
      status: 'draft',
      category: 'new',
      assignees: users(c.assignees?.nodes),
      labels: [],
      updatedAt: c.updatedAt,
      handle: itemId,
    };
  }
  if (type !== 'Issue' && type !== 'PullRequest') return undefined;
  const repo = c.repository?.nameWithOwner;
  if (!repo || !c.number) return undefined;
  const kind: TrackerKind = type === 'PullRequest' ? 'pull' : 'issue';
  return {
    key: ghKey(host, repo, c.number),
    ref: `${repo}#${c.number}`,
    kind,
    title: c.title ?? '',
    url: c.url,
    ...stateOf(c),
    project: repo,
    assignees: users(c.assignees?.nodes),
    labels: labels(c.labels?.nodes),
    updatedAt: c.updatedAt,
    handle: itemId,
  };
}

/** A status option name → the category its column stands for. */
export function optionCategory(name: string, index: number, count: number): StateCategory {
  const n = name.toLowerCase();
  if (/done|closed|complete|shipped|merged|released|resolved/.test(n)) return 'done';
  if (/todo|to do|backlog|new|triage|inbox|icebox|ready/.test(n)) return 'new';
  if (index === 0) return 'new';
  if (index === count - 1 && count > 1) return 'done';
  return 'indeterminate';
}

const OPTION_COLORS: Record<string, string> = {
  GRAY: '#8b949e',
  BLUE: '#4493f8',
  GREEN: '#3fb950',
  YELLOW: '#d29922',
  ORANGE: '#db6d28',
  RED: '#f85149',
  PINK: '#db61a2',
  PURPLE: '#a371f7',
};

interface RawField {
  id?: string;
  name?: string;
  options?: { id: string; name: string; color?: string }[];
}

/** The project's status field: `wanted` by name (case-insensitive), else the first single-select. */
export function pickStatusField(fields: (RawField | null)[], wanted: string): RawField | undefined {
  const single = fields.filter((f): f is RawField => !!f?.id && Array.isArray(f.options));
  return single.find((f) => f.name?.toLowerCase() === wanted.toLowerCase()) ?? single[0];
}

export function columnsOf(field: RawField | undefined): BoardColumn[] {
  const options = field?.options ?? [];
  const cols: BoardColumn[] = options.map((o, i) => ({
    id: o.id,
    name: o.name,
    color: OPTION_COLORS[o.color ?? ''] ?? undefined,
    category: optionCategory(o.name, i, options.length),
    droppable: true,
  }));
  return [{ id: NO_STATUS, name: 'No status', category: 'new', droppable: !!field }, ...cols];
}

// ---------------------------------------------------------------------------
// Boards
// ---------------------------------------------------------------------------

const PROJECT_FIELDS = 'id number title url closed owner { __typename ... on User { login } ... on Organization { login } }';

interface RawProject {
  id?: string;
  number?: number;
  title?: string;
  url?: string;
  closed?: boolean;
  owner?: { login?: string } | null;
}

export function projectRefs(data: {
  viewer?: {
    projectsV2?: { nodes?: (RawProject | null)[] };
    organizations?: { nodes?: ({ projectsV2?: { nodes?: (RawProject | null)[] } } | null)[] };
  };
}): BoardRef[] {
  const all = [
    ...(data.viewer?.projectsV2?.nodes ?? []),
    ...(data.viewer?.organizations?.nodes ?? []).flatMap((o) => o?.projectsV2?.nodes ?? []),
  ];
  const seen = new Set<string>();
  const out: BoardRef[] = [];
  for (const p of all) {
    if (!p?.id || p.closed || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push({ id: p.id, title: p.title ?? `Project ${p.number}`, scope: p.owner?.login, url: p.url });
  }
  return out;
}

const BOARD_QUERY = `query($id: ID!, $after: String, $first: Int!) {
  viewer { login }
  node(id: $id) { ... on ProjectV2 {
    fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name color } } } }
    items(first: $first, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        id isArchived
        fieldValues(first: 20) { nodes { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } } }
        content {
          __typename
          ... on DraftIssue { title updatedAt assignees(first: 5) { nodes { login name avatarUrl } } }
          ... on Issue { number title url state updatedAt repository { nameWithOwner } assignees(first: 5) { nodes { login name avatarUrl } } labels(first: 8) { nodes { name color } } }
          ... on PullRequest { number title url state isDraft updatedAt repository { nameWithOwner } assignees(first: 5) { nodes { login name avatarUrl } } labels(first: 8) { nodes { name color } } }
        }
      }
    }
  } }
}`;

interface RawItem {
  id?: string;
  isArchived?: boolean;
  fieldValues?: { nodes?: ({ optionId?: string; field?: { id?: string } } | null)[] };
  content?: RawContent | null;
}

interface RawBoardPage {
  viewer?: { login?: string };
  node?: {
    fields?: { nodes?: (RawField | null)[] };
    items?: { totalCount?: number; pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: (RawItem | null)[] };
  } | null;
}

export function boardFromPages(host: string, ref: BoardRef, pages: RawBoardPage[], statusField: string): Board {
  const field = pickStatusField(pages[0]?.node?.fields?.nodes ?? [], statusField);
  const columns = columnsOf(field);
  const known = new Set(columns.map((c) => c.id));
  const items: TrackerItem[] = [];
  const placement: Record<string, string> = {};
  for (const page of pages) {
    for (const raw of page.node?.items?.nodes ?? []) {
      if (!raw?.id || raw.isArchived) continue;
      const item = contentToItem(host, raw.content, raw.id);
      if (!item) continue;
      const value = raw.fieldValues?.nodes?.find((v) => v?.field?.id && v.field.id === field?.id);
      const col = value?.optionId && known.has(value.optionId) ? value.optionId : NO_STATUS;
      placement[item.key] = col;
      items.push(item);
    }
  }
  const last = pages[pages.length - 1]?.node?.items?.pageInfo;
  return {
    ref,
    columns,
    placement,
    items,
    truncated: !!last?.hasNextPage,
    total: pages[0]?.node?.items?.totalCount,
    viewer: pages[0]?.viewer?.login,
    meta: { projectId: ref.id, fieldId: field?.id ?? '' },
  };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

interface RawNotification {
  id?: string;
  unread?: boolean;
  reason?: string;
  updated_at?: string;
  subject?: { title?: string; url?: string | null; type?: string };
  repository?: { full_name?: string; html_url?: string };
}

const REASONS: Record<string, TodoReason> = {
  assign: 'assigned',
  review_requested: 'review_requested',
  mention: 'mentioned',
  team_mention: 'mentioned',
  comment: 'comment',
  state_change: 'state_change',
  ci_activity: 'ci',
  author: 'author',
  subscribed: 'subscribed',
};

export function notificationToTodo(host: string, n: RawNotification): TodoEntry | undefined {
  if (!n.id || !n.subject) return undefined;
  const repo = n.repository?.full_name;
  const api = n.subject.url ?? '';
  const m = /\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/(\d+)$/.exec(api);
  const type = n.subject.type ?? '';
  const kind: TrackerKind = type === 'PullRequest' ? 'pull' : type === 'Issue' ? 'issue' : 'other';
  const web = host === 'github.com' ? 'https://github.com' : `https://${host}`;
  let url = n.repository?.html_url;
  let itemKey: string | undefined;
  if (m) {
    url = `${web}/${m[1]}/${m[2] === 'pulls' ? 'pull' : 'issues'}/${m[3]}`;
    itemKey = ghKey(host, m[1], Number(m[3]));
  } else if (type === 'Release' || type === 'Discussion' || type === 'CheckSuite') {
    url = n.repository?.html_url ? `${n.repository.html_url}/${type === 'Release' ? 'releases' : type === 'Discussion' ? 'discussions' : 'actions'}` : url;
  }
  return {
    id: n.id,
    title: n.subject.title ?? '',
    reason: REASONS[n.reason ?? ''] ?? 'other',
    kind,
    project: repo,
    url,
    itemKey,
    unread: !!n.unread,
    updatedAt: n.updated_at ?? '',
  };
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

const DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) {
    __typename
    ... on Issue { id number title url state body createdAt updatedAt repository { nameWithOwner } author { login avatarUrl }
      assignees(first: 10) { nodes { login name avatarUrl } } labels(first: 20) { nodes { name color } }
      milestone { title url }
      closedByPullRequestsReferences(first: 5, includeClosedPrs: true) { nodes { number url repository { nameWithOwner } } }
      comments(last: 50) { totalCount nodes { id body createdAt author { login avatarUrl } } } }
    ... on PullRequest { id number title url state isDraft body createdAt updatedAt repository { nameWithOwner } author { login avatarUrl }
      assignees(first: 10) { nodes { login name avatarUrl } } labels(first: 20) { nodes { name color } }
      milestone { title url }
      headRefName baseRefName reviewDecision mergeable additions deletions changedFiles
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      comments(last: 50) { totalCount nodes { id body createdAt author { login avatarUrl } } } }
  } }
}`;

interface RawDetail extends RawContent {
  body?: string;
  createdAt?: string;
  author?: RawUser | null;
  comments?: { totalCount?: number; nodes?: ({ id?: string; body?: string; createdAt?: string; author?: RawUser | null } | null)[] };
  milestone?: { title?: string; url?: string } | null;
  closedByPullRequestsReferences?: { nodes?: ({ number?: number; url?: string; repository?: { nameWithOwner?: string } } | null)[] };
  headRefName?: string;
  baseRefName?: string;
  reviewDecision?: string | null;
  mergeable?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commits?: { nodes?: ({ commit?: { statusCheckRollup?: { state?: string } | null } } | null)[] };
}

const lower = (v?: string | null) => (v ? v.toLowerCase() : undefined);

export function githubFacts(raw: RawDetail): DetailFact[] {
  const out: DetailFact[] = [];
  if (raw.headRefName) out.push({ kind: 'branch', value: raw.baseRefName ? `${raw.headRefName} → ${raw.baseRefName}` : raw.headRefName });
  const review = lower(raw.reviewDecision);
  if (review) out.push({ kind: 'review', value: review });
  const checks = lower(raw.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);
  if (checks) out.push({ kind: 'checks', value: checks === 'expected' ? 'pending' : checks });
  if (raw.mergeable === 'CONFLICTING') out.push({ kind: 'mergeable', value: 'conflicting' });
  if (raw.changedFiles !== undefined) out.push({ kind: 'changes', value: `+${raw.additions ?? 0} −${raw.deletions ?? 0} · ${raw.changedFiles}` });
  if (raw.milestone?.title) out.push({ kind: 'milestone', value: raw.milestone.title, url: raw.milestone.url });
  for (const pr of raw.closedByPullRequestsReferences?.nodes ?? []) {
    if (pr?.number) out.push({ kind: 'linked', value: `${pr.repository?.nameWithOwner ?? ''}#${pr.number}`, url: pr.url });
  }
  return out;
}

export function detailOf(
  host: string,
  data: { viewer?: { login?: string }; repository?: { issueOrPullRequest?: RawDetail | null } | null },
): ItemDetail {
  const raw = data.repository?.issueOrPullRequest;
  const item = contentToItem(host, raw);
  if (!raw || !item) throw new Error('GitHub: issue not found');
  const me = data.viewer?.login;
  const isPull = item.kind === 'pull';
  const s = (raw.state ?? '').toUpperCase();
  const transitions: ItemDetail['transitions'] =
    s === 'OPEN'
      ? isPull
        ? [{ id: 'close', name: 'Close pull request', category: 'done' }]
        : [
            { id: 'close', name: 'Close as completed', category: 'done' },
            { id: 'close_not_planned', name: 'Close as not planned', category: 'done' },
          ]
      : s === 'CLOSED'
        ? [{ id: 'reopen', name: isPull ? 'Reopen pull request' : 'Reopen issue', category: 'new' }]
        : [];
  return {
    item,
    body: raw.body ?? '',
    author: raw.author?.login ? { login: raw.author.login, avatarUrl: raw.author.avatarUrl } : undefined,
    createdAt: raw.createdAt,
    comments: (raw.comments?.nodes ?? [])
      .filter((c): c is NonNullable<typeof c> => !!c?.id)
      .map((c) => ({
        id: c.id!,
        body: c.body ?? '',
        createdAt: c.createdAt ?? '',
        author: { login: c.author?.login ?? 'ghost', avatarUrl: c.author?.avatarUrl },
      })),
    assignedToMe: !!me && item.assignees.some((a) => a.login === me),
    facts: githubFacts(raw),
    commentCount: raw.comments?.totalCount,
    transitions,
  };
}

async function nodeOf(key: string): Promise<{ host: string; id: string; type: string; viewerId: string }> {
  const k = parseGhKey(key);
  if (!k) throw new Error(`GitHub: not an issue key: ${key}`);
  const data = await gql<{
    viewer?: { id?: string };
    repository?: { issueOrPullRequest?: { __typename?: string; id?: string } | null } | null;
  }>(
    k.host,
    'query($owner: String!, $name: String!, $number: Int!) { viewer { id } repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) { __typename ... on Issue { id } ... on PullRequest { id } } } }',
    { owner: k.owner, name: k.name, number: k.number },
  );
  const node = data.repository?.issueOrPullRequest;
  if (!node?.id || !data.viewer?.id) throw new Error('GitHub: issue not found');
  return { host: k.host, id: node.id, type: node.__typename ?? 'Issue', viewerId: data.viewer.id };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export const githubProvider: TrackerProvider = {
  id: 'github',
  name: 'GitHub',
  logo: 'Github',
  enabled: (settings) => trackerSection(settings).github !== false,
  settingsKey: (settings) => `${githubHost(settings)}|${trackerSection(settings).githubStatusField ?? ''}`,

  async listBoards(settings) {
    const host = githubHost(settings);
    const data = await gql<Parameters<typeof projectRefs>[0]>(
      host,
      `query { viewer {
        projectsV2(first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${PROJECT_FIELDS} } }
        organizations(first: 20) { nodes { projectsV2(first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${PROJECT_FIELDS} } } } }
      } }`,
    );
    return projectRefs(data);
  },

  async loadBoard(ref, settings, onProgress) {
    const host = githubHost(settings);
    const field = String(trackerSection(settings).githubStatusField || 'Status');
    const pages: RawBoardPage[] = [];
    let after: string | undefined;
    do {
      const page = await gql<RawBoardPage>(host, BOARD_QUERY, { id: ref.id, after, first: ITEM_PAGE });
      pages.push(page);
      const info = page.node?.items?.pageInfo;
      after = info?.hasNextPage ? info.endCursor : undefined;
      if (after) onProgress?.(boardFromPages(host, ref, pages, field));
    } while (after && pages.length * ITEM_PAGE < ITEM_MAX);
    return boardFromPages(host, ref, pages, field);
  },

  async moveItem(board, item, column, settings) {
    const host = githubHost(settings);
    const { projectId, fieldId } = board.meta ?? {};
    if (!projectId || !fieldId || !item.handle) throw new Error('GitHub: this board has no status field');
    if (column.id === NO_STATUS) {
      await gql(
        host,
        'mutation($p: ID!, $i: ID!, $f: ID!) { clearProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f }) { clientMutationId } }',
        { p: projectId, i: item.handle, f: fieldId },
      );
      return;
    }
    await gql(
      host,
      'mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) { updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o } }) { clientMutationId } }',
      { p: projectId, i: item.handle, f: fieldId, o: column.id },
    );
  },

  async listTodos(settings) {
    const host = githubHost(settings);
    // --slurp wraps the pages in one array: [[...page1], [...page2]].
    const pages = await rest<RawNotification[][]>(host, `'notifications?all=false&per_page=100' --paginate --slurp`);
    const list = (pages ?? []).flat();
    return list.map((n) => notificationToTodo(host, n)).filter((t): t is TodoEntry => !!t);
  },

  async markTodoDone(todo, settings) {
    await rest(githubHost(settings), `-X DELETE ${shellQuote(`notifications/threads/${todo.id}`)}`);
  },

  async loadDetail(key) {
    const k = parseGhKey(key);
    if (!k) throw new Error(`GitHub: not an issue key: ${key}`);
    const data = await gql<Parameters<typeof detailOf>[1]>(k.host, DETAIL_QUERY, {
      owner: k.owner,
      name: k.name,
      number: k.number,
    });
    return detailOf(k.host, data);
  },

  async addComment(key, body) {
    const n = await nodeOf(key);
    await gql(n.host, 'mutation($s: ID!, $b: String!) { addComment(input: { subjectId: $s, body: $b }) { clientMutationId } }', {
      s: n.id,
      b: body,
    });
  },

  async transition(key, transitionId) {
    const n = await nodeOf(key);
    const pull = n.type === 'PullRequest';
    const mutation =
      transitionId === 'reopen'
        ? pull
          ? 'mutation($id: ID!) { reopenPullRequest(input: { pullRequestId: $id }) { clientMutationId } }'
          : 'mutation($id: ID!) { reopenIssue(input: { issueId: $id }) { clientMutationId } }'
        : pull
          ? 'mutation($id: ID!) { closePullRequest(input: { pullRequestId: $id }) { clientMutationId } }'
          : `mutation($id: ID!) { closeIssue(input: { issueId: $id, stateReason: ${transitionId === 'close_not_planned' ? 'NOT_PLANNED' : 'COMPLETED'} }) { clientMutationId } }`;
    await gql(n.host, mutation, { id: n.id });
  },

  async assignMe(key, assign) {
    const n = await nodeOf(key);
    const op = assign ? 'addAssigneesToAssignable' : 'removeAssigneesFromAssignable';
    await gql(n.host, `mutation($a: ID!, $u: ID!) { ${op}(input: { assignableId: $a, assigneeIds: [$u] }) { clientMutationId } }`, {
      a: n.id,
      u: n.viewerId,
    });
  },
};
