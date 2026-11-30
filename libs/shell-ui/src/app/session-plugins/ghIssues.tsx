import { t } from '@lingui/core/macro';
import { shellQuote } from '../../shellQuote';
import type { PluginSettingsSection } from '../pluginSettings';
import { assertNotTruncated, forgeCliCommand } from './forge';
import {
  createForgeIssuePlugin,
  issueKey,
  stateStatus,
  type ForgeIssue,
  type ForgeIssueAdapter,
} from './forgeIssues';
import { githubProvider } from './tracker/github';
import { githubSettings, optionCategory } from './tracker/settings';

/**
 * gh-issues — GitHub issues through the `gh` CLI: issue numbers a session
 * works on (`#123`, `123-slug`, `issue-123` in its branch, MR/PR titles or
 * name), a ticket source over `gh api graphql` issue search for
 * dev-workflow's backlog, hoverable issue URLs and `owner/repo#123`
 * references, session card fields, and the GitHub tracker view (Projects
 * v2 boards, notifications inbox, issue drawer). Auth is gh's own login;
 * `hostname` covers GHES. Off by default.
 *
 * Status: an open issue on a Projects v2 project (any, or one of
 * `projects`) has the project's `status-field` value as its status — the
 * category from the option's name and position (`optionCategory`, as the
 * board's columns). Otherwise, and whenever it is closed, the status is
 * `opened` / `closed`. The project fields need gh's `read:project` scope;
 * without it the lookup quietly falls back to open/closed.
 */

const ISSUE_JSON_FIELDS = 'number,title,state,url,assignees,labels,updatedAt,author';
/** GitHub's search API answers at most 1,000 results — 10 pages of 100. */
const SEARCH_PAGE = 100;
const SEARCH_PAGES = 10;

interface RawProjectItem {
  project?: { number?: number; title?: string; owner?: { login?: string } | null } | null;
  fieldValueByName?: { name?: string; field?: { options?: { name?: string }[] } | null } | null;
}

interface RawGqlIssue {
  number?: number;
  title?: string;
  state?: string;
  url?: string;
  updatedAt?: string;
  repository?: { nameWithOwner?: string } | null;
  assignees?: { nodes?: ({ login?: string } | null)[] } | null;
  labels?: { nodes?: ({ name?: string } | null)[] } | null;
  projectItems?: { nodes?: (RawProjectItem | null)[] } | null;
}

/** `gh issue view --json` (no project fields). */
interface RawGhIssue {
  number?: number;
  title?: string;
  /** `OPEN` | `CLOSED`. */
  state?: string;
  url?: string;
  assignees?: ({ login?: string } | null)[] | null;
  labels?: ({ name?: string } | null)[] | null;
  updatedAt?: string;
}

const logins = (list?: ({ login?: string } | null)[] | null) =>
  (list ?? []).map((u) => u?.login ?? '').filter(Boolean);
const labelNames = (list?: ({ name?: string } | null)[] | null) =>
  (list ?? []).map((l) => l?.name ?? '').filter(Boolean);

/** Does `item`'s project match one of `wanted` (`owner/number`, number or title; empty: any)? */
function projectMatches(item: RawProjectItem, wanted: string[]): boolean {
  if (wanted.length === 0) return true;
  const p = item.project;
  if (!p) return false;
  const names = [
    p.title ?? '',
    String(p.number ?? ''),
    p.owner?.login && p.number ? `${p.owner.login}/${p.number}` : '',
  ].map((n) => n.toLowerCase());
  return wanted.some((w) => names.includes(w.toLowerCase()));
}

/**
 * The status of an open issue from its project items: the first matching
 * project with a value in the status field. Undefined: no project says.
 */
export function projectStatus(
  items: (RawProjectItem | null)[] | undefined,
  projects: string[],
): { status: string; statusCategory: string } | undefined {
  for (const item of items ?? []) {
    if (!item || !projectMatches(item, projects)) continue;
    const name = item.fieldValueByName?.name?.trim();
    if (!name) continue;
    const options = (item.fieldValueByName?.field?.options ?? []).map((o) => o.name ?? '');
    return { status: name, statusCategory: optionCategory(name, options.indexOf(name), options.length) };
  }
  return undefined;
}

function ghIssue(
  raw: Pick<RawGqlIssue, 'number' | 'title' | 'state' | 'url' | 'updatedAt' | 'projectItems'>,
  ctx: { host: string; project: string; section?: PluginSettingsSection },
  people: { assignees: string[]; labels: string[] },
): ForgeIssue | undefined {
  const iid = Number(raw.number ?? 0);
  const url = raw.url ?? '';
  if (iid <= 0 || !ctx.project || !url) return undefined;
  const state = (raw.state ?? '').toUpperCase() === 'CLOSED' ? 'closed' : 'opened';
  // A closed issue is done whatever column it was left in.
  const status =
    (state === 'opened'
      ? projectStatus(raw.projectItems?.nodes ?? undefined, githubSettings({ 'gh-issues': ctx.section ?? {} }).projects)
      : undefined) ?? stateStatus(state);
  return {
    key: issueKey(ctx.host, ctx.project, iid),
    iid,
    project: ctx.project,
    title: raw.title ?? '',
    state,
    ...status,
    url,
    assignees: people.assignees,
    labels: people.labels,
    updatedAt: raw.updatedAt,
  };
}

/** `--hostname` for a GHES host (github.com needs none). */
const hostArg = (host?: string) => (host && host !== 'github.com' ? ` --hostname ${shellQuote(host)}` : '');

