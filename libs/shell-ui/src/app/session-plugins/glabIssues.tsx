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
import { gitlabProvider } from './tracker/gitlab';
import { gitlabSettings, optionCategory } from './tracker/settings';

/**
 * glab-issues — GitLab issues through the `glab` CLI: issue numbers a
 * session works on (`#123`, `123-slug`, `issue-123` in its branch, MR
 * titles or name), a ticket source over `glab api issues?<filter>` for
 * dev-workflow's backlog, hoverable `/-/issues` URLs and `group/proj#123`
 * references, session card fields, and the GitLab tracker view (issue
 * boards, to-dos inbox, issue drawer). Auth is glab's own login;
 * `hostname` covers self-hosted instances. Off by default.
 *
 * Status of an open issue, first match wins:
 * 1. a `status-labels` label (board-list labels, in board order) — the
 *    label as status; category from its name (`Done`/`Todo`-ish) or its
 *    position in the list (first new, last done, between in progress);
 * 2. a scoped label of `status-scope` (default `workflow`: `workflow::In
 *    review`) — the value after `::` as status, category from its name
 *    (done-ish done, todo-ish new, anything else in progress);
 * 3. otherwise `opened`. A closed issue is `closed` (done).
 */

/** Issues per REST page; GitLab's maximum. */
const SEARCH_PAGE = 100;
/** A runaway guard (10,000 issues), not a page budget. */
const SEARCH_PAGES = 100;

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
/** Label names — plain strings, or `{ name }` objects with `with_labels_details`. */
const labels = (raw: unknown) =>
  (Array.isArray(raw) ? raw : [])
    .map((l) => String((l && typeof l === 'object' ? (l as { name?: unknown }).name : l) ?? ''))
    .filter(Boolean);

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

/** An open issue's status from its labels (see the module doc). Undefined: no label says. */
export function labelStatus(
  issueLabels: string[],
  section: PluginSettingsSection | undefined,
): { status: string; statusCategory: string } | undefined {
  const cfg = gitlabSettings({ 'glab-issues': section ?? {} });
  const lower = issueLabels.map((l) => l.toLowerCase());
  for (const [i, name] of cfg.statusLabels.entries()) {
    if (lower.includes(name.toLowerCase())) {
      return { status: name, statusCategory: optionCategory(name, i, cfg.statusLabels.length) };
    }
  }
  if (cfg.statusScope) {
    const prefix = `${cfg.statusScope.toLowerCase()}::`;
    const scoped = issueLabels.find((l) => l.toLowerCase().startsWith(prefix));
    const value = scoped?.slice(prefix.length).trim();
    if (value) return { status: value, statusCategory: optionCategory(value, -1, 0) };
  }
  return undefined;
}

function glabIssue(raw: RawGlabIssue, section?: PluginSettingsSection): ForgeIssue | undefined {
  const iid = Number(raw.iid ?? 0);
  const url = raw.web_url ?? '';
  const project = projectOf(raw);
  const host = hostOf(raw);
  if (iid <= 0 || !url || !project || !host) return undefined;
  const state = (raw.state ?? '').toLowerCase() === 'closed' ? 'closed' : 'opened';
  const names = labels(raw.labels);
  return {
    key: issueKey(host, project, iid),
    iid,
    project,
    title: raw.title ?? '',
    state,
    ...((state === 'opened' ? labelStatus(names, section) : undefined) ?? stateStatus(state)),
    url,
    assignees: usernames(raw.assignees),
    labels: names,
    updatedAt: raw.updated_at,
  };
}

/** `--hostname` for a self-hosted GitLab (gitlab.com needs none). */
const hostArg = (host?: string) => (host && host !== 'gitlab.com' ? ` --hostname ${shellQuote(host)}` : '');

/** The user's REST filter without paging parameters (the search pages itself). */
export function searchFilter(query: string): string {
  return query
    .trim()
    .replace(/^[?&]+/, '')
    .split('&')
    .filter((p) => p && !/^(per_page|page)=/i.test(p))
    .join('&');
}

export const glabIssueAdapter: ForgeIssueAdapter = {
  id: 'glab-issues',
  cli: 'glab',
  forge: 'gitlab',
  forgeName: 'GitLab',
  defaultHost: 'gitlab.com',
  logo: 'DotSquare',
  tracker: gitlabProvider,
  setupHint: () => t`GitLab uses your glab login. Run glab auth login.`,
  boardsHint: () =>
    t`List the projects or groups whose issue boards you want under boards in the glab-issues settings.`,
  maxSearchPages: SEARCH_PAGES,
  extraSettings: [
    {
      key: 'boards',
      label: 'Boards',
      description: 'Projects or groups whose issue boards to show, comma-separated (group/project, group).',
      type: 'string',
      default: '',
    },
    {
      key: 'statusLabels',
      label: 'Status labels',
      description:
        "Labels that are an issue's workflow status, comma-separated in board order (e.g. your board lists: Doing, Review).",
      type: 'string',
      default: '',
    },
    {
      key: 'statusScope',
      label: 'Status label scope',
      description: "Scoped labels whose value is an issue's workflow status (workflow → workflow::In review). Empty: off.",
      type: 'string',
      default: 'workflow',
    },
  ],

  // `:fullpath` resolves to the repo's project — run in the checkout.
  sessionIssueCommand: (iid) =>
    forgeCliCommand('glab', `api ${shellQuote(`projects/:fullpath/issues/${Math.trunc(iid)}`)}`),

  // The project path is URL-encoded (group%2Fsub%2Fproj).
  projectIssueCommand: (project, iid, host) =>
    forgeCliCommand(
      'glab',
      `api ${shellQuote(`projects/${encodeURIComponent(project)}/issues/${Math.trunc(iid)}`)}${hostArg(host)}`,
    ),

  // The query is the REST issues filter, e.g.
  // `scope=assigned_to_me&state=opened&labels=backend`. The whole path is
  // one shell-quoted argument: nothing in the query reaches the shell.
  searchCommand: (query, host, cursor) =>
    forgeCliCommand(
      'glab',
      `api ${shellQuote(`issues?${searchFilter(query)}&per_page=${SEARCH_PAGE}&page=${Math.max(1, Math.trunc(Number(cursor ?? 1)) || 1)}`)}${hostArg(host)}`,
    ),

  // The response carries host (web_url) and project (references.full)
  // itself, so only the settings section is needed from `ctx`.
  parseIssue: (out, ctx) => {
    assertNotTruncated('glab', out);
    try {
      return glabIssue(JSON.parse(out) as RawGlabIssue, ctx.section);
    } catch {
      return undefined;
    }
  },

  parseSearch: (out, ctx) => {
    assertNotTruncated('glab', out);
    try {
      const list = JSON.parse(out) as unknown;
      const rows = Array.isArray(list) ? list : [];
      const issues = rows
        .map((i) => glabIssue(i as RawGlabIssue, ctx.section))
        .filter((i): i is ForgeIssue => !!i);
      const page = Math.max(1, Math.trunc(Number(ctx.cursor ?? 1)) || 1);
      return { issues, next: rows.length >= SEARCH_PAGE ? String(page + 1) : undefined };
    } catch {
      return { issues: [] };
    }
  },

  isNotFound: (message) => /404|not found/i.test(message),
};

export const glabIssuesPlugin = createForgeIssuePlugin(glabIssueAdapter);
