import { shellQuote } from '../../shellQuote';
import { assertNotTruncated, forgeCliCommand } from './forge';
import { createForgeIssuePlugin, issueKey, type ForgeIssue, type ForgeIssueAdapter } from './forgeIssues';

/**
 * gh-issues — GitHub issues through the `gh` CLI: issue numbers a session
 * works on (`#123`, `123-slug`, `issue-123` in its branch, MR/PR titles or
 * name — verified by `gh issue view` in the repo), a ticket source over
 * `gh api graphql` issue search for dev-workflow's backlog, hoverable
 * issue URLs and `owner/repo#123` references, session card fields, and a
 * rail/view grouping sessions under their issues. Auth is gh's own login;
 * `hostname` covers GHES. Off by default.
 */

const ISSUE_JSON_FIELDS = 'number,title,state,url,assignees,labels,updatedAt,author';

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

interface RawGqlIssue {
  number?: number;
  title?: string;
  state?: string;
  url?: string;
  updatedAt?: string;
  repository?: { nameWithOwner?: string } | null;
  assignees?: { nodes?: ({ login?: string } | null)[] } | null;
  labels?: { nodes?: ({ name?: string } | null)[] } | null;
}

const logins = (list?: ({ login?: string } | null)[] | null) =>
  (list ?? []).map((u) => u?.login ?? '').filter(Boolean);
const labelNames = (list?: ({ name?: string } | null)[] | null) =>
  (list ?? []).map((l) => l?.name ?? '').filter(Boolean);

function ghIssue(
  raw: { number?: number; title?: string; state?: string; url?: string; updatedAt?: string },
  ctx: { host: string; project: string },
  people: { assignees: string[]; labels: string[] },
): ForgeIssue | undefined {
  const iid = Number(raw.number ?? 0);
  const url = raw.url ?? '';
  if (iid <= 0 || !ctx.project || !url) return undefined;
  return {
    key: issueKey(ctx.host, ctx.project, iid),
    iid,
    project: ctx.project,
    title: raw.title ?? '',
    state: (raw.state ?? '').toUpperCase() === 'CLOSED' ? 'closed' : 'opened',
    url,
    assignees: people.assignees,
    labels: people.labels,
    updatedAt: raw.updatedAt,
  };
}

/** GraphQL string-literal escape for the user's search query. */
const gqlStr = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** `--hostname` for a GHES host (github.com needs none). */
const hostArg = (host?: string) => (host && host !== 'github.com' ? ` --hostname ${shellQuote(host)}` : '');

const SEARCH_FIELDS = `number title url state updatedAt repository { nameWithOwner } assignees(first: 5) { nodes { login } } labels(first: 10) { nodes { name } }`;

export const ghIssueAdapter: ForgeIssueAdapter = {
  id: 'gh-issues',
  cli: 'gh',
  forge: 'github',
  forgeName: 'GitHub',
  defaultHost: 'github.com',
  logo: 'CircleDot',

  sessionIssueCommand: (iid) =>
    forgeCliCommand('gh', `issue view ${Math.trunc(iid)} --json ${ISSUE_JSON_FIELDS}`),

  // `-R` takes HOST/OWNER/REPO on GHES, OWNER/REPO on github.com.
  projectIssueCommand: (project, iid, host) =>
    forgeCliCommand(
      'gh',
      `issue view ${Math.trunc(iid)} -R ${shellQuote(host && host !== 'github.com' ? `${host}/${project}` : project)} --json ${ISSUE_JSON_FIELDS}`,
    ),

  // The query is GitHub's issue-search syntax, e.g.
  // `repo:astropiano/axn-term is:open assignee:@me`.
  searchCommand: (query, host) =>
    forgeCliCommand(
      'gh',
      `api graphql${hostArg(host)} -f query=${shellQuote(
        `query { search(type: ISSUE, first: 50, query: "${gqlStr(query)}") { nodes { ... on Issue { ${SEARCH_FIELDS} } } } }`,
      )}`,
    ),

  parseIssue: (out, ctx) => {
    assertNotTruncated('gh', out);
    try {
      const raw = JSON.parse(out) as RawGhIssue;
      return ghIssue(raw, ctx, { assignees: logins(raw.assignees), labels: labelNames(raw.labels) });
    } catch {
      return undefined;
    }
  },

  parseSearch: (out, ctx) => {
    assertNotTruncated('gh', out);
    try {
      const nodes =
        (JSON.parse(out) as { data?: { search?: { nodes?: (RawGqlIssue | null)[] } } }).data?.search
          ?.nodes ?? [];
      return nodes.flatMap((n) => {
        const project = n?.repository?.nameWithOwner ?? '';
        if (!n || !project) return [];
        const issue = ghIssue(n, { host: ctx.host, project }, {
          assignees: logins(n.assignees?.nodes),
          labels: labelNames(n.labels?.nodes),
        });
        return issue ? [issue] : [];
      });
    } catch {
      return [];
    }
  },

  isNotFound: (message) => /not found|could not resolve|no issue|404/i.test(message),
};

export const ghIssuesPlugin = createForgeIssuePlugin(ghIssueAdapter);
