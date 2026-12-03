import { appRuntime } from '../appRuntime';
import { axnLog } from '../log';
import type { PluginSettings, PluginSettingsSection } from '../pluginSettings';
import { PluginIcon } from '../SessionPanel';
import type { ShellSession } from '../../types';
import type {
  PluginApi,
  PluginSettingField,
  SessionIdentifier,
  SessionIdentifierContext,
  SessionViewContext,
  SessionViewPlugin,
} from './plugin';
import { ChipView, peekEnrichment, registerCardEnricher, type CardChip, type CardEnrichment, type CardSubject } from './cardEnrichers';
import { registerTicketSource, type Ticket } from './ticketSources';
import type { TextTargetReader, TicketTarget } from '../textTargets';
import {
  type Forge,
  type ForgeCli,
  forgeHost,
  forgeOfRemote,
  mrKey,
  parseMrUrl,
  parseRemote,
} from './forge';
import { sessionMrTitles } from './jira';
import type { TrackerProvider } from './tracker/model';
import { TrackerPluginView, TrackerRail } from './tracker/plugin';

/**
 * Forge issue plugins — the gh-issues / glab-issues counterpart of the jira
 * plugin, sharing the forge.ts CLI/auth machinery instead of a configured
 * token: a card enricher (`owner/repo#123` or a repo-scoped `#123` in an MR
 * title, branch, workflow var or session), a ticket source for
 * dev-workflow's backlog, hoverable issue URLs and `proj#123` references,
 * session card fields, and the forge's tracker view (boards, inbox, issue
 * drawer — the shared `tracker/` library) behind a rail item whose badge is
 * the unread notifications / to-dos.
 *
 * Statuses are Jira-level: an issue's `status` is its GitHub project status
 * field value or its GitLab board-list / scoped label when it has one, and
 * `opened`/`closed` otherwise; `statusCategory` follows (see the adapters).
 *
 * Where jira keys are global (`AIACC-123`), forge issue numbers are
 * repo-scoped — so every key here carries its project, mrKey-style:
 * `host/group/proj#123`. Bare `#123` is only resolved where a repo is
 * known: the session's own checkout (`gh issue view`/`glab api
 * projects/:fullpath/issues/N` in the repo root) or the MR a card is
 * about. Terminal text scanning recognizes full `proj#123` references and
 * issue URLs — a bare `#123` in output cannot name its repo and stays
 * plain text.
 *
 * The plugins are opt-in (`defaultEnabled: false`) and quiet by
 * construction: a repo on the other forge is skipped via `forgeOfRemote`,
 * a missing or signed-out CLI fails per command without surfacing.
 */

// ---------------------------------------------------------------------------
// Issue model + key helpers
// ---------------------------------------------------------------------------

export interface ForgeIssue {
  /** `host/group/proj#123` — mrKey-shaped, self-identifying across forges/hosts. */
  key: string;
  iid: number;
  /** `group/sub/proj` or `owner/repo`, no host. */
  project: string;
  title: string;
  state: 'opened' | 'closed';
  /** Workflow status: project status / board label when known, else `state`. */
  status: string;
  /** `new` | `indeterminate` | `done`. */
  statusCategory: string;
  url: string;
  assignees: string[];
  labels: string[];
  updatedAt?: string;
}

export function issueKey(host: string, project: string, iid: number): string {
  return mrKey({ host, project, iid });
}

/** `host/group/proj#123` → its parts. */
export function parseIssueKey(key: string): { host: string; project: string; iid: number } | undefined {
  const m = /^([^/\s]+)\/(.+)#(\d+)$/.exec(key.trim());
  if (!m) return undefined;
  const iid = Number(m[3]);
  if (!Number.isInteger(iid) || iid <= 0) return undefined;
  return { host: m[1].toLowerCase(), project: m[2], iid };
}

