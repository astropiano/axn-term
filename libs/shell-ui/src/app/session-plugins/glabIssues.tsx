import { shellQuote } from '../../shellQuote';
import { assertNotTruncated, forgeCliCommand } from './forge';
import { createForgeIssuePlugin, issueKey, type ForgeIssue, type ForgeIssueAdapter } from './forgeIssues';

/**
 * glab-issues — GitLab issues through the `glab` CLI: issue numbers a
 * session works on (`#123`, `123-slug`, `issue-123` in its branch, MR
 * titles or name — verified by `glab api projects/:fullpath/issues/N` in
 * the repo), a ticket source over `glab api issues?<filter>` for
 * dev-workflow's backlog, hoverable `/-/issues` URLs and `group/proj#123`
 * references, session card fields, and a rail/view grouping sessions
 * under their issues. Auth is glab's own login; `hostname` covers
 * self-hosted instances. Off by default.
 */

interface RawGlabIssue {
  iid?: number;
  title?: string;
  /** `opened` | `closed`. */
  state?: string;
  web_url?: string;
  references?: { full?: string } | null;
  assignees?: ({ username?: string } | null)[] | null;
  labels?: unknown;
  updated_at?: string;
}

const usernames = (list?: ({ username?: string } | null)[] | null) =>
  (list ?? []).map((u) => u?.username ?? '').filter(Boolean);
const labels = (raw: unknown) =>
  (Array.isArray(raw) ? raw : []).map((l) => String(l ?? '')).filter(Boolean);

/** The project's full path — `references.full` ends in `#<iid>`. */
const projectOf = (raw: RawGlabIssue) => (raw.references?.full ?? '').replace(/#\d+\s*$/, '');

/** The issue's host from its web URL — works on any self-hosted instance. */
const hostOf = (raw: RawGlabIssue) => {
  try {
    return new URL(raw.web_url ?? '').hostname.toLowerCase();
  } catch {
    return '';
  }
};

function glabIssue(raw: RawGlabIssue): ForgeIssue | undefined {
  const iid = Number(raw.iid ?? 0);
  const url = raw.web_url ?? '';
  const project = projectOf(raw);
  const host = hostOf(raw);
  if (iid <= 0 || !url || !project || !host) return undefined;
  return {
    key: issueKey(host, project, iid),
    iid,
    project,
    title: raw.title ?? '',
    state: (raw.state ?? '').toLowerCase() === 'closed' ? 'closed' : 'opened',
    url,
    assignees: usernames(raw.assignees),
    labels: labels(raw.labels),
    updatedAt: raw.updated_at,
  };
}

/** `--hostname` for a self-hosted GitLab (gitlab.com needs none). */
const hostArg = (host?: string) => (host && host !== 'gitlab.com' ? ` --hostname ${shellQuote(host)}` : '');

export const glabIssueAdapter: ForgeIssueAdapter = {
  id: 'glab-issues',
  cli: 'glab',
  forge: 'gitlab',
  forgeName: 'GitLab',
  defaultHost: 'gitlab.com',
  logo: 'DotSquare',

  // `:fullpath` resolves to the repo's project — run in the checkout.
  sessionIssueCommand: (iid) =>
    forgeCliCommand('glab', `api "projects/:fullpath/issues/${Math.trunc(iid)}"`),

  // The project path is URL-encoded (group%2Fsub%2Fproj).
  projectIssueCommand: (project, iid, host) =>
    forgeCliCommand(
      'glab',
      `api "projects/${encodeURIComponent(project)}/issues/${Math.trunc(iid)}"${hostArg(host)}`,
    ),

  // The query is the REST issues filter, e.g.
  // `scope=assigned_to_me&state=opened&labels=backend`. Double quotes would
  // break the double-quoted api argument, so they are stripped.
  searchCommand: (query, host) =>
    forgeCliCommand('glab', `api "issues?${query.trim().replace(/"/g, '')}&per_page=100"${hostArg(host)}`),

  // The response carries host (web_url) and project (references.full)
  // itself, so `ctx` is not needed.
  parseIssue: (out) => {
    assertNotTruncated('glab', out);
    try {
      return glabIssue(JSON.parse(out) as RawGlabIssue);
    } catch {
      return undefined;
    }
  },

  parseSearch: (out) => {
    assertNotTruncated('glab', out);
    try {
      const list = JSON.parse(out) as unknown;
      return (Array.isArray(list) ? list : [])
        .map((i) => glabIssue(i as RawGlabIssue))
        .filter((i): i is ForgeIssue => !!i);
    } catch {
      return [];
    }
  },

  isNotFound: (message) => /404|not found/i.test(message),
};

export const glabIssuesPlugin = createForgeIssuePlugin(glabIssueAdapter);