const BASE_FIELDS = `number title url state updatedAt repository { nameWithOwner } assignees(first: 10) { nodes { login } } labels(first: 20) { nodes { name } }`;
const PROJECT_FIELDS = `projectItems(first: 10) { nodes { project { number title owner { ... on User { login } ... on Organization { login } } } fieldValueByName(name: $field) { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2SingleSelectField { options { name } } } } } } }`;

const issueQuery = (projects: boolean) =>
  `query($owner: String!, $name: String!, $number: Int!${projects ? ', $field: String!' : ''}) { repository(owner: $owner, name: $name) { issue(number: $number) { ${BASE_FIELDS}${projects ? ` ${PROJECT_FIELDS}` : ''} } } }`;

const searchQuery = (projects: boolean) =>
  `query($q: String!, $after: String${projects ? ', $field: String!' : ''}) { search(type: ISSUE, first: ${SEARCH_PAGE}, after: $after, query: $q) { pageInfo { hasNextPage endCursor } nodes { ... on Issue { ${BASE_FIELDS}${projects ? ` ${PROJECT_FIELDS}` : ''} } } } }`;

/**
 * `gh api graphql` with the project fields, falling back to the same query
 * without them when it fails (no `read:project` scope) — the first
 * attempt's output is captured, so a failed partial answer never leaks.
 */
function graphqlWithFallback(host: string | undefined, query: (projects: boolean) => string, vars: string[], field: string): string {
  const call = (projects: boolean) =>
    `gh api graphql${hostArg(host)} -f query=${shellQuote(query(projects))} ${vars.join(' ')}${projects ? ` -f field=${shellQuote(field)}` : ''}`;
  const guard = forgeCliCommand('gh', '').replace(/ gh $/, '');
  return `${guard} out=$(${call(true)} 2>/dev/null) && printf '%s\\n' "$out" || ${call(false)}`;
}

const sectionOf = (section?: PluginSettingsSection) => githubSettings({ 'gh-issues': section ?? {} });

export const ghIssueAdapter: ForgeIssueAdapter = {
  id: 'gh-issues',
  cli: 'gh',
  forge: 'github',
  forgeName: 'GitHub',
  defaultHost: 'github.com',
  logo: 'CircleDot',
  tracker: githubProvider,
  setupHint: () => t`GitHub uses your gh login. Run gh auth login, and gh auth refresh -s read:project for project boards.`,
  boardsHint: () =>
    t`Create a project on GitHub — its status field becomes the board's columns. Pick the field under status-field in the gh-issues settings.`,
  maxSearchPages: SEARCH_PAGES,
  extraSettings: [
    {
      key: 'statusField',
      label: 'Status field',
      description:
        "The single-select project field whose options are the board's columns and an issue's workflow status (default Status).",
      type: 'string',
      default: 'Status',
    },
    {
      key: 'projects',
      label: 'Status projects',
      description:
        'Projects whose status field gives an issue its workflow status, comma-separated (owner/number, number or title). Empty: any project the issue is on.',
      type: 'string',
      default: '',
    },
  ],

  sessionIssueCommand: (iid) =>
    forgeCliCommand('gh', `issue view ${Math.trunc(iid)} --json ${ISSUE_JSON_FIELDS}`),

  projectIssueCommand: (project, iid, host, section) => {
    const [owner, ...rest] = project.split('/');
    return graphqlWithFallback(
      host,
      issueQuery,
      [`-f owner=${shellQuote(owner)}`, `-f name=${shellQuote(rest.join('/'))}`, `-F number=${Math.trunc(iid)}`],
      sectionOf(section).statusField,
    );
  },

  // The query is GitHub's issue-search syntax, e.g.
  // `repo:astropiano/axn-term is:open assignee:@me` — passed as a variable.
  searchCommand: (query, host, cursor, section) =>
    graphqlWithFallback(
      host,
      searchQuery,
      [`-f q=${shellQuote(query)}`, ...(cursor ? [`-f after=${shellQuote(cursor)}`] : [])],
      sectionOf(section).statusField,
    ),

  parseIssue: (out, ctx) => {
    assertNotTruncated('gh', out);
    try {
      const parsed = JSON.parse(out) as RawGhIssue & { data?: { repository?: { issue?: RawGqlIssue | null } | null } };
      if (parsed.data) {
        const raw = parsed.data.repository?.issue;
        if (!raw) return undefined;
        return ghIssue(raw, ctx, { assignees: logins(raw.assignees?.nodes), labels: labelNames(raw.labels?.nodes) });
      }
      return ghIssue(parsed, ctx, { assignees: logins(parsed.assignees), labels: labelNames(parsed.labels) });
    } catch {
      return undefined;
    }
  },

  parseSearch: (out, ctx) => {
    assertNotTruncated('gh', out);
    try {
      const search = (
        JSON.parse(out) as {
          data?: {
            search?: {
              nodes?: (RawGqlIssue | null)[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            };
          };
        }
      ).data?.search;
      const issues = (search?.nodes ?? []).flatMap((n) => {
        const project = n?.repository?.nameWithOwner ?? '';
        if (!n || !project) return [];
        const issue = ghIssue(n, { host: ctx.host, project, section: ctx.section }, {
          assignees: logins(n.assignees?.nodes),
          labels: labelNames(n.labels?.nodes),
        });
        return issue ? [issue] : [];
      });
      const next = search?.pageInfo?.hasNextPage ? (search.pageInfo.endCursor ?? undefined) : undefined;
      return { issues, next };
    } catch {
      return { issues: [] };
    }
  },

  isNotFound: (message) => /not found|could not resolve|no issue|404/i.test(message),
};

export const ghIssuesPlugin = createForgeIssuePlugin(ghIssueAdapter);