/** The issue's web page from its key parts. */
export function issueWebUrl(forge: Forge, host: string, project: string, iid: number): string {
  return forge === 'gitlab'
    ? `https://${host}/${project}/-/issues/${iid}`
    : `https://${host}/${project}/issues/${iid}`;
}

/** A forge issue web URL → its key parts (GitLab `/-/issues|work_items/N`, GitHub `/issues/N`). */
export function parseIssueUrl(
  url: string | undefined,
): { forge: Forge; host: string; project: string; iid: number } | undefined {
  const v = url?.trim() ?? '';
  const gl = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/(?:issues|work_items)\/(\d+)/.exec(v);
  if (gl) return { forge: 'gitlab', host: gl[1].toLowerCase(), project: gl[2], iid: Number(gl[3]) };
  const gh = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/.exec(v);
  if (gh) return { forge: 'github', host: gh[1].toLowerCase(), project: gh[2], iid: Number(gh[3]) };
  return undefined;
}

// ---------------------------------------------------------------------------
// Issue references in text
// ---------------------------------------------------------------------------

/**
 * A `group/sub/proj#123` / `owner/repo#123` match in text. A first path
 * segment containing a dot reads as the forge host — our own
 * `host/proj#N` keys round-trip: `gitlab.com/g/p#2` → host gitlab.com,
 * project g/p.
 */
export interface FullRefMatch {
  host?: string;
  project: string;
  iid: number;
  start: number;
  end: number;
}

const FULL_REF = /(?<![\w/.-])([\w.-]+(?:\/[\w.-]+)+)#(\d+)(?![\d\w])/g;

/** Every project-scoped `proj#123` reference in `text`, in order. */
export function scanFullIssueRefs(text: string | undefined): FullRefMatch[] {
  if (!text) return [];
  const out: FullRefMatch[] = [];
  for (const m of text.matchAll(FULL_REF)) {
    const iid = Number(m[2]);
    if (iid <= 0) continue;
    const segments = m[1].split('/');
    const host = segments.length > 1 && segments[0].includes('.') ? segments[0] : undefined;
    const project = host ? segments.slice(1).join('/') : m[1];
    if (!project) continue;
    out.push({
      host: host?.toLowerCase(),
      project,
      iid,
      start: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    });
  }
  return out;
}

const REF_SPANS = [
  /#(\d+)(?![\d\w])/g,
  // `issue-123`, `issues/45` — the conventional spellings.
  /(?<![\w-])issues?[/-](\d+)(?![\d\w])/gi,
  // A leading `123-slug` path segment — the `gh issue develop` convention.
  /(?:^|\/)(\d{1,7})(?=-[\w])/g,
];

/**
 * Repo-scoped issue numbers in `text` — `#123`, `issue-123`, `issues/45`
 * and `123-slug` branch segments. The repo is implied by context (the
 * session's checkout, an MR's project); in bare text they mean nothing.
 */
export function findLocalIssueNumbers(text: string | undefined): number[] {
  if (!text) return [];
  const out = new Set<number>();
  for (const re of REF_SPANS) {
    for (const m of text.matchAll(re)) {
      const n = Number(m[1]);
      if (n > 0) out.add(n);
    }
  }
  return [...out];
}

const basename = (p: string | undefined) => p?.replace(/\/+$/, '').split('/').pop();

// ---------------------------------------------------------------------------
// Per-session issue derivation — first source with refs wins
// ---------------------------------------------------------------------------

export interface SessionIssueSources {
  /** Other plugins' identifiers (`host/proj#N` keys). */
  identifiers?: SessionIdentifier[];
  /** Titles of the session's MRs/PRs (glab-mr / gh-pr per-session state). */
  mrTitles: string[];
  branch?: string | null;
  name?: string;
  cwd?: string;
}

/** What a session offers for issue lookups: bare iids for its own repo, project-scoped refs beyond it. */
export interface IssueCandidates {
  /** Issue numbers in the session's own repo (`#123`, `123-slug`). */
  local: number[];
  /** `proj#123` refs — `host` when known (identifiers carry it). */
  refs: { host?: string; project: string; iid: number }[];
}

const EMPTY_CANDIDATES: IssueCandidates = { local: [], refs: [] };

function mergeCandidates(a: IssueCandidates, b: IssueCandidates): IssueCandidates {
  const seen = new Set(a.refs.map((r) => `${r.project.toLowerCase()}#${r.iid}`));
  return {
    local: [...new Set([...a.local, ...b.local])],
    refs: [...a.refs, ...b.refs.filter((r) => !seen.has(`${r.project.toLowerCase()}#${r.iid}`))],
  };
}

function refsOf(text: string | undefined): IssueCandidates {
  // A `proj#N` match also contains a bare `#N` — blank full refs out before
  // scanning local numbers so `a/b#1` doesn't double-resolve as repo issue #1.
  const stripped = text?.replace(FULL_REF, (m) => ' '.repeat(m.length));
  return {
    local: findLocalIssueNumbers(stripped),
    refs: scanFullIssueRefs(text).map((m) => ({ host: m.host, project: m.project, iid: m.iid })),
  };
}

const hasRefs = (c: IssueCandidates) => c.local.length > 0 || c.refs.length > 0;

/**
 * Issue candidates of a session, tried in order: other plugins'
 * identifiers (`host/proj#N`), its MR/PR titles, then the branch, the
 * session name (custom, else terminal-reported) and the cwd's basename —
 * the first source yielding refs wins, so a stale name never adds noise.
 */
export function sessionIssueCandidates(src: SessionIssueSources): IssueCandidates {
  const fromIds: IssueCandidates = { local: [], refs: [] };
  for (const id of src.identifiers ?? []) {
    const parsed = parseIssueKey(id.value);
    if (parsed) {
      fromIds.refs.push({ host: parsed.host, project: parsed.project, iid: parsed.iid });
    }
  }
  if (hasRefs(fromIds)) return fromIds;
  const fromTitles = src.mrTitles.reduce(
    (acc, title) => mergeCandidates(acc, refsOf(title)),
    EMPTY_CANDIDATES,
  );
  if (hasRefs(fromTitles)) return fromTitles;
  const fromBranch = refsOf(src.branch ?? undefined);
  if (hasRefs(fromBranch)) return fromBranch;
  const fromName = refsOf(src.name);
  if (hasRefs(fromName)) return fromName;
  return refsOf(basename(src.cwd));
}

// ---------------------------------------------------------------------------
// The per-CLI adapter — commands and parsers for one forge
// ---------------------------------------------------------------------------

export interface IssueParseContext {
  host: string;
  project: string;
  /** The plugin's settings section (status field, status labels …). */
  section?: PluginSettingsSection;
}

export interface ForgeIssueAdapter {
  /** Plugin id: 'gh-issues' | 'glab-issues'. */
  id: string;
  cli: ForgeCli;
  forge: Forge;
  /** 'GitHub' | 'GitLab' — used in labels and descriptions. */
  forgeName: string;
  /** The forge's default host — `host` args fall back to it. */
  defaultHost: string;
  logo: string;
  /** The forge's tracker (boards, inbox, detail) shown in the plugin's view. */
  tracker: TrackerProvider;
  /** Empty-state text while the tracker is not usable (translated at call time). */
  setupHint(): string;
  /** Empty-state text when no board is listed (translated at call time). */
  boardsHint(): string;
  /** Settings beyond `hostname` (status field, boards …). */
  extraSettings: PluginSettingField[];
  /** Search pages fetched at most (the forge's own result cap, or a runaway guard). */
  maxSearchPages: number;
  /**
   * `sh` command describing issue `iid` of the repo a command runs in —
   * exec'd in the session's repo root (`gh issue view N --json …`,
   * `glab api projects/:fullpath/issues/N`).
   */
  sessionIssueCommand(iid: number): string;
  /**
   * `sh` command describing issue `iid` of `project` from anywhere —
   * no checkout needed (`gh issue view N -R o/r`, `glab api
   * projects/<enc>/issues/N`). `host` is the configured/known forge host.
   */
  projectIssueCommand(project: string, iid: number, host?: string, section?: PluginSettingsSection): string;
  /**
   * `sh` command listing one page of issues for the ticket-source query —
   * app-level, no cwd (a GraphQL search / a REST issues filter). `cursor`
   * is the previous page's `next` (undefined: the first page).
   */
  searchCommand(query: string, host?: string, cursor?: string, section?: PluginSettingsSection): string;
  /** A `sessionIssueCommand`/`projectIssueCommand` result → the issue. */
  parseIssue(out: string, ctx: IssueParseContext): ForgeIssue | undefined;
  /**
   * A `searchCommand` result → issues and the next page's cursor (`host`
   * is the queried host — responses don't carry it).
   */
  parseSearch(
    out: string,
    ctx: Omit<IssueParseContext, 'project'> & { cursor?: string },
  ): { issues: ForgeIssue[]; next?: string };
  /** True when the failure message says the issue does not exist (vs. a network/auth problem). */
  isNotFound(message: string): boolean;
}

// ---------------------------------------------------------------------------
// Shared derivation → Ticket / CardEnrichment
// ---------------------------------------------------------------------------

/** state → the jira-style status category dev-workflow maps states from. */
export function stateCategory(state: string): string {
  return state === 'closed' ? 'done' : 'new';
}

const TONE_BY_CATEGORY: Record<string, CardChip['tone']> = {
  new: 'neutral',
  indeterminate: 'progress',
  done: 'done',
};

function issueTarget(adapter: ForgeIssueAdapter, issue: Pick<ForgeIssue, 'key'> & Partial<ForgeIssue>): TicketTarget {
  const parts = parseIssueKey(issue.key);
  const summary = issue.title ?? peekEnrichment(adapter.id, issue.key)?.fields?.[`${adapter.id}.summary`];
  return {
    kind: 'ticket',
    key: issue.key,
    url:
      issue.url ??
      (parts ? issueWebUrl(adapter.forge, parts.host, parts.project, parts.iid) : undefined),
    source: adapter.id,
    summary: summary || undefined,
    resolveSummary: async () => {
      if (summary) return summary;
      if (!parts) return undefined;
      const rt = appRuntime();
      if (!rt) return undefined;
      const found = await rt
        .exec(adapter.projectIssueCommand(parts.project, parts.iid, parts.host))
        .then((out) => adapter.parseIssue(out, parts))
        .catch(() => undefined);
      return found?.title || undefined;
    },
  };
}

function issueChip(adapter: ForgeIssueAdapter, issue: ForgeIssue, full = false): CardChip {
  const short = `#${issue.iid}`;
  const tip = [
    [issue.project, issue.title].filter(Boolean).join(' · ') || undefined,
    [
      issue.status,
      issue.assignees.length ? `@${issue.assignees.join(', @')}` : '',
      issue.labels.join(', '),
    ]
      .filter(Boolean)
      .join(' · '),
  ]
    .filter(Boolean)
    .join('\n');
  return {
    label: full ? `${short} · ${issue.status}` : short,
    tip,
    href: issue.url,
    tone: TONE_BY_CATEGORY[issue.statusCategory] ?? 'neutral',
    target: issueTarget(adapter, issue),
  };
}

function issueEnrichment(adapter: ForgeIssueAdapter, issue: ForgeIssue): CardEnrichment {
  const ns = adapter.id;
  return {
    chips: [issueChip(adapter, issue, true)],
    fields: {
      [`${ns}.key`]: issue.key,
      [`${ns}.iid`]: String(issue.iid),
      [`${ns}.project`]: issue.project,
      [`${ns}.summary`]: issue.title,
      [`${ns}.status`]: issue.status,
      [`${ns}.statusCategory`]: issue.statusCategory,
      [`${ns}.state`]: issue.state,
      [`${ns}.assignee`]: issue.assignees.join(', '),
      [`${ns}.labels`]: issue.labels.join(', '),
      [`${ns}.url`]: issue.url,
    },
  };
}

const COLOR_BY_CATEGORY: Record<string, string> = { new: 'gray', indeterminate: 'yellow', done: 'green' };

export function issueTicket(issue: ForgeIssue): Ticket {
  return {
    key: issue.key,
    summary: issue.title,
    status: issue.status,
    statusCategory: issue.statusCategory,
    url: issue.url,
    assignee: issue.assignees[0],
    type: issue.labels.join(', ') || undefined,
    color: COLOR_BY_CATEGORY[issue.statusCategory] ?? 'gray',
  };
}

/** A forge's open/closed state as a status: the fallback when no board says more. */
export function stateStatus(state: ForgeIssue['state']): Pick<ForgeIssue, 'status' | 'statusCategory'> {
  return { status: state, statusCategory: stateCategory(state) };
}

/**
 * Every page of a ticket-source search, `maxPages` at most: `run` executes
 * one page's command, the adapter parses it and names the next cursor.
 */
export async function searchAllPages(
  adapter: Pick<ForgeIssueAdapter, 'searchCommand' | 'parseSearch' | 'maxSearchPages'>,
  query: string,
  host: string,
  section: PluginSettingsSection | undefined,
  run: (command: string) => Promise<string>,
): Promise<ForgeIssue[]> {
  const out = new Map<string, ForgeIssue>();
  let cursor: string | undefined;
  for (let page = 0; page < adapter.maxSearchPages; page++) {
    const res = adapter.parseSearch(await run(adapter.searchCommand(query, host, cursor, section)), { host, section, cursor });
    for (const issue of res.issues) out.set(issue.key, issue);
    if (!res.next || res.next === cursor) break;
    cursor = res.next;
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Subject matching for the card enricher
// ---------------------------------------------------------------------------

/**
 * A card's issue key: a `proj#123` ref (host from the MR it sits on, else
 * the configured/default host) or a repo-scoped `#123`/`123-slug` against
 * the MR's own project — the first candidate with a match wins. Session
 * candidates only match through a known project (the MR's) — a bare `#5`
 * in a session name cannot name a repo by itself.
 */
export function matchIssueSubject(
  subject: CardSubject,
  adapter: ForgeIssueAdapter,
  hostname: unknown,
): string | undefined {
  const mr = subject.mr?.url ? parseMrUrl(subject.mr.url) : undefined;
  const host = mr?.host ?? forgeHost(hostname) ?? adapter.defaultHost;
  const candidates = [
    subject.mr?.title,
    subject.mr?.sourceBranch,
    ...Object.values(subject.vars ?? {}),
    subject.session?.branch,
    subject.session?.name,
    basename(subject.session?.cwd),
  ];
  for (const text of candidates) {
    const full = scanFullIssueRefs(text)[0];
    if (full) return issueKey(full.host ?? host, full.project, full.iid);
    if (mr) {
      const local = findLocalIssueNumbers(text)[0];
      if (local) return issueKey(host, mr.project, local);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Per-session refresh — verify candidate numbers in the session's repo
// ---------------------------------------------------------------------------

const ISSUE_REFRESH_DELAY_MS = 1200;
const ISSUE_STALE_MS = 300_000;

interface SessionIssuesState {
  issues?: ForgeIssue[];
}

function sessionIssues(session: ShellSession, pluginId: string): ForgeIssue[] {
  return (
    (session.pluginState?.[pluginId] as SessionIssuesState | undefined)?.issues ?? []
  );
}

function report(adapter: ForgeIssueAdapter, lastReported: { v?: string }, message: string): void {
  if (message === lastReported.v) return;
  lastReported.v = message;
  axnLog('warn', adapter.id, message);
}

// ---------------------------------------------------------------------------
// The plugin factory
// ---------------------------------------------------------------------------

export function createForgeIssuePlugin(adapter: ForgeIssueAdapter): SessionViewPlugin {
  const timers = new Map<string, number>();
  const lastFetch = new Map<string, number>();
  const lastKey = new Map<string, string>();
  const lastReported: { v?: string } = {};

  const settingsOf = (s: unknown) => s as PluginSettingsSection | undefined;
  const pluginEnabled = (settings: PluginSettings): boolean =>
    (settings[adapter.id] as { enabled?: unknown } | undefined)?.enabled === true;
  const hostnameOf = (s: unknown) => forgeHost(settingsOf(s)?.hostname);
  /** Everything a fetched status depends on: host + the status settings. */
  const statusKey = (settings: PluginSettings) => {
    const s = settingsOf(settings[adapter.id]) ?? {};
    return JSON.stringify([hostnameOf(s) ?? '', ...adapter.extraSettings.map((f) => s[f.key] ?? '')]);
  };

  /** The session's issues with everything we know: repo-verified locals + project-scoped refs. */
  async function refreshSessionIssues(ctx: SessionViewContext & PluginApi): Promise<void> {
    const session = ctx.getSession();
    const remote = session.repo?.remote;
    const hostname = hostnameOf(ctx.pluginSettings);
    // A repo clearly on the other forge is the sibling plugin's — don't
    // spawn this CLI for it on every output burst. An unrecognized host
    // falls through and the command just fails quietly.
    const detected = remote ? forgeOfRemote(remote, { [adapter.forge]: hostname }) : undefined;
    if (detected && detected !== adapter.forge) {
      if (sessionIssues(session, adapter.id).length) ctx.updatePluginState({ issues: [] });
      return;
    }
    const root = session.repo?.root;
    const loc = remote ? parseRemote(remote) : undefined;
    const candidates = sessionIssueCandidates({
      identifiers: ctx
        .getSessionIdentifiers()
        .filter((id) => id.source !== adapter.id),
      mrTitles: sessionMrTitles(session.pluginState as Record<string, unknown> | undefined),
      branch: session.repo?.branch,
      name: session.name?.trim() || session.autoName,
      cwd: session.cwd,
    });
    lastFetch.set(session.id, Date.now());
    lastKey.set(session.id, `${root ?? ''}@${session.repo?.branch ?? ''}`);

    const issues = new Map<string, ForgeIssue>();
    const settle = (issue: ForgeIssue | undefined) => {
      if (issue) issues.set(issue.key, issue);
    };
    const section = settingsOf(ctx.pluginSettings);
    if (root) {
      for (const iid of candidates.local.slice(0, 5)) {
        const host = loc?.host ?? hostname ?? adapter.defaultHost;
        try {
          // A known remote names the project: the same (status-rich) lookup as anywhere else.
          const out = await ctx.exec(
            loc?.path ? adapter.projectIssueCommand(loc.path, iid, host, section) : adapter.sessionIssueCommand(iid),
            root,
          );
          settle(adapter.parseIssue(out, { host, project: loc?.path ?? '', section }));
        } catch {
          // not an issue (or the CLI cannot reach the repo) — drop it
        }
      }
    }
    for (const ref of candidates.refs.slice(0, 5)) {
      const refHost = ref.host ?? loc?.host ?? hostname;
      try {
        const out = await ctx.exec(
          adapter.projectIssueCommand(ref.project, ref.iid, refHost, section),
          root,
        );
        settle(adapter.parseIssue(out, { host: refHost ?? adapter.defaultHost, project: ref.project, section }));
      } catch {
        // unreachable project or no such issue — drop it
      }
    }
    ctx.updatePluginState({ issues: [...issues.values()] });
  }

  function scheduleSessionRefresh(ctx: SessionViewContext & PluginApi, immediate = false): void {
    const id = ctx.session.id;
    const existing = timers.get(id);
    if (existing !== undefined) window.clearTimeout(existing);
    timers.set(
      id,
      window.setTimeout(() => {
        timers.delete(id);
        const session = ctx.getSession();
        const key = `${session.repo?.root ?? ''}@${session.repo?.branch ?? ''}`;
        const stale = Date.now() - (lastFetch.get(id) ?? 0) > ISSUE_STALE_MS;
        if (key !== lastKey.get(id) || stale) void refreshSessionIssues(ctx);
      }, immediate ? 0 : ISSUE_REFRESH_DELAY_MS),
    );
  }

  // ---------------------------------------------------------------------
  // Session card fields
  // ---------------------------------------------------------------------

  function IssueChips({ issues, full }: { issues: ForgeIssue[]; full: boolean }) {
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-1">
        {issues.map((issue) => (
          <ChipView key={issue.key} chip={issueChip(adapter, issue, full)} />
        ))}
      </span>
    );
  }

  const sessionFieldValues = (ctx: SessionViewContext & PluginApi): ForgeIssue[] =>
    sessionIssues(ctx.session, adapter.id);

  // ---------------------------------------------------------------------
  // Text targets — issue URLs and full `proj#123` refs
  // ---------------------------------------------------------------------

  function targetFor(key: string): TicketTarget {
    const parts = parseIssueKey(key);
    return issueTarget(adapter, {
      key,
      iid: parts?.iid ?? 0,
      project: parts?.project ?? '',
      title: '',
      state: 'opened',
      ...stateStatus('opened'),
      url: parts ? issueWebUrl(adapter.forge, parts.host, parts.project, parts.iid) : '',
      assignees: [],
      labels: [],
    });
  }

  const textTargets: TextTargetReader = {
    scan: (text, settings) => {
      const configuredHost = hostnameOf(settings) ?? adapter.defaultHost;
      return scanFullIssueRefs(text)
        .map((m) => ({ m, key: issueKey(m.host ?? configuredHost, m.project, m.iid) }))
        .filter(({ key }) => peekEnrichment(adapter.id, key) !== null)
        .map(({ m, key }) => ({ start: m.start, end: m.end, target: targetFor(key) }));
    },
    fromUrl: (url, settings) => {
      const parsed = parseIssueUrl(url);
      if (!parsed || parsed.forge !== adapter.forge) return undefined;
      // GitLab's `/-/issues` path is distinctive enough to claim on any
      // host (self-hosted instances); GitHub's bare `/issues/N` only on
      // github.com or the configured GHES host.
      if (
        adapter.forge === 'github' &&
        parsed.host !== 'github.com' &&
        parsed.host !== hostnameOf(settings)
      ) {
        return undefined;
      }
      return targetFor(issueKey(parsed.host, parsed.project, parsed.iid));
    },
  };

  // ---------------------------------------------------------------------
  // Cross-plugin registrations — card enricher + ticket source
  // ---------------------------------------------------------------------

  registerCardEnricher({
    id: adapter.id,
    enabled: pluginEnabled,
    match: (subject, settings) => matchIssueSubject(subject, adapter, settings[adapter.id]?.hostname),
    enrich: async (keys, settings) => {
      const rt = appRuntime();
      if (!rt) return {};
      const section = settingsOf(settings?.[adapter.id]);
      const out: Record<string, CardEnrichment> = {};
      for (const key of keys) {
        const parts = parseIssueKey(key);
        if (!parts) continue;
        try {
          const raw = await rt.exec(
            adapter.projectIssueCommand(parts.project, parts.iid, parts.host, section),
          );
          const issue = adapter.parseIssue(raw, { ...parts, section });
          if (issue) out[key] = issueEnrichment(adapter, issue);
        } catch (e) {
          const msg = String(e instanceof Error ? e.message : e);
          if (adapter.isNotFound(msg)) continue;
          report(adapter, lastReported, `enrich failed: ${msg.slice(0, 200)}`);
          throw e;
        }
      }
      return out;
    },
    settingsKey: (settings) => statusKey(settings),
  });

  registerTicketSource({
    id: adapter.id,
    enabled: pluginEnabled,
    search: async (query, settings) => {
      const rt = appRuntime();
      if (!rt) return [];
      const host = hostnameOf(settings[adapter.id]) ?? adapter.defaultHost;
      const issues = await searchAllPages(adapter, query, host, settingsOf(settings[adapter.id]), (cmd) => rt.exec(cmd));
      return issues.map(issueTicket);
    },
    settingsKey: (settings) => statusKey(settings),
  });

  // ---------------------------------------------------------------------
  // The plugin
  // ---------------------------------------------------------------------

  const plugin: SessionViewPlugin = {
    id: adapter.id,
    title: `${adapter.forgeName} issues`,
    logo: adapter.logo,
    version: '0.1.0',
    defaultEnabled: false,
    detect: [adapter.cli],
    sessionIdentifiers: (ctx: SessionIdentifierContext) =>
      sessionIssues(ctx.session, adapter.id).map((issue) => ({
        value: issue.key,
        source: adapter.id,
        label: `${adapter.forgeName} issue`,
      })),
    textTargets,
    onSessionOpen: (ctx) => scheduleSessionRefresh(ctx, true),
    onOutput: (ctx, text) => {
      if (!text) return;
      scheduleSessionRefresh(ctx);
    },
    onClose: (ctx) => {
      const timer = timers.get(ctx.session.id);
      if (timer !== undefined) window.clearTimeout(timer);
      timers.delete(ctx.session.id);
      lastFetch.delete(ctx.session.id);
      lastKey.delete(ctx.session.id);
    },
    sessionFields: [
      {
        id: 'issue',
        label: `${adapter.forgeName} issue`,
        kind: 'inline',
        zone: 'title',
        search: (ctx) => sessionFieldValues(ctx).flatMap((i) => [`#${i.iid}`, i.key, i.title]),
        value: (ctx) => {
          const issues = sessionFieldValues(ctx);
          return issues.length ? <IssueChips issues={issues} full={false} /> : null;
        },
      },
      {
        id: 'issues',
        label: `${adapter.forgeName} issues`,
        kind: 'inline',
        zone: 'always',
        search: (ctx) =>
          sessionFieldValues(ctx).flatMap((i) => [`#${i.iid}`, i.key, i.title, i.status]),
        value: (ctx) => {
          const issues = sessionFieldValues(ctx);
          return issues.length ? <IssueChips issues={issues} full /> : null;
        },
      },
    ],
    renderRail: ({ viewActive, toggleView }) => (
      <TrackerRail
        provider={adapter.tracker}
        title={plugin.title}
        icon={<PluginIcon plugin={plugin} />}
        viewActive={viewActive}
        toggleView={toggleView}
      />
    ),
    renderView: ({ appState, updateAppState, sessions, selectedSessionId, selectSession, close }) => (
      <TrackerPluginView
        provider={adapter.tracker}
        title={plugin.title}
        icon={<PluginIcon plugin={plugin} />}
        setupHint={adapter.setupHint()}
        boardsHint={adapter.boardsHint()}
        appState={appState}
        updateAppState={updateAppState}
        sessions={sessions}
        selectedSessionId={selectedSessionId}
        selectSession={selectSession}
        close={close}
      />
    ),
    settings: [
      {
        key: 'hostname',
        label: `${adapter.forgeName} hostname`,
        description:
          adapter.forge === 'github'
            ? `Overrides the ${adapter.cli} --hostname default (GHES).`
            : `Overrides the ${adapter.cli} api --hostname default (self-hosted GitLab).`,
        type: 'string',
      },
      ...adapter.extraSettings,
    ],
  };
  return plugin;
}
