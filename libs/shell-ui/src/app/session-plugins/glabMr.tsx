import { plural, t } from '@lingui/core/macro';
import { Fold, MotionList, surfaceRef } from '../../motion';
import { FoldChevron } from '../FoldChevron';
import { Plural } from '@lingui/react/macro';
import { axnLog } from '../log';
import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { PublishPanelStatus } from '../PanelStatusSection';
import { ghostButtonClass } from '../chromeStyles';
import { PanelHeader, PanelHeaderButton, PanelHeaderChip, PanelHeaderSpacer } from '../PanelHeader';
import { usePluginSettingsOptional } from '../PluginSettingsProvider';
import { ForgeSetup, suggestForgeHost } from './forgeSetup';
import { appRuntime } from '../appRuntime';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  GitMerge,
  Globe,
  History,
  List,
  MessageSquare,
  Orbit,
  PenLine,
  RefreshCw,
  Text,
  X,
  Zap,
  AlertTriangle,
  Check,
} from 'lucide-react';
import type {
  PluginApi,
  SessionIdentifier,
  SessionIdentifierContext,
  SessionViewContext,
  SessionViewPlugin,
} from './plugin';
import type { RepoInfo, ShellSession, SessionAttention} from '../../types';
import {
  createMrPeopleCache,
  mrActionProviders,
  registerMrResolver,
  type MrRef,
  type MrRowEnv,
} from './mrActions';
import { branchIdentifiers } from '../sessionBranches';
import { MrActionColumn, useSharedActionColumnWidth } from './MrActionColumn';
import { MrMap } from './mrMap';
import { Segmented } from './tracker/parts';
import { CardChips, NAMED_CHIP_COLORS } from './cardEnrichers';
import { MrStatusChip, worstTone, type MrTone } from './mrStatus';
import {
  MR_SORT_MODES,
  mrHiddenByFlags,
  mrVisible,
  sortMrs,
  type MrSortMode,
} from './mrList';
import { MrDescription } from './mrDescription';
import {
  findMerged,
  mergedVerdict,
  repoSig,
  type MergedCandidate,
  type SessionMerged,
} from './mrMerged';
import { shellQuote } from '../../shellQuote';
import { sessionLastSelectedAt } from '../attention';
import { getSessionViewPlugins, isPluginEnabled } from './index';
import { PanelSearch, PluginIcon } from '../SessionPanel';
import { toggleCollapsedGroup, useCollapsedGroup } from '../collapsedGroups';
import { RailItem } from '../RailItem';
import type { PluginSettings } from '../pluginSettings';
import {
  type MrPeople,
  authCommand,
  defaultHostNote,
  classifyCliError,
  compactCliError,
  assertNotTruncated,
  isAuthHintRelevant,
  forgeCheckouts,
  forgeCliCommand,
  forgeHost,
  forgeOfRemote,
  forgeRailMode,
  parseRemote,
  patchChangesState,
  repoRootsSetting,
  splitByRole,
  type CliFailure,
} from './forge';
import { relativeAgo } from './relativeTime';

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

/** One resolvable discussion thread on an MR (GraphQL shape, normalized). */
export interface MrDiscussion {
  resolvable: boolean;
  resolved: boolean;
  /** Note authors in chronological order. */
  notes: string[];
  /** When the newest note was posted (ISO), when known. */
  lastAt?: string;
}

export interface MrThreadSummary {
  waitingForMe: number;
  waitingForOther: number;
  /** The newest note across the open threads; `author` is `you` for mine. */
  lastComment?: { author: string; at: string };
}

/** An open merge request as tracked by the glab-mr plugin. */
export interface GlabMrItem {
  /** project fullPath + '!' + iid — unique across projects. */
  key: string;
  iid: number;
  /** e.g. `!75` */
  reference: string;
  title: string;
  /** MR body text (may be empty). */
  description: string;
  url: string;
  /** e.g. `mygroup/dev/axn-dev-cli` */
  project: string;
  sourceBranch: string;
  targetBranch: string;
  draft: boolean;
  conflicts: boolean;
  /** detailed_merge_status, lowercased (e.g. `mergeable`, `ci_still_running`). */
  mergeStatus: string;
  /** head pipeline status, lowercased; null when no pipeline exists. */
  pipeline: string | null;
  /** Fully approved (all required approvals). */
  approved: boolean;
  /** usernames that approved. */
  approvedBy: string[];
  author: string;
  assignees: string[];
  reviewers: string[];
  updatedAt: string;
  discussions: MrDiscussion[];
  /** Unresolved threads as counted by GitLab; wins over `discussions` when set. */
  openThreadCount?: number;
  /** User (non-system) notes as counted by GitLab. */
  noteCount?: number;
  threadSummary?: MrThreadSummary;
}

/** Per-session MR summary stored in pluginState (`glab-mr.mrs`). */
interface SessionMr {
  iid: number;
  reference: string;
  title: string;
  url: string;
  draft: boolean;
  conflicts: boolean;
  discussionsResolved: boolean;
  /** Unresolved resolvable threads; absent when the discussions fetch failed. */
  openThreads?: number;
  threadSummary?: MrThreadSummary;
  mergeStatus: string;
  pipeline: string | null;
}

// ---------------------------------------------------------------------------
// Classification helpers (pure — unit tested)
// ---------------------------------------------------------------------------

/** Number of unresolved resolvable discussion threads. */
export function openThreads(mr: Pick<GlabMrItem, 'discussions' | 'openThreadCount'>): number {
  return mr.openThreadCount ?? mr.discussions.filter((d) => d.resolvable && !d.resolved).length;
}

/**
 * Unresolved threads I participate in — i.e. resolvable, unresolved
 * discussions that contain at least one note by `me`.
 */
export function myOpenThreads(
  mr: Pick<GlabMrItem, 'discussions'>,
  me: string,
): MrDiscussion[] {
  return mr.discussions.filter(
    (d) => d.resolvable && !d.resolved && d.notes.includes(me),
  );
}

/**
 * A thread I participate in got an answer: the last note in an unresolved
 * thread of mine is not mine.
 */
export function myThreadsAnswered(
  mr: Pick<GlabMrItem, 'discussions'>,
  me: string,
): boolean {
  return myOpenThreads(mr, me).some((d) => d.notes[d.notes.length - 1] !== me);
}

export function summarizeOpenThreads(
  mr: Pick<GlabMrItem, 'discussions'>,
  me: string,
): MrThreadSummary {
  const summary: MrThreadSummary = { waitingForMe: 0, waitingForOther: 0 };
  for (const discussion of mr.discussions) {
    if (!discussion.resolvable || discussion.resolved) continue;
    const last = discussion.notes[discussion.notes.length - 1];
    if (!last) continue;
    if (last === me) summary.waitingForOther += 1;
    else summary.waitingForMe += 1;
    const at = discussion.lastAt;
    if (at && (!summary.lastComment || Date.parse(at) > Date.parse(summary.lastComment.at))) {
      summary.lastComment = { author: last === me ? 'you' : last, at };
    }
  }
  return summary;
}

import { extractTicketFromTitle } from '../ticketKeys';
export { extractTicketFromTitle };

/** Publishes ticket keys spotted in the session's merge request titles via ticketRegex. */
export function glabMrIdentifiers(ctx: SessionIdentifierContext): SessionIdentifier[] {
  const settings = ctx.pluginSettings as { ticketRegex?: string } | undefined;
  if (!settings?.ticketRegex) return [];
  const mrs = (ctx.pluginState as { mrs?: SessionMr[] } | undefined)?.mrs;
  if (!Array.isArray(mrs) || mrs.length === 0) return [];

  const out: SessionIdentifier[] = [];
  const seen = new Set<string>();
  for (const mr of mrs) {
    const ticket = extractTicketFromTitle(mr.title, settings.ticketRegex);
    if (ticket && !seen.has(ticket)) {
      seen.add(ticket);
      out.push({
        value: ticket,
        source: 'glab-mr',
        label: 'MR',
      });
    }
  }
  return out;
}

/**
 * "Needs action" for an MR I own (assignee, or author without assignee):
 * merge conflicts, a failing pipeline, a thread someone else answered last,
 * or approved (ready to merge). The thread *count* is every open thread, but
 * only threads waiting on me make it an action: when each open thread was
 * last answered by me, only others can resolve them — an approved MR that GitLab
 * will not merge yet then stays yellow rather than red, as in mr-inbox. Without a
 * thread summary (discussions unavailable) any open thread counts, to be safe.
 */
export function mrNeedsAction(
  mr: Pick<GlabMrItem, 'conflicts' | 'approved' | 'pipeline' | 'discussions' | 'openThreadCount'> &
    Partial<Pick<GlabMrItem, 'threadSummary' | 'mergeStatus'>>,
): boolean {
  if (mr.conflicts || mr.pipeline === 'failed') return true;
  const summary = mr.threadSummary;
  const open = openThreads(mr);
  if (!summary) return mr.approved || open > 0;
  if (summary.waitingForMe > 0) return true;
  return mr.approved && !(open > 0 && mr.mergeStatus !== 'mergeable');
}

/**
 * Things to do on an MR — the number inside its map dot: unresolved threads,
 * plus one each for a failing pipeline and merge conflicts (the `mrNeedsAction`
 * reasons a count can express).
 */
export function mrTodoCount(
  mr: Pick<GlabMrItem, 'conflicts' | 'pipeline' | 'discussions' | 'openThreadCount'>,
): number {
  return openThreads(mr) + (mr.pipeline === 'failed' ? 1 : 0) + (mr.conflicts ? 1 : 0);
}

/** Open threads that only others can resolve (every one was last answered by me). */
export function mrAwaitingOthers(
  mr: Pick<GlabMrItem, 'discussions' | 'openThreadCount'> & Partial<Pick<GlabMrItem, 'threadSummary'>>,
): boolean {
  return !!mr.threadSummary && mr.threadSummary.waitingForMe === 0 && openThreads(mr) > 0;
}

/** What the header chip needs from an MR/PR — the GitLab and GitHub session state both fit. */
export interface MrStatusFacts {
  draft: boolean;
  conflicts: boolean;
  /** head pipeline / aggregated checks, lowercased; null when none. */
  pipeline: string | null;
  /** `detailed_merge_status` (GitLab) or `mergeStateStatus` (GitHub), lowercased. */
  mergeStatus: string;
  /** Unresolved threads; undefined when the fetch failed. */
  openThreads?: number;
  discussionsResolved?: boolean;
  threadSummary?: MrThreadSummary;
  /** GitHub `reviewDecision === changes_requested`. */
  changesRequested?: boolean;
  /**
   * Set for an MR in the "review requested" bucket: the colour is then the
   * reviewer's (`mrReviewerTone`), not the owner's.
   */
  reviewer?: ReviewerFacts;
}

/** What `mrStatusTone` needs to colour an MR from the reviewer's seat. */
export interface ReviewerFacts {
  /** `mrWaitingForMe`: no review from me yet, or a thread of mine was answered. */
  waiting: boolean;
  /** I have at least one open thread on it. */
  pending: boolean;
}

/** Reviewer facts for an MR that is in `review` and not in `mine` (mine wins), else undefined. */
export function asReviewer<T extends Pick<GlabMrItem, 'key' | 'approvedBy' | 'discussions'>>(
  m: T,
  mine: Pick<GlabMrItem, 'key'>[],
  review: Pick<GlabMrItem, 'key'>[],
  me: string,
): ReviewerFacts | undefined {
  if (mine.some((x) => x.key === m.key)) return undefined;
  return review.some((x) => x.key === m.key) ? mrReviewerFacts(m, me) : undefined;
}

export function mrReviewerFacts(
  mr: Pick<GlabMrItem, 'approvedBy' | 'discussions'>,
  me: string,
): ReviewerFacts {
  return { waiting: mrWaitingForMe(mr, me), pending: myOpenThreads(mr, me).length > 0 };
}

/**
 * The chip colour for a reviewer — a reviewer does not own the merge, so the
 * owner's "ready to merge", pipeline and conflict reds do not apply:
 * red = my move (no review from me yet, or a thread of mine was answered);
 * yellow = the author has something to fix first (failing pipeline, conflicts),
 * or nothing is left for me and it is not mine to merge (e.g. I approved);
 * green = I have posted and the open threads wait on the author.
 */
export function mrReviewerTone(f: MrStatusFacts & { reviewer: ReviewerFacts }): { tone: MrTone; reasons: string[] } {
  if (f.reviewer.waiting) {
    return {
      tone: 'red',
      reasons: [f.reviewer.pending ? 'a thread of yours was answered' : 'no review from you yet'],
    };
  }
  // Blocked on the author — not mine to fix, and not "all clear" either.
  const blocked: string[] = [];
  if (f.pipeline === 'failed') blocked.push('pipeline failed');
  if (f.conflicts) blocked.push('merge conflicts');
  if (blocked.length) return { tone: 'yellow', reasons: blocked };
  if (f.reviewer.pending) return { tone: 'green', reasons: ['your threads are waiting on the author'] };
  if (f.draft) return { tone: 'gray', reasons: ['draft'] };
  return { tone: 'yellow', reasons: ['reviewed — not yours to merge'] };
}

/** The chip for a branch whose MR/PR already merged (see `mrMerged.ts`). */
export function SessionMergedChip({
  forge,
  icon,
  merged,
}: {
  forge: 'GitLab' | 'GitHub';
  icon: ReactNode;
  merged: SessionMerged;
}) {
  const { tone, reasons } = mergedVerdict(merged);
  const tip = [forge, `${merged.reference} ${merged.title}`, `  ${reasons.join(' · ')}`].join('\n');
  return (
    <MrStatusChip tone={tone} href={merged.url} tip={tip} icon={icon}>
      {merged.reference} {tone === 'violet' ? 'merged' : 'merged+'}
    </MrStatusChip>
  );
}

const PIPELINE_RUNNING = ['running', 'pending', 'created', 'preparing', 'scheduled', 'waiting_for_resource'];

/**
 * The chip colour, shared by the GitLab and GitHub plugins (same thread
 * colours as `ThreadIndicator`): red = your move — failing pipeline, conflicts,
 * changes requested, a thread someone else answered last, or all green and
 * ready to merge; orange = blocked on something outside the MR (a dependency
 * MR, a rebase) or threads we could not load; yellow = waiting on others
 * (pipeline running, every open thread last answered by you); green = nothing
 * to do; gray = draft with nothing wrong. Highest severity wins; `reasons`
 * explain it in the tooltip.
 */
export function mrStatusTone(f: MrStatusFacts): { tone: MrTone; reasons: string[] } {
  if (f.reviewer) return mrReviewerTone({ ...f, reviewer: f.reviewer });
  const red: string[] = [];
  const orange: string[] = [];
  const yellow: string[] = [];
  if (f.conflicts) red.push('merge conflicts');
  if (f.pipeline === 'failed') red.push('pipeline failed');
  if (f.changesRequested) red.push('changes requested');
  const mine = f.threadSummary?.waitingForMe ?? 0;
  if (mine > 0) red.push(`${mine} open thread${mine === 1 ? '' : 's'} waiting on you`);
  const ready = f.mergeStatus === 'mergeable' || f.mergeStatus === 'clean';
  if (ready && !f.draft && f.pipeline !== 'failed' && !f.conflicts) red.push('ready to merge — your move');

  if (f.mergeStatus === 'blocked_status') orange.push('blocked by another merge request');
  if (f.mergeStatus === 'need_rebase' || f.mergeStatus === 'behind') orange.push('needs a rebase');
  const unknownThreads = f.openThreads === undefined && f.discussionsResolved === false;
  if (unknownThreads) orange.push('open threads (details unavailable)');

  if (f.pipeline && PIPELINE_RUNNING.includes(f.pipeline)) yellow.push(`pipeline ${f.pipeline}`);
  const theirs = f.threadSummary?.waitingForOther ?? 0;
  if (theirs > 0) yellow.push(`${theirs} open thread${theirs === 1 ? '' : 's'} waiting on others`);
  if ((f.openThreads ?? 0) > 0 && !f.threadSummary && !unknownThreads) yellow.push('open threads');

  if (red.length) return { tone: 'red', reasons: red };
  if (orange.length) return { tone: 'orange', reasons: orange };
  if (yellow.length) return { tone: 'yellow', reasons: yellow };
  if (f.draft) return { tone: 'gray', reasons: ['draft'] };
  return { tone: 'green', reasons: ['nothing to do'] };
}

/** The shared header chip for a session's MRs/PRs: first ref (+N), worst tone, reasons per item. */
export function SessionMrChip({
  forge,
  icon,
  items,
  label,
}: {
  forge: 'GitLab' | 'GitHub';
  icon: ReactNode;
  items: Array<MrStatusFacts & { reference: string; title: string; url: string }>;
  /** A related folder's name: the tooltip says whose MR it is. */
  label?: string;
}) {
  const verdicts = items.map((m) => ({ m, v: mrStatusTone(m) }));
  const tone = worstTone(verdicts.map((x) => x.v.tone));
  const tip = [
    label ? `${forge} · related folder ${label}` : forge,
    ...verdicts.map(({ m, v }) => `${m.reference} ${m.title}\n  ${v.reasons.join(' · ')}`),
  ].join('\n');
  const first = items[0];
  return (
    <MrStatusChip tone={tone} href={first.url} tip={tip} icon={icon}>
      {first.reference}
      {items.length > 1 ? `+${items.length - 1}` : ''}
    </MrStatusChip>
  );
}

/**
 * "Waiting for me" as a reviewer: I have not approved yet and either I have
 * left no open thread (fresh review), or a thread I posted has been answered.
 * When all my open threads end with my own note the ball is with the author.
 */
export function mrWaitingForMe(
  mr: Pick<GlabMrItem, 'approvedBy' | 'discussions'>,
  me: string,
): boolean {
  if (mr.approvedBy.includes(me)) return false;
  return myOpenThreads(mr, me).length === 0 || myThreadsAnswered(mr, me);
}

// ---------------------------------------------------------------------------
// Session MRs — see "Sessions' MRs" below: one batched lookup by branch
// ---------------------------------------------------------------------------

const MR_STALE_MS = 300_000;
const hostArg = (host: string) => `--hostname ${shellQuote(host)}`;

interface RawMrDetail {
  head_pipeline?: { status?: string } | null;
  web_url?: string;
  author?: { username?: string } | null;
  assignees?: { username?: string }[] | null;
  reviewers?: { username?: string }[] | null;
}

/** People on an MR from the REST resource (`projects/:id/merge_requests/:iid`). */
export function restMrPeople(raw: RawMrDetail): MrPeople {
  const names = (list?: { username?: string }[] | null) =>
    (list ?? []).map((u) => u.username ?? '').filter(Boolean);
  return {
    author: raw.author?.username ?? '',
    assignees: names(raw.assignees),
    reviewers: names(raw.reviewers),
  };
}

interface RawMrDiscussion {
  notes?: {
    resolvable?: boolean;
    resolved?: boolean | null;
    /** GitLab's own bookkeeping ("changed the description", …) — never a reply. */
    system?: boolean;
    created_at?: string;
    author?: { username?: string };
  }[];
}

/**
 * Open threads in the REST `…/discussions` shape: a discussion counts as
 * open while it holds an unresolved resolvable note (GitLab has no
 * unresolved-thread counter on the MR resource itself).
 */
export function countOpenThreads(discussions: RawMrDiscussion[]): number {
  return discussions.filter((d) =>
    (d.notes ?? []).some((n) => n.resolvable === true && n.resolved !== true),
  ).length;
}

/**
 * REST discussions → the shared thread shape. A thread is resolved when none
 * of its resolvable notes is open — a system note inside it (`resolved: null`)
 * must neither keep it open nor count as the last word, or a finished thread
 * reads as "waiting on you" (same rule as `countOpenThreads`).
 */
export function normalizeRestDiscussions(discussions: RawMrDiscussion[]): MrDiscussion[] {
  return discussions.map((discussion) => {
    const notes = discussion.notes ?? [];
    const replies = notes.filter((note) => note.system !== true);
    return {
      resolvable: notes.some((note) => note.resolvable === true),
      resolved: !notes.some((note) => note.resolvable === true && note.resolved !== true),
      notes: replies.map((note) => note.author?.username ?? '').filter(Boolean),
      lastAt: replies[replies.length - 1]?.created_at,
    };
  });
}

// ---------------------------------------------------------------------------
// Sessions' MRs — one batched lookup by branch, for every session at once
// ---------------------------------------------------------------------------
//
// The sessions do not fetch for themselves. The rail (the one place that
// polls) reads the core's `branch` identifiers of all sessions, asks GitLab
// for the open and merged MRs of those branches in one query per project
// batch, and writes each session's result into its plugin state — only when
// it changed. Related folders are branches like any other.

/** glab-mr's state for one related folder: its open MRs, else the merged one. */
type RelatedMrState = { mrs?: SessionMr[]; merged?: SessionMerged | null };
type SessionMrState = RelatedMrState & { related?: Record<string, RelatedMrState> };

/** One checkout whose branch an MR is looked up for. */
export interface BranchTarget {
  sessionId: string;
  /** '' = the session's own branch, else the related folder's path. */
  folder: string;
  root: string;
  branch: string;
  /** The `--hostname` the query goes to. */
  host: string | undefined;
  /** Full project path, e.g. `ps/extensions/ai/ai-accelerator`. */
  project: string;
  repo: RepoInfo | undefined;
}

/** The GitLab checkouts of `sessions`, from the core's `branch` identifiers. */
export function branchTargets(sessions: readonly ShellSession[], hostname: unknown): BranchTarget[] {
  const out: BranchTarget[] = [];
  for (const session of sessions) {
    for (const id of branchIdentifiers(session)) {
      const remote = id.data?.remote;
      // A repo on GitHub is gh-pr's; an unknown host might be a self-hosted GitLab.
      if (!remote || forgeOfRemote(remote, { gitlab: hostname }) === 'github') continue;
      const where = parseRemote(remote);
      if (!where) continue;
      const folder = id.data?.folder ?? '';
      out.push({
        sessionId: session.id,
        folder,
        root: id.data?.root ?? '',
        branch: id.value,
        host: forgeHost(hostname) ?? where.host,
        project: where.path,
        repo: folder ? session.relatedFolderInfo?.[folder]?.repo : session.repo,
      });
    }
  }
  return out;
}

const MERGED_FIELDS = 'iid reference title webUrl sourceBranch mergedAt diffRefs { headSha }';

/**
 * Open and merged MRs of each project's branches: one alias per project,
 * the branches inlined as JSON string literals (JSON escaping is GraphQL
 * string escaping), the whole query single-quoted by `graphqlCommand`.
 */
export function branchMrsCommand(host: string | undefined, projects: { project: string; branches: string[] }[]): string {
  const list = (branches: string[]) => `[${branches.map((b) => JSON.stringify(b)).join(', ')}]`;
  const body = projects
    .map(
      ({ project, branches }, i) =>
        `p${i}: project(fullPath: ${JSON.stringify(project)}) { ` +
        `open: mergeRequests(sourceBranches: ${list(branches)}, state: opened, first: 100) { nodes { ${MR_OVERVIEW_FIELDS} } } ` +
        `merged: mergeRequests(sourceBranches: ${list(branches)}, state: merged, first: 100, sort: UPDATED_DESC) { nodes { ${MERGED_FIELDS} } } }`,
    )
    .join(' ');
  return graphqlCommand(host, `query { ${body} }`);
}

interface RawMergedMr {
  iid?: string;
  reference?: string;
  title?: string;
  webUrl?: string;
  sourceBranch?: string;
  mergedAt?: string;
  diffRefs?: { headSha?: string } | null;
}

const lookupKey = (host: string | undefined, project: string, branch: string) => `${host ?? ''}|${project}@${branch}`;
const targetKey = (t: BranchTarget) => lookupKey(t.host, t.project, t.branch);

/**
 * Projects per query. GitLab refuses a query over a complexity of 250 and each
 * project here costs ~117 (measured on gitlab.com-style instances: 2 pass at
 * 234, 3 fail at 351) — 8 made every query fail, so no session ever got its MRs.
 * A chunk that is still refused is split (see `runBranchChunk`).
 */
const BRANCH_QUERY_PROJECTS = 2;

interface BranchMrData {
  open: Map<string, RawGqlMr[]>;
  merged: Map<string, MergedCandidate[]>;
  /** Lookups whose query failed: their sessions keep what they had. */
  failed: Set<string>;
}

async function fetchBranchMrData(exec: (command: string) => Promise<string>, targets: BranchTarget[]): Promise<BranchMrData> {
  const data: BranchMrData = { open: new Map(), merged: new Map(), failed: new Set() };
  const byHost = new Map<string | undefined, Map<string, Set<string>>>();
  for (const t of targets) {
    const projects = byHost.get(t.host) ?? new Map<string, Set<string>>();
    byHost.set(t.host, projects);
    const branches = projects.get(t.project) ?? new Set<string>();
    projects.set(t.project, branches);
    branches.add(t.branch);
  }
  const jobs: { host: string | undefined; chunk: { project: string; branches: string[] }[] }[] = [];
  for (const [host, projects] of byHost) {
    const entries = [...projects].map(([project, branches]) => ({ project, branches: [...branches] }));
    for (let i = 0; i < entries.length; i += BRANCH_QUERY_PROJECTS) {
      jobs.push({ host, chunk: entries.slice(i, i + BRANCH_QUERY_PROJECTS) });
    }
  }
  const runBranchChunk = async (host: string | undefined, chunk: { project: string; branches: string[] }[]): Promise<void> => {
    try {
      type Gql = { open?: { nodes?: RawGqlMr[] }; merged?: { nodes?: RawMergedMr[] } } | null;
      const out = parseGraphql<Record<string, Gql>>(await exec(branchMrsCommand(host, chunk)));
      chunk.forEach(({ project, branches }, i) => {
        const p = out?.[`p${i}`];
        for (const branch of branches) {
          const key = lookupKey(host, project, branch);
          data.open.set(key, (p?.open?.nodes ?? []).filter((n) => n.sourceBranch === branch));
          data.merged.set(
            key,
            (p?.merged?.nodes ?? []).flatMap((n) =>
              n.sourceBranch === branch && n.diffRefs?.headSha
                ? [
                    {
                      reference: n.reference ?? `!${n.iid}`,
                      title: n.title ?? '',
                      url: n.webUrl ?? '',
                      sha: n.diffRefs.headSha,
                      mergedAt: n.mergedAt,
                    },
                  ]
                : [],
            ),
          );
        }
      });
    } catch (e) {
      // A query over GitLab's complexity limit is refused whole: ask for each half instead.
      if (chunk.length > 1 && /complexity/i.test(String(e))) {
        const half = Math.ceil(chunk.length / 2);
        await runBranchChunk(host, chunk.slice(0, half));
        await runBranchChunk(host, chunk.slice(half));
        return;
      }
      // glab missing, signed out, network — leave the previous state untouched, but say so.
      axnLog('warn', 'glab-mr', `branch MR lookup failed for ${chunk.map((c) => c.project).join(', ')}: ${String(e).slice(0, 200)}`);
      for (const { project, branches } of chunk) for (const branch of branches) data.failed.add(lookupKey(host, project, branch));
    }
  };
  await mapLimit(jobs, 2, ({ host, chunk }) => runBranchChunk(host, chunk));
  return data;
}

const toSessionMr = (mr: GlabMrItem): SessionMr => {
  const open = openThreads(mr);
  return {
    iid: mr.iid,
    reference: mr.reference,
    title: mr.title,
    url: mr.url,
    draft: mr.draft,
    conflicts: mr.conflicts,
    discussionsResolved: open === 0,
    openThreads: open,
    threadSummary: mr.threadSummary,
    mergeStatus: mr.mergeStatus,
    pipeline: mr.pipeline,
  };
};

/** The merged MR a checkout continues, probed locally; cached while the repo and candidates stand. */
const mergedProbeCache = new Map<string, { sig: string; ids: string; at: number; value: SessionMerged | null }>();

async function mergedFor(
  api: SessionViewContext & PluginApi,
  t: BranchTarget,
  candidates: MergedCandidate[],
): Promise<SessionMerged | null> {
  if (candidates.length === 0) return null;
  const sig = repoSig(t.repo);
  const ids = candidates.map((c) => c.url).join('|');
  const cacheKey = `${t.sessionId}|${t.folder}`;
  const hit = mergedProbeCache.get(cacheKey);
  if (hit && hit.sig === sig && hit.ids === ids && Date.now() - hit.at < MR_STALE_MS) return hit.value;
  const value = (await findMerged(candidates, (script) => api.exec(script, t.root), sig)) ?? null;
  mergedProbeCache.set(cacheKey, { sig, ids, at: Date.now(), value });
  return value;
}

export interface SessionMrSyncInput {
  sessions: readonly ShellSession[];
  sessionApi: (sessionId: string) => (SessionViewContext & PluginApi) | undefined;
  hostname?: unknown;
}

async function syncOnce({ sessions, sessionApi, hostname }: SessionMrSyncInput): Promise<void> {
  const rt = appRuntime();
  if (!rt) return;
  const targets = branchTargets(sessions, hostname);
  const data: BranchMrData =
    targets.length > 0
      ? await fetchBranchMrData((c) => rt.exec(c), targets)
      : { open: new Map(), merged: new Map(), failed: new Set<string>() };

  // Items for the open MRs, with discussions — the same cache the overview fills.
  const raws = new Map<string, RawGqlMr>();
  for (const list of data.open.values()) for (const raw of list.slice(0, 5)) raws.set(rawKey(raw), raw);
  branchMrKeys = new Set(raws.keys());
  const overviewKeys = new Set([...overview.mine, ...overview.review].map((m) => m.key));
  try {
    await loadDiscussions((c) => rt.exec(c), hostname, [...raws.values()], overviewKeys);
  } catch {
    // counts only — the next sync retries
  }
  const me = overview.username ?? '';
  const items = new Map<string, GlabMrItem>();
  for (const [key, raw] of raws) {
    const cached = discussionCache.get(key);
    items.set(key, {
      ...normalizeMr(raw),
      discussions: cached?.discussions ?? [],
      threadSummary: cached && me ? summarizeOpenThreads({ discussions: cached.discussions }, me) : undefined,
    });
  }

  const bySession = new Map<string, BranchTarget[]>();
  for (const t of targets) bySession.set(t.sessionId, [...(bySession.get(t.sessionId) ?? []), t]);

  for (const session of sessions) {
    const api = sessionApi(session.id);
    if (!api) continue;
    const mine = bySession.get(session.id) ?? [];
    const state = api.getSession().pluginState?.[glabMrPlugin.id] as SessionMrState | undefined;
    const resolve = async (t: BranchTarget): Promise<RelatedMrState | null> => {
      const key = targetKey(t);
      if (data.failed.has(key)) return null;
      const open = (data.open.get(key) ?? []).slice(0, 5).map((raw) => items.get(rawKey(raw))).filter((m): m is GlabMrItem => !!m);
      if (open.length > 0) return { mrs: open.map(toSessionMr), merged: null };
      return { mrs: [], merged: await mergedFor(api, t, data.merged.get(key) ?? []) };
    };

    const patch: Record<string, unknown> = {};
    const own = mine.find((t) => t.folder === '');
    if (own) {
      const r = await resolve(own);
      if (r) Object.assign(patch, { mrs: r.mrs, merged: r.merged });
    } else if ((state?.mrs?.length ?? 0) > 0 || state?.merged) {
      Object.assign(patch, { mrs: [], merged: null });
    }
    const related: Record<string, RelatedMrState> = {};
    for (const t of mine.filter((x) => x.folder !== '')) {
      const r = await resolve(t);
      if (r) related[t.folder] = r;
      else if (state?.related?.[t.folder]) related[t.folder] = state.related[t.folder];
    }
    if (Object.keys(related).length > 0 || Object.keys(state?.related ?? {}).length > 0) patch.related = related;
    if (patchChangesState(patch, state as Record<string, unknown> | undefined)) api.updatePluginState(patch);
  }
}

let syncInFlight: Promise<void> | null = null;
let syncAgain: SessionMrSyncInput | null = null;

/**
 * Sync every session's MRs now. One at a time: a call during a sync queues a
 * single follow-up with the latest input.
 */
export function syncSessionMrs(input: SessionMrSyncInput): Promise<void> {
  if (syncInFlight) {
    syncAgain = input;
    return syncInFlight;
  }
  syncInFlight = (async () => {
    let next: SessionMrSyncInput | null = input;
    while (next) {
      syncAgain = null;
      try {
        await syncOnce(next);
      } catch {
        // keep every session's previous state
      }
      next = syncAgain;
    }
  })().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

// A terminal printing may mean `glab mr create` ran: ask the rail for a sync,
// at most once per window (a trailing request is kept).
const SYNC_REQUEST_WINDOW_MS = 30_000;
const syncRequestListeners = new Set<() => void>();
let lastSyncRequest = 0;
let pendingSyncRequest: number | undefined;

export function requestSessionMrSync(): void {
  const wait = lastSyncRequest + SYNC_REQUEST_WINDOW_MS - Date.now();
  if (wait <= 0) {
    lastSyncRequest = Date.now();
    for (const listener of syncRequestListeners) listener();
  } else if (pendingSyncRequest === undefined) {
    pendingSyncRequest = window.setTimeout(() => {
      pendingSyncRequest = undefined;
      requestSessionMrSync();
    }, wait);
  }
}

// ---------------------------------------------------------------------------
// MR watch (opt-in) — attention on sessions whose tracked MR changed
// ---------------------------------------------------------------------------

/** Per session-MR snapshot, persisted in appState.mrWatch. */
interface MrWatchEntry {
  pipeline: string | null;
  unresolved: number;
  notes: number;
  /** Why attention was raised — cleared once the session is viewed. */
  flag?: string;
  flagAt?: number;
}

function overviewWatchEntry(mr: GlabMrItem): MrWatchEntry {
  return {
    pipeline: mr.pipeline,
    unresolved: openThreads(mr),
    notes: mr.noteCount ?? mr.discussions.reduce((n, d) => n + d.notes.length, 0),
  };
}

function raiseMrWatch(
  api: SessionViewContext & PluginApi,
  entry: MrWatchEntry,
  message: string,
  critical = false,
  actions?: SessionAttention['actions'],
  data?: unknown,
) {
  api.setAttention({
    level: critical ? 'critical' : 'warning',
    message,
    actions,
    data,
  });
  entry.flag = message;
  entry.flagAt = Date.now();
}

/** "Go to session" buttons for every session with this MR checked out,
 * else a "create worktree" action when the worktrees plugin is enabled. */
function mrWatchActions(
  mr: SessionMr,
  sessions: ShellSession[],
  api: SessionViewContext & PluginApi,
): SessionAttention['actions'] {
  const holders = sessions.filter((s) =>
    ((s.pluginState?.['glab-mr'] as { mrs?: SessionMr[] } | undefined)?.mrs ?? []).some(
      (m) => m.url === mr.url,
    ),
  );
  const actions: SessionAttention['actions'] = holders.map((s) => ({
    id: `goto-session:${s.id}`,
    label: `Go to ${s.name}`,
  }));
  const all = getSessionViewPlugins();
  const wt = all.find((p) => p.id === 'worktrees');
  if (
    holders.length === 0 &&
    wt &&
    isPluginEnabled(
      wt,
      (api.pluginSettings ?? {}) as PluginSettings,
      all,
    )
  ) {
    actions.push({
      id: 'worktrees:mr-worktree',
      label: `Create worktree for ${mr.reference}`,
    });
  }
  return actions.length ? actions : undefined;
}

/**
 * Diff every session's tracked MRs (`pluginState glab-mr.mrs`) against the
 * freshest data and flag the owning session when its MR regressed or gained
 * activity: pipeline -> failed, a new unresolved thread, or a new note.
 * MRs covered by the overview poll cost nothing extra; the rest get one
 * light `glab api` detail call each — the same request refreshSessionMrs
 * already makes. Runs from the rail component after each overview refresh.
 */
async function mrWatchTick(args: {
  sessions: ShellSession[];
  data: MrOverview;
  appState: unknown;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessionApi: (id: string) => (SessionViewContext & PluginApi) | undefined;
}) {
  const watch = {
    ...((args.appState as { mrWatch?: Record<string, MrWatchEntry> } | undefined)
      ?.mrWatch ?? {}),
  };
  const overviewByUrl = new Map<string, GlabMrItem>(
    [...args.data.mine, ...args.data.review].map((m) => [m.url, m]),
  );
  const seen = new Set<string>();
  for (const session of args.sessions) {
    const mrs =
      (session.pluginState?.['glab-mr'] as { mrs?: SessionMr[] } | undefined)
        ?.mrs ?? [];
    const api = args.sessionApi(session.id);
    for (const mr of mrs) {
      const key = `${session.id}|${mr.url}`;
      seen.add(key);
      const prev = watch[key];
      let entry: MrWatchEntry | undefined;
      const overview = overviewByUrl.get(mr.url);
      if (overview) {
        entry = overviewWatchEntry(overview);
      } else if (api && session.repo?.root) {
        // Not one of my overview MRs — one detail call per watched session MR.
        try {
          const d = JSON.parse(
            await api.exec(
              `glab api "projects/:fullpath/merge_requests/${mr.iid}"`,
              session.repo.root,
            ),
          ) as {
            head_pipeline?: { status?: string } | null;
            user_notes_count?: number;
            blocking_discussions_resolved?: boolean;
          };
          entry = {
            pipeline: d.head_pipeline?.status?.toLowerCase() ?? null,
            unresolved: d.blocking_discussions_resolved === false ? 1 : 0,
            notes: d.user_notes_count ?? 0,
          };
        } catch {
          continue;
        }
      } else {
        continue;
      }
      watch[key] = { ...entry, flag: prev?.flag, flagAt: prev?.flagAt };
      if (!api) continue;
      const e = watch[key];
      // Clear a raised flag once the session was viewed since.
      if (e.flag && sessionLastSelectedAt(session.id) > (e.flagAt ?? 0)) {
        api.setAttention(null);
        delete e.flag;
        delete e.flagAt;
      } else if (prev && !e.flag) {
        const actions = mrWatchActions(mr, args.sessions, api);
        const data = { mr: { url: mr.url, iid: mr.iid, title: mr.title, reference: mr.reference } };
        if (prev.pipeline !== 'failed' && entry.pipeline === 'failed')
          raiseMrWatch(api, e, `pipeline failed on ${mr.reference}`, true, actions, data);
        else if (entry.unresolved > prev.unresolved)
          raiseMrWatch(api, e, `new unresolved thread on ${mr.reference}`, false, actions, data);
        else if (entry.notes > prev.notes)
          raiseMrWatch(api, e, `new comment on ${mr.reference}`, false, actions, data);
      }
    }
  }
  for (const key of Object.keys(watch)) if (!seen.has(key)) delete watch[key];
  args.updateAppState({ mrWatch: watch });
}

// ---------------------------------------------------------------------------
// MR overview — `glab api graphql` for assigned/authored/review-requested MRs
// ---------------------------------------------------------------------------

/**
 * GitLab gives a GraphQL request ~30 s server-side; one query carrying every
 * list *with* its discussions took 16–28 s against gitlab.magnolia-platform.com
 * and timed out ("Timeout on BaseNoteInterface.author …") — resolving each
 * note's author is the expensive part. So:
 *
 * 1. One query for the three lists, with GitLab's own thread/note counters
 *    instead of discussions (2–6 s). That covers everything "mine" needs.
 * 2. Discussions (who wrote last in open threads) for every displayed MR
 *    with open threads — `DISCUSSION_BATCH` MRs per aliased query
 *    (8 took ~7 s), following each connection's cursor until complete, and
 *    only for MRs whose counters changed since the last refresh
 *    (`discussionCache`). A quiet poll is a single glab call.
 *
 * `updatedAt` is no change signal: a comment can land after it unchanged.
 */
const MR_OVERVIEW_FIELDS = `iid reference title description webUrl draft conflicts detailedMergeStatus sourceBranch targetBranch updatedAt approved userNotesCount resolvableDiscussionsCount resolvedDiscussionsCount approvedBy { nodes { username } } author { username } assignees { nodes { username } } reviewers { nodes { username } } project { fullPath } headPipeline { status }`;

const MR_OVERVIEW_QUERY = `query { currentUser { username
  assignedMergeRequests(state: opened, first: 40) { nodes { ${MR_OVERVIEW_FIELDS} } }
  authoredMergeRequests(state: opened, first: 40) { nodes { ${MR_OVERVIEW_FIELDS} } }
  reviewRequestedMergeRequests(state: opened, first: 40) { nodes { ${MR_OVERVIEW_FIELDS} } }
} }`;

// notes(last: 20): only a thread's newest notes matter — `mrWaitingForMe`
// reads who wrote last — the same window as gh-pr's `comments(last: 20)`.
const mrDiscussionsFields = (afterVar?: string) =>
  `discussions(first: 100${afterVar ? `, after: $${afterVar}` : ''}) { pageInfo { hasNextPage endCursor } nodes { resolvable resolved notes(last: 20) { nodes { createdAt system author { username } } } } }`;

/** MRs per discussions query, and how many such queries run at once. */
const DISCUSSION_BATCH = 8;
const DISCUSSION_BATCHES_AT_ONCE = 3;

/** Review MR key → its discussions and the counters they were fetched at. */
const discussionCache = new Map<string, { stamp: string; discussions: MrDiscussion[] }>();

export interface MrOverview {
  status: 'idle' | 'loading' | 'ready' | 'error';
  /** Host the last refresh queried (`hostname` setting); `undefined` = the CLI's default host. */
  host?: string;
  error?: string;
  /** Why the last refresh failed; kept through `loading` so the rail doesn't flicker. */
  failure?: CliFailure;
  username?: string;
  /** Assigned to me, or authored by me with no assignee yet. */
  mine: GlabMrItem[];
  /** MRs requesting my review. */
  review: GlabMrItem[];
  fetchedAt?: number;
}

let overview: MrOverview = { status: 'idle', mine: [], review: [] };
const overviewListeners = new Set<() => void>();

function setOverview(next: MrOverview) {
  overview = next;
  for (const listener of overviewListeners) listener();
}

/** The GitLab host a URL host stands for in the overview (`undefined` = gitlab.com). */
const overviewHost = () => (overview.host ?? 'gitlab.com').toLowerCase();

/**
 * Per-MR people cache behind dev-workflow's role lookup (`MrResolver`):
 * filled by the overview poll and the per-session detail fetch, one
 * `glab api` call on a miss.
 */
const mrPeople = createMrPeopleCache({
  forge: 'gitlab',
  knownMe: (host) => (host === overviewHost() ? overview.username || undefined : undefined),
  fetchOne: async ({ host, project, iid }) => {
    const rt = appRuntime();
    if (!rt) return undefined;
    const out = await rt.exec(
      forgeCliCommand(
        'glab',
        `api ${hostArg(host)} ${shellQuote(`projects/${encodeURIComponent(project)}/merge_requests/${iid}`)}`,
      ),
    );
    return restMrPeople(JSON.parse(out) as RawMrDetail);
  },
  fetchMe: async (host) => {
    const rt = appRuntime();
    if (!rt) return undefined;
    const out = await rt.exec(forgeCliCommand('glab', `api ${hostArg(host)} user`));
    return (JSON.parse(out) as { username?: string }).username || undefined;
  },
});
registerMrResolver('glab-mr', mrPeople);

/** Test seam: forget every cached MR's people. */
export function resetMrPeople(): void {
  mrPeople.clear();
}

export function useMrOverview(): MrOverview {
  return useSyncExternalStore(
    (listener) => {
      overviewListeners.add(listener);
      return () => overviewListeners.delete(listener);
    },
    () => overview,
  );
}

interface RawGqlMr {
  iid?: string;
  reference?: string;
  title?: string;
  description?: string;
  webUrl?: string;
  draft?: boolean;
  conflicts?: boolean;
  detailedMergeStatus?: string;
  sourceBranch?: string;
  targetBranch?: string;
  updatedAt?: string;
  approved?: boolean;
  userNotesCount?: number;
  resolvableDiscussionsCount?: number;
  resolvedDiscussionsCount?: number;
  approvedBy?: { nodes?: { username?: string }[] };
  author?: { username?: string };
  assignees?: { nodes?: { username?: string }[] };
  reviewers?: { nodes?: { username?: string }[] };
  project?: { fullPath?: string };
  headPipeline?: { status?: string } | null;
  discussions?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    nodes?: {
      resolvable?: boolean;
      resolved?: boolean;
      notes?: { nodes?: { createdAt?: string; system?: boolean; author?: { username?: string } }[] };
    }[];
  };
}

const usernames = (conn?: { nodes?: { username?: string }[] }) =>
  (conn?.nodes ?? []).map((n) => n.username ?? '').filter(Boolean);

function normalizeMr(raw: RawGqlMr): GlabMrItem {
  const project = raw.project?.fullPath ?? '';
  const iid = Number(raw.iid ?? 0);
  return {
    key: `${project}!${iid}`,
    iid,
    reference: raw.reference ?? `!${iid}`,
    title: raw.title ?? '',
    description: raw.description ?? '',
    url: raw.webUrl ?? '',
    project,
    sourceBranch: raw.sourceBranch ?? '',
    targetBranch: raw.targetBranch ?? '',
    draft: raw.draft ?? false,
    conflicts: raw.conflicts ?? false,
    mergeStatus: (raw.detailedMergeStatus ?? '').toLowerCase(),
    pipeline: raw.headPipeline?.status?.toLowerCase() ?? null,
    approved: raw.approved ?? false,
    approvedBy: usernames(raw.approvedBy),
    author: raw.author?.username ?? '',
    assignees: usernames(raw.assignees),
    reviewers: usernames(raw.reviewers),
    updatedAt: raw.updatedAt ?? '',
    discussions: normalizeDiscussions(raw.discussions),
    openThreadCount:
      raw.resolvableDiscussionsCount === undefined
        ? undefined
        : Math.max(0, raw.resolvableDiscussionsCount - (raw.resolvedDiscussionsCount ?? 0)),
    noteCount: raw.userNotesCount,
  };
}

function normalizeDiscussions(raw: RawGqlMr['discussions']): MrDiscussion[] {
  return (raw?.nodes ?? []).map((d) => {
    const replies = (d.notes?.nodes ?? []).filter((n) => n.system !== true);
    return {
      resolvable: d.resolvable ?? false,
      resolved: d.resolved ?? false,
      notes: replies.map((n) => n.author?.username ?? ''),
      lastAt: replies[replies.length - 1]?.createdAt,
    };
  });
}

/** The same key `normalizeMr` gives the item. */
const rawKey = (raw: RawGqlMr) => `${raw.project?.fullPath ?? ''}!${Number(raw.iid ?? 0)}`;

/** Changes whenever a note is added or a thread (un)resolved — the refetch trigger. */
const discussionStamp = (raw: RawGqlMr) =>
  `${raw.userNotesCount ?? '?'}|${raw.resolvableDiscussionsCount ?? '?'}|${raw.resolvedDiscussionsCount ?? '?'}`;

/** Mine = assigned to me ∪ authored by me with no assignee (deduped). */
export function mergeMine<T extends GlabMrItem>(
  assigned: T[],
  authored: T[],
): T[] {
  const byKey = new Map<string, T>();
  for (const mr of assigned) byKey.set(mr.key, mr);
  for (const mr of authored) {
    if (mr.assignees.length === 0) byKey.set(mr.key, mr);
  }
  return [...byKey.values()];
}

let refreshInFlight: Promise<void> | null = null;


/** `glab mr list` for the MRs whose source is `branch` (single-quoted: git allows `$(…)` in names). */
export function mrListCommand(branch: string): string {
  return forgeCliCommand('glab', `mr list -s ${shellQuote(branch)} -F json -P 10`);
}

/** `glab mr list --merged` for the branch: its merged MRs with the head they merged at. */
export function mergedMrListCommand(branch: string): string {
  return forgeCliCommand('glab', `mr list -s ${shellQuote(branch)} --merged -F json -P 5`);
}

/** The app-wide overview command (`--hostname` for self-hosted GitLab). */
function graphqlCommand(hostname: unknown, query: string, vars: Record<string, string> = {}): string {
  const name = forgeHost(hostname);
  const host = name ? ` --hostname ${shellQuote(name)}` : '';
  // glab passes every -f field other than `query` as a GraphQL variable.
  const args = Object.entries(vars)
    .map(([k, v]) => ` -f ${shellQuote(`${k}=${v}`)}`)
    .join('');
  // One line, single-quoted: no literal newlines or shell expansion inside.
  return forgeCliCommand('glab', `api graphql${host} -f query=${shellQuote(query.replace(/\s+/g, ' '))}${args}`);
}

/** The app-wide overview command: the three MR lists, without discussions. */
export function mrOverviewCommand(hostname?: unknown): string {
  return graphqlCommand(hostname, MR_OVERVIEW_QUERY);
}

/**
 * Several MRs' discussions in one query: one alias `m<i>` per MR, project
 * and iid passed as variables so nothing user-controlled is spliced into
 * the query text.
 */
export function mrDiscussionsCommand(
  hostname: unknown,
  mrs: { project: string; iid: number | string; after?: string }[],
): string {
  const decl = mrs
    .map((mr, i) => `$p${i}: ID!, $i${i}: String!${mr.after ? `, $a${i}: String!` : ''}`)
    .join(', ');
  const body = mrs
    .map((mr, i) => `m${i}: project(fullPath: $p${i}) { mergeRequest(iid: $i${i}) { ${mrDiscussionsFields(mr.after ? `a${i}` : undefined)} } }`)
    .join(' ');
  const vars: Record<string, string> = {};
  mrs.forEach((mr, i) => {
    vars[`p${i}`] = mr.project;
    vars[`i${i}`] = String(mr.iid);
    if (mr.after) vars[`a${i}`] = mr.after;
  });
  return graphqlCommand(hostname, `query(${decl}) { ${body} }`, vars);
}

/** Parse `glab api graphql` output into its `data`; throws on any failure. */
function parseGraphql<T>(out: string): T | undefined {
  assertNotTruncated('glab', out);
  const parsed = JSON.parse(out) as { data?: T; errors?: { message?: string }[] };
  if (parsed.errors?.length) {
    throw new Error(parsed.errors.map((e) => e.message ?? 'graphql error').join(' '));
  }
  return parsed.data;
}

async function fetchDiscussionBatch(
  exec: (command: string) => Promise<string>,
  hostname: unknown,
  batch: RawGqlMr[],
): Promise<Map<string, MrDiscussion[]>> {
  const discussions = new Map<string, MrDiscussion[]>();
  const cursors = new Map<string, string | undefined>();
  let pending = batch;
  while (pending.length > 0) {
    type Gql = { mergeRequest?: { discussions?: RawGqlMr['discussions'] } | null } | null;
    const data = parseGraphql<Record<string, Gql>>(
      await exec(
        mrDiscussionsCommand(
          hostname,
          pending.map((raw) => ({
            project: raw.project?.fullPath ?? '',
            iid: raw.iid ?? '',
            after: cursors.get(rawKey(raw)),
          })),
        ),
      ),
    );
    const next: RawGqlMr[] = [];
    pending.forEach((raw, i) => {
      const page = data?.[`m${i}`]?.mergeRequest?.discussions;
      const key = rawKey(raw);
      discussions.set(key, [
        ...(discussions.get(key) ?? []),
        ...normalizeDiscussions(page),
      ]);
      if (page?.pageInfo?.hasNextPage && page.pageInfo.endCursor) {
        cursors.set(key, page.pageInfo.endCursor);
        next.push(raw);
      }
    });
    pending = next;
  }
  return discussions;
}

/** Keys of the MRs the sessions' branch lookup last returned — their discussions stay cached. */
let branchMrKeys = new Set<string>();

/**
 * Paginate discussions for every MR in `raws` whose counters moved (the
 * overview counters are authoritative for the total; the discussions pages
 * provide the latest author needed for responsibility classification) into
 * `discussionCache`. Entries of MRs in neither `raws` nor `keep` are dropped.
 * Throws only when every batch failed.
 */
async function loadDiscussions(
  exec: (command: string) => Promise<string>,
  hostname: unknown,
  raws: RawGqlMr[],
  keep: ReadonlySet<string>,
): Promise<void> {
  const allKeys = new Set([...raws.map(rawKey), ...keep]);
  for (const key of discussionCache.keys()) if (!allKeys.has(key)) discussionCache.delete(key);
  const stale = new Map<string, RawGqlMr>();
  for (const raw of raws) {
    const hasOpen =
      raw.resolvableDiscussionsCount === undefined ||
      raw.resolvedDiscussionsCount === undefined ||
      raw.resolvableDiscussionsCount > raw.resolvedDiscussionsCount;
    if (hasOpen && discussionCache.get(rawKey(raw))?.stamp !== discussionStamp(raw)) {
      stale.set(rawKey(raw), raw);
    } else if (!hasOpen) {
      discussionCache.delete(rawKey(raw));
    }
  }
  const batches: RawGqlMr[][] = [];
  const pending = [...stale.values()];
  for (let i = 0; i < pending.length; i += DISCUSSION_BATCH) batches.push(pending.slice(i, i + DISCUSSION_BATCH));
  let failed = 0;
  let firstError: unknown;
  await mapLimit(batches, DISCUSSION_BATCHES_AT_ONCE, async (batch) => {
    try {
      const discussions = await fetchDiscussionBatch(exec, hostname, batch);
      batch.forEach((raw) => {
        discussionCache.set(rawKey(raw), {
          stamp: discussionStamp(raw),
          discussions: discussions.get(rawKey(raw)) ?? [],
        });
      });
    } catch (e) {
      // A slow batch must not blank the list: its MRs keep their cached
      // discussions and stay stale, so the next refresh retries them.
      failed += 1;
      firstError ??= e;
    }
  });
  if (batches.length > 0 && failed === batches.length) throw firstError;
}

/** `fn` over `items`, at most `limit` at a time; results keep the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The current overview snapshot (outside React). */
export function currentMrOverview(): MrOverview {
  return overview;
}

/** Test seam: drop the cached overview. */
export function resetMrOverview(): void {
  discussionCache.clear();
  setOverview({ status: 'idle', mine: [], review: [] });
}

export function refreshMrOverview(settings?: {
  hostname?: unknown;
}): Promise<void> {
  refreshInFlight ??= (async () => {
    const host = forgeHost(settings?.hostname);
    setOverview({ ...overview, host, status: 'loading' });
    try {
      const rt = appRuntime();
      if (!rt) throw new Error('no session available for glab');
      const data = parseGraphql<{
        currentUser?: {
          username?: string;
          assignedMergeRequests?: { nodes?: RawGqlMr[] };
          authoredMergeRequests?: { nodes?: RawGqlMr[] };
          reviewRequestedMergeRequests?: { nodes?: RawGqlMr[] };
        } | null;
      }>(await rt.exec(mrOverviewCommand(settings?.hostname)));
      const user = data?.currentUser;
      if (!user) throw new Error('no currentUser — run `glab auth login`');
      const assignedRaw = user.assignedMergeRequests?.nodes ?? [];
      const authoredRaw = user.authoredMergeRequests?.nodes ?? [];
      const reviewRaw = user.reviewRequestedMergeRequests?.nodes ?? [];

      const allRaw = [...assignedRaw, ...authoredRaw, ...reviewRaw];
      await loadDiscussions((command) => rt.exec(command), settings?.hostname, allRaw, branchMrKeys);
      const toItem = (raw: RawGqlMr): GlabMrItem => {
        const cached = discussionCache.get(rawKey(raw));
        return {
          ...normalizeMr(raw),
          discussions: cached?.discussions ?? [],
          threadSummary: cached
            ? summarizeOpenThreads({ discussions: cached.discussions }, user.username ?? '')
            : undefined,
        };
      };
      const assigned = assignedRaw.map(toItem);
      const authored = authoredRaw.map(toItem);
      const review = reviewRaw.map(toItem);
      for (const mr of [...assigned, ...authored, ...review]) {
        if (mr.url) mrPeople.fill(mr.url, mr);
      }
      setOverview({
        status: 'ready',
        host,
        username: user.username ?? '',
        ...splitByRole(mergeMine(assigned, authored), review, user.username ?? ''),
        fetchedAt: Date.now(),
      });
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      const error = compactCliError(raw);
      setOverview({
        ...overview,
        host,
        status: 'error',
        error,
        failure: classifyCliError('glab', raw),
      });
    }
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const pipelineColor: Record<string, string> = {
  success: 'text-[var(--green)]',
  failed: 'text-[var(--red)]',
  running: 'text-[var(--blue)]',
  pending: 'text-[var(--yellow)]',
  canceled: 'text-[var(--text-secondary)]',
};

function PipelineChip({ status }: { status: string }) {
  return (
    <span className={`flex items-center gap-0.5 ${pipelineColor[status] ?? 'text-[var(--text-secondary)]'}`}>
      <span className="text-[8px]">●</span>
      {status === 'success' ? 'passed' : status}
    </span>
  );
}

function projectShort(fullPath: string): string {
  const parts = fullPath.split('/');
  return parts.length > 1 ? parts.slice(1).join('/') : fullPath;
}

export { relativeAgo };

export function threadSummaryTip(open: number, summary?: MrThreadSummary, now = Date.now()): string {
  const plural = (n: number) => `${n} open thread${n === 1 ? '' : 's'}`;
  if (!summary) return `${plural(open)} · last commenter unavailable`;
  const lines = [plural(open)];
  if (summary.waitingForMe > 0) lines.push(`• ${summary.waitingForMe} last answered by someone else — your move`);
  if (summary.waitingForOther > 0) lines.push(`• ${summary.waitingForOther} last answered by you — waiting on others`);
  const unknown = open - summary.waitingForMe - summary.waitingForOther;
  if (unknown > 0) lines.push(`• ${unknown} without a loaded last comment`);
  if (summary.lastComment) {
    const ago = relativeAgo(summary.lastComment.at, now);
    lines.push(`Last comment by ${summary.lastComment.author}${ago ? ` · ${ago}` : ''}`);
  }
  return lines.join('\n');
}

function threadSummaryColor(summary?: MrThreadSummary): string {
  if (!summary) return 'var(--orange)';
  if (summary.waitingForMe > 0) return 'var(--red)';
  if (summary.waitingForOther > 0) return 'var(--yellow)';
  return 'var(--orange)';
}

export function ThreadIndicator({
  open,
  summary,
  children,
}: {
  open: number;
  summary?: MrThreadSummary;
  children: ReactNode;
}) {
  return (
    <span
      className="flex shrink-0 items-center gap-0.5"
      data-tip={threadSummaryTip(open, summary)}
      style={{ color: threadSummaryColor(summary) }}
    >
      <MessageSquare className="h-3 w-3" />
      {children}
    </span>
  );
}

function sessionThreadLabel(mr: SessionMr): string | null {
  if (mr.openThreads === undefined) return mr.discussionsResolved ? null : 'open threads';
  return mr.openThreads > 0
    ? `${mr.openThreads} open thread${mr.openThreads === 1 ? '' : 's'}`
    : null;
}

// ---------------------------------------------------------------------------
// Session view — MRs open on the session's current branch
// ---------------------------------------------------------------------------

function SessionMrs({ ctx }: { ctx: SessionViewContext & PluginApi }) {
  const state = ctx.pluginState as { mrs?: SessionMr[] } | undefined;
  const mrs = state?.mrs ?? [];
  if (!ctx.session.repo?.branch || mrs.length === 0) return null;
  // session-bound env: the session IS the MR's repo, its api drives the action
  const env: MrRowEnv = {
    sessions: [ctx.getSession()],
    workspaces: ctx.getWorkspaces?.() ?? [],
    selectedSessionId: ctx.session.id,
    apiFor: (id) => (id === ctx.session.id ? ctx : undefined),
    selectSession: () => {},
  };
  return <SessionMrList mrs={mrs} env={env} />;
}

/**
 * The MR rows of the session card — the session's own (`env` drives the row
 * actions) or a related folder's (no `env`: the actions act on the session's
 * own checkout, so they stay off).
 */
export function SessionMrList({ mrs, env }: { mrs: SessionMr[]; env?: MrRowEnv }) {
  return (
    <div className="mb-2">
      <div className="flex flex-col gap-1 text-[11px]">
        {mrs.map((mr) => {
          const threadLabel = sessionThreadLabel(mr);
          return (
            <div key={mr.iid} className="flex flex-col gap-0.5">
              <div className="flex items-center gap-1">
                <a
                  href={mr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 truncate font-semibold text-[var(--accent)] hover:underline"
                  data-tip={`GitLab · ${mr.title}`}
                >
                  {mr.reference} {mr.title}
                </a>
                {env && <MrActions mr={mr} env={env} />}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {mr.draft && (
                  <span className="rounded bg-slate-500/20 px-1 text-slate-600">draft</span>
                )}
                {mr.conflicts && (
                  <span className="rounded bg-[color-mix(in_srgb,var(--red)_20%,transparent)] px-1 text-[var(--red)]">conflicts</span>
                )}
                {threadLabel && (
                  <ThreadIndicator open={mr.openThreads ?? 0} summary={mr.threadSummary}>
                    {threadLabel}
                  </ThreadIndicator>
                )}
                {mr.pipeline && <PipelineChip status={mr.pipeline} />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rail teaser — "mine x/y" + "review x/y"
// ---------------------------------------------------------------------------

function GlabMrRail({
  pluginSettings,
  viewActive,
  toggleView,
  sessions,
  appState,
  updateAppState,
  sessionApi,
}: {
  pluginSettings: unknown;
  viewActive: boolean;
  toggleView: () => void;
  sessions: ShellSession[];
  appState: unknown;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessionApi: (id: string) => (SessionViewContext & PluginApi) | undefined;
}) {
  const data = useMrOverview();
  const settings = pluginSettings as
    | { hostname?: string; refreshIntervalSeconds?: number; watchMrChanges?: boolean }
    | undefined;
  const intervalSec = settings?.refreshIntervalSeconds ?? 120;
  const watchEnabled = settings?.watchMrChanges === true;

  // Latest ctx for the ticks — the effects would otherwise close over a
  // stale sessions/appState snapshot from their mount render.
  const watchRef = useRef({ sessions, appState, sessionApi });
  watchRef.current = { sessions, appState, sessionApi };

  // The one place that fetches: the overview, then every session's branches.
  const syncSessions = () =>
    void syncSessionMrs({
      sessions: watchRef.current.sessions,
      sessionApi: watchRef.current.sessionApi,
      hostname: settings?.hostname,
    });
  const poll = () => void refreshMrOverview(settings).then(syncSessions);
  useEffect(() => {
    poll();
    const timer = window.setInterval(poll, Math.max(15, intervalSec) * 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalSec, settings?.hostname]);

  // A session switched branch, a session or related folder came or went.
  const branchKey = useMemo(
    () =>
      sessions
        .flatMap((s) => branchIdentifiers(s).map((i) => `${s.id}|${i.data?.folder}|${i.data?.remote}|${i.value}`))
        .join('\n'),
    [sessions],
  );
  useEffect(() => {
    if (data.failure === 'missing') return;
    const timer = window.setTimeout(syncSessions, 800);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchKey, settings?.hostname]);

  // A terminal printed (maybe `glab mr create`): sync soon, throttled.
  useEffect(() => {
    syncRequestListeners.add(syncSessions);
    return () => void syncRequestListeners.delete(syncSessions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.hostname]);
  useEffect(() => {
    if (!watchEnabled || data.status !== 'ready') return;
    void mrWatchTick({ ...watchRef.current, updateAppState, data });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, watchEnabled]);

  const me = data.username ?? '';
  const mineAction = data.mine.filter((m) => mrNeedsAction(m)).length;
  const reviewWaiting = data.review.filter((m) => mrWaitingForMe(m, me)).length;
  const mode = forgeRailMode(data);
  // No glab: a GitHub-only user sees no GitLab icon. While the first
  // fetch runs the icon is already there (muted) — it opens the view at once.
  if (mode === 'hidden') return null;

  const waiting = mineAction + reviewWaiting;
  return (
    <>
      <RailItem
        title={t`Merge requests`}
        // One short line only where it matters; the numbers are in the
        // tool's accordion in the session panel.
        status={
          mode === 'loading'
            ? 'loading…'
            : mode === 'signed-out'
            ? 'not signed in'
            : mode === 'error'
              ? 'unavailable'
              : waiting > 0
                ? `${waiting} waiting for you`
                : undefined
        }
        onClick={toggleView}
        active={viewActive}
        muted={mode === 'signed-out' || mode === 'loading'}
        // One number: what waits for the user. Orange when own work needs
        // action, accent when only reviews are waiting.
        badge={mode === 'counts' && waiting > 0 ? waiting : undefined}
        badgeTone={mineAction > 0 ? 'warning' : 'accent'}
        pip={mode === 'signed-out' ? 'setup' : mode === 'error' ? 'attention' : undefined}
      >
        <PluginIcon plugin={glabMrPlugin} />
      </RailItem>
      <PublishPanelStatus
        source={glabMrPlugin.id}
        group={
          mode === 'counts' && data.mine.length + data.review.length > 0
            ? {
                title: 'Merge requests',
                meters: [
                  {
                    label: 'Mine',
                    value: `${mineAction}/${data.mine.length}`,
                    detail: 'assigned or authored, need action',
                    level: mineAction > 0 ? 2 : 0,
                    color: 'var(--orange)',
                    tip: `${mineAction} of ${data.mine.length} assigned/authored MRs need action (open threads, conflicts, failing pipeline or approved)`,
                  },
                  {
                    label: 'Reviews',
                    value: `${reviewWaiting}/${data.review.length}`,
                    detail: 'review requests waiting for you',
                    tip: `${reviewWaiting} of ${data.review.length} review requests waiting for you`,
                  },
                ],
              }
            : null
        }
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Full plugin view — lists of my MRs and review requests
// ---------------------------------------------------------------------------

/**
 * Cross-plugin MR row actions (`mrActions.ts`) — e.g. dev-workflow's
 * 'review' button that opens a worktree session bound to a review workflow.
 */
function MrActions({ mr, env }: { mr: MrRef; env: MrRowEnv }) {
  const providers = mrActionProviders();
  if (providers.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-0.5 pt-0.5">
      {providers.map((Provider, i) => (
        <Provider key={i} mr={mr} env={env} />
      ))}
    </span>
  );
}

/**
 * The docker-style status dot in front of an MR/PR row — `mrStatusTone`
 * coloured, the same size on every row so the column lines up. Like the
 * map's dot it carries the `todo` count (threads, pipeline, conflicts) when
 * there is something to do, and stays empty otherwise.
 */
export function MrStatusDot({ facts, todo = 0 }: { facts: MrStatusFacts; todo?: number }) {
  const { tone, reasons } = mrStatusTone(facts);
  return (
    <span
      className="mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold leading-none text-white"
      style={{ background: NAMED_CHIP_COLORS[tone], textShadow: '0 0 2px rgb(0 0 0 / 0.7), 0 0 1px rgb(0 0 0 / 0.7)' }}
      data-tip={reasons.join(' · ')}
    >
      {todo > 0 ? (todo > 9 ? '9+' : todo) : null}
    </span>
  );
}

function MrRow({ mr, badge, reviewer, env, showDescription = true }: { showDescription?: boolean; mr: GlabMrItem; badge?: string; reviewer?: ReviewerFacts; env: MrRowEnv }) {
  const threads = openThreads(mr);
  return (
    <div data-motion-key={mr.key} className="flex items-start gap-2 rounded px-3 py-1 transition hover:bg-[var(--surface)]">
      <MrStatusDot
        todo={mrTodoCount(mr)}
        facts={{
          draft: mr.draft,
          conflicts: mr.conflicts,
          pipeline: mr.pipeline,
          mergeStatus: mr.mergeStatus,
          openThreads: threads,
          threadSummary: mr.threadSummary,
          reviewer,
        }}
      />
      <div className="min-w-0 flex-1 text-xs text-[var(--text-primary)]">
        <a
          href={mr.url}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-2"
          data-tip={`${mr.project}\n${mr.sourceBranch} → ${mr.targetBranch}`}
        >
          <span className="shrink-0 font-semibold text-[var(--accent)]">{mr.reference}</span>
          <span className="max-w-44 shrink-0 truncate text-[var(--text-secondary)]">
            {projectShort(mr.project)}
          </span>
          <span className="min-w-0 flex-1 truncate">{mr.title}</span>
          {badge && (
            <span className="shrink-0 rounded bg-[var(--accent)]/15 px-1 text-[11px] font-semibold text-[var(--accent)]">
              {badge}
            </span>
          )}
          {mr.draft && (
            <span className="shrink-0 rounded bg-slate-500/20 px-1 text-[11px] text-slate-500">
              draft
            </span>
          )}
          {mr.conflicts && (
            <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--red)]">
              <AlertTriangle className="h-3 w-3" />
              conflicts
            </span>
          )}
          {threads > 0 && (
            <ThreadIndicator open={threads} summary={mr.threadSummary}>
              {threads}
            </ThreadIndicator>
          )}
          {mr.pipeline && (
            <span className="shrink-0 text-[11px]">
              <PipelineChip status={mr.pipeline} />
            </span>
          )}
          {mr.approved && (
            <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--green)]">
              <Check className="h-3 w-3" />
              approved
            </span>
          )}
        </a>
        <CardChips subject={{ mr }} className="mt-0.5" />
        {showDescription && mr.description && <MrDescription markdown={mr.description} />}
      </div>
      <MrActionColumn mr={mr} env={env} />
    </div>
  );
}

function MrSection({
  title,
  collapseKey,
  mrs,
  count,
  total,
  marker,
  reviewer,
  env,
  showDescriptions,
  query,
}: {
  showDescriptions: boolean;
  /** The filter text: rows it hides or shows change at once. */
  query: string;
  title: string;
  /** Set for the "review requested" section: rows are coloured from the reviewer's seat. */
  reviewer?: (mr: GlabMrItem) => ReviewerFacts;
  /** `useCollapsedGroup` key — namespaced per plugin (`glab-mr:mine`, …). */
  collapseKey: string;
  mrs: GlabMrItem[];
  count: number;
  total: number;
  /** Badge text for rows that need attention (e.g. `action`, `waiting`). */
  marker?: (mr: GlabMrItem) => string | null;
  env: MrRowEnv;
}) {
  const isCollapsed = useCollapsedGroup(collapseKey);
  return (
    <div>
      <button
        type="button"
        onClick={() => toggleCollapsedGroup(collapseKey)}
        className="flex w-full items-center gap-1 px-2 pb-0.5 pt-1 text-[11px] font-semibold text-[var(--text-secondary)]"
      >
        <FoldChevron open={!isCollapsed} />
        {title}
        <span className={`font-normal ${count > 0 ? 'font-semibold text-[var(--orange)]' : ''}`}>
          {count}/{total}
        </span>
      </button>
      <Fold open={!isCollapsed}>
        {mrs.length === 0 ? (
          <div className="px-3 py-1 text-xs italic text-[var(--text-secondary)]">none</div>
        ) : (
          <MotionList arrangement={mrs.map((mr) => mr.key).join(' ')} instantKey={query} className="border-l border-[var(--border)]" style={{ marginLeft: '14px' }}>
            {mrs.map((mr) => (
              <MrRow key={mr.key} mr={mr} badge={marker?.(mr) ?? undefined} reviewer={reviewer?.(mr)} env={env} showDescription={showDescriptions} />
            ))}
          </MotionList>
        )}
      </Fold>
    </div>
  );
}

function GlabMrView({
  close,
  env,
  settings,
  selectedSessionId,
  appState,
  updateAppState,
}: {
  close: () => void;
  env: MrRowEnv;
  /** The plugin's settings — carries `hostname`; without it the CLI queries its default host. */
  settings?: { hostname?: unknown; staleDays?: unknown; ticketRegex?: unknown };
  /** The session selected in the panel — hosts the sign-in shell of the onboarding. */
  selectedSessionId?: string;
  appState: unknown;
  updateAppState: (patch: Record<string, unknown>) => void;
}) {
  const data = useMrOverview();
  const columnsRef = useSharedActionColumnWidth<HTMLDivElement>();
  const me = data.username ?? '';
  const state = (appState ?? {}) as {
    view?: string;
    mapSet?: string;
    showDescriptions?: boolean;
    query?: string;
    hideDrafts?: boolean;
    hideStale?: boolean;
    sort?: string;
  };
  const view = state.view === 'map' ? 'map' : 'list';
  const mapSet = state.mapSet === 'review' ? 'review' : 'assigned';
  const showDescriptions = state.showDescriptions !== false;
  const query = state.query ?? '';
  const hideDrafts = state.hideDrafts === true;
  const hideStale = state.hideStale === true;
  const sort: MrSortMode = (MR_SORT_MODES as string[]).includes(state.sort ?? '')
    ? (state.sort as MrSortMode)
    : 'attention';
  const staleDays = typeof settings?.staleDays === 'number' && settings.staleDays > 0 ? settings.staleDays : 14;
  // Onboarding helpers: write the `hostname` setting, run the sign-in in a
  // shell tab of the selected (else first) session.
  const pluginSettingsCtx = usePluginSettingsOptional();
  const settingsKey = glabMrPlugin.settingsKey ?? glabMrPlugin.id;
  const loginSession = env.sessions.find((s) => s.id === selectedSessionId) ?? env.sessions[0];

  useEffect(() => {
    if (data.status === 'idle') void refreshMrOverview(settings);
    // Warm local repo discovery so a review click finds the clone at once.
    void env.checkouts?.().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filter = { query, hideDrafts, hideStale, staleDays };
  const mine = sortMrs(data.mine.filter((m) => mrVisible(m, filter)), sort, mrNeedsAction);
  const review = sortMrs(data.review.filter((m) => mrVisible(m, filter)), sort, (m) =>
    mrWaitingForMe(m, me),
  );
  const mineAction = mine.filter((m) => mrNeedsAction(m)).length;
  const reviewWaiting = review.filter((m) => mrWaitingForMe(m, me)).length;
  const hiddenCount = [...data.mine, ...data.review].filter((m) =>
    mrHiddenByFlags(m, filter),
  ).length;
  const sortIcon =
    sort === 'newest' ? (
      <ArrowDownWideNarrow className="h-3.5 w-3.5" />
    ) : sort === 'oldest' ? (
      <ArrowUpNarrowWide className="h-3.5 w-3.5" />
    ) : (
      <Zap className="h-3.5 w-3.5" />
    );

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader
        icon={<GitMerge />}
        title={t`Merge requests`}
        meta={
          <PanelHeaderChip title={data.host ? 'Host the glab CLI asks' : 'Host the glab CLI asks — its default'}>
            <Globe className="h-3 w-3 shrink-0" />
            {data.host ?? 'gitlab.com'}
          </PanelHeaderChip>
        }
      >
        <div className="min-w-0 flex-1">
          <PanelSearch
            value={query}
            onChange={(v) => updateAppState({ query: v })}
            placeholder={t`Filter merge requests…`}
          />
        </div>
        <Segmented
          ariaLabel={t`View`}
          value={view}
          onChange={(v) => updateAppState({ view: v })}
          options={[
            { value: 'list', label: t`List`, icon: <List /> },
            { value: 'map', label: t`Map`, icon: <Orbit /> },
          ]}
        />
        <PanelHeaderButton
          title={
            sort === 'attention'
              ? t`Sort: attention first`
              : sort === 'newest'
                ? t`Sort: newest first`
                : t`Sort: oldest first`
          }
          onClick={() =>
            updateAppState({
              sort: MR_SORT_MODES[(MR_SORT_MODES.indexOf(sort) + 1) % MR_SORT_MODES.length],
            })
          }
        >
          {sortIcon}
        </PanelHeaderButton>
        <PanelHeaderButton
          title={hideDrafts ? t`Show drafts` : t`Hide drafts`}
          onClick={() => updateAppState({ hideDrafts: !hideDrafts })}
          active={!hideDrafts}
          pressed={!hideDrafts}
        >
          <PenLine className="h-3.5 w-3.5" />
        </PanelHeaderButton>
        <PanelHeaderButton
          title={hideStale ? t`Show inactive merge requests` : t`Hide merge requests with no activity for ${staleDays} days`}
          onClick={() => updateAppState({ hideStale: !hideStale })}
          active={!hideStale}
          pressed={!hideStale}
        >
          <History className="h-3.5 w-3.5" />
        </PanelHeaderButton>
        <PanelHeaderButton
          title={showDescriptions ? 'Hide descriptions' : 'Show descriptions'}
          onClick={() => updateAppState({ showDescriptions: !showDescriptions })}
          active={showDescriptions}
          pressed={showDescriptions}
        >
          <Text className="h-3.5 w-3.5" />
        </PanelHeaderButton>
        {data.fetchedAt && (
          <span className="text-[11px] text-[var(--text-secondary)]">
            updated {Math.max(0, Math.round((Date.now() - data.fetchedAt) / 1000))}s ago
          </span>
        )}
        <PanelHeaderSpacer />
        <button
          type="button"
          onClick={() => void refreshMrOverview(settings)}
          data-tip={t`Refresh`}
          aria-label={t`Refresh`}
          className={ghostButtonClass}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${data.status === 'loading' ? 'animate-spin' : ''}`} />
        </button>
        <button
          type="button"
          onClick={close}
          data-tip={t`Close`}
          aria-label={t`Close`}
          className={ghostButtonClass}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </PanelHeader>
      <div ref={columnsRef} className="min-h-0 flex-1 overflow-y-auto py-1">
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => updateAppState({ hideDrafts: false, hideStale: false })}
            data-tip={t`Show drafts and inactive merge requests`}
            className="mx-3 mb-1 mt-1 flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--raised)] px-2.5 py-1.5 text-left text-[11px] text-[var(--text-secondary)] shadow-[0_0_0_1px_var(--hairline)] transition-colors duration-[var(--dur-1)] hover:text-[var(--text-primary)]"
          >
            <History className="h-3 w-3 shrink-0 text-[var(--orange)]" />
            <Plural
              value={hiddenCount}
              one="# merge request is hidden by the filters — show"
              other="# merge requests are hidden by the filters — show"
            />
          </button>
        )}
        {data.status === 'error' && data.failure !== 'error' ? (
          <ForgeSetup
            cli="glab"
            forgeName="GitLab"
            defaultHost="gitlab.com"
            installUrl="https://gitlab.com/gitlab-org/cli"
            failure={data.failure === 'missing' ? 'missing' : 'signed-out'}
            host={data.host}
            suggestedHost={suggestForgeHost('gitlab', env.sessions, selectedSessionId)}
            icon={<GitMerge />}
            onUseHost={
              pluginSettingsCtx
                ? (host) => pluginSettingsCtx.updatePluginSection(settingsKey, { hostname: host })
                : undefined
            }
            onRunLogin={
              loginSession
                ? (command) => {
                    env.apiFor(loginSession.id)?.openSubShell(command, undefined, 'glab login');
                    env.selectSession(loginSession.id);
                  }
                : undefined
            }
            onRetry={() => void refreshMrOverview(settings)}
          />
        ) : data.status === 'error' ? (
          <div className="m-3 rounded-[var(--radius-lg)] bg-[var(--raised)] p-3.5 text-xs leading-relaxed text-[var(--text-primary)] shadow-[0_0_0_1px_var(--hairline)]">
            <div className="mb-1 font-semibold text-[var(--red)]">Failed to load merge requests</div>
            <div className="mb-2 text-[var(--text-secondary)]">{data.error}</div>
            {isAuthHintRelevant('glab', data.error) && (
              <div className="text-[var(--text-secondary)]">
                Check <code className="text-[var(--accent)]">{authCommand('glab', 'status', data.host)}</code> in a shell.
              </div>
            )}
            {!data.host && (
              <div className="mt-1 text-[var(--text-secondary)]">{defaultHostNote('glab', 'GitLab')}</div>
            )}
          </div>
        ) : view === 'map' ? (
          <MrMap
            sets={[
              { id: 'assigned', label: t`Assigned`, mrs: mine },
              { id: 'review', label: t`Review`, mrs: review },
            ]}
            activeSet={mapSet}
            onSetChange={(id) => updateAppState({ mapSet: id })}
            statusOf={(m) =>
              mrStatusTone({
                draft: m.draft,
                conflicts: m.conflicts,
                pipeline: m.pipeline,
                mergeStatus: m.mergeStatus,
                openThreads: openThreads(m),
                threadSummary: m.threadSummary,
                reviewer: asReviewer(m, mine, review, me),
              })
            }
            todoOf={mrTodoCount}
            ticketOf={(m) => extractTicketFromTitle(m.title, settings?.ticketRegex)}
            env={env}
            itemCount={(n) => (n === 1 ? t`1 merge request` : t`${n} merge requests`)}
            itemCountShort={(n) => plural(n, { one: '# MR', other: '# MRs' })}
          />
        ) : (
          <div ref={surfaceRef('content')}>
            <MrSection
              query={query}
              title={t`Assigned to me / authored without assignee`}
              collapseKey="glab-mr:mine"
              mrs={mine}
              count={mineAction}
              total={mine.length}
              marker={(m) => (mrNeedsAction(m) ? 'action' : null)}
              env={env}
              showDescriptions={showDescriptions}
            />
            <MrSection
              query={query}
              title={t`Review requested`}
              collapseKey="glab-mr:review"
              mrs={review}
              count={reviewWaiting}
              total={review.length}
              marker={(m) => (mrWaitingForMe(m, me) ? 'waiting' : null)}
              reviewer={(m) => mrReviewerFacts(m, me)}
              env={env}
              showDescriptions={showDescriptions}
            />
            {data.status === 'loading' && (
              <div className="px-3 text-[11px] text-[var(--text-tertiary)]">Refreshing…</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

export const glabMrPlugin: SessionViewPlugin = {
  id: 'glab-mr',
  title: 'GitLab merge requests',
  logo: 'GitMerge',
  version: '0.1.0',
  // Opt-in: needs the glab CLI; `glab-mr.enabled: true` in plugins.yaml turns it on.
  defaultEnabled: false,
  detect: ['glab'],
  sessionIdentifiers: glabMrIdentifiers,
  settings: [
    {
      key: 'ticketRegex',
      label: 'Ticket regex',
      description:
        'Regex for spotting ticket keys in merge request titles (e.g. `[A-Z][A-Z0-9_]+-\\d+`). When set, spotted tickets are advertised as session identifiers.',
      type: 'string',
    },
    {
      key: 'showInPanel',
      label: 'Show merge requests in the session panel',
      description: 'Lists MRs for the session branch under the session.',
      type: 'boolean',
      default: true,
    },
    {
      key: 'showInTitle',
      label: 'Show merge request in title',
      description: 'MR reference indicator in the session row.',
      type: 'boolean',
      default: true,
    },
    {
      key: 'refreshIntervalSeconds',
      label: 'Refresh interval (seconds)',
      description: 'How often the app-wide MR list is polled.',
      type: 'number',
      default: 120,
    },
    {
      key: 'staleDays',
      label: 'Stale after (days)',
      description:
        'MRs with no update or thread comment for this long count as inactive for the stale filter in the MR view.',
      type: 'number',
      default: 14,
    },
    {
      key: 'watchMrChanges',
      label: 'Flag sessions on MR changes',
      description:
        'Attention dot on a session when its tracked merge request gets a failed pipeline, a new thread or a new comment.',
      type: 'boolean',
      default: false,
    },
    {
      key: 'hostname',
      label: 'GitLab hostname',
      description: 'Overrides the glab api --hostname default.',
      type: 'string',
    },
    repoRootsSetting('GitLab'),
  ],
  // Sessions fetch nothing themselves — the rail syncs them (see "Sessions' MRs").
  onOutput: (_ctx, text) => {
    if (text) requestSessionMrSync();
  },
  onClose: (ctx) => {
    for (const key of [...mergedProbeCache.keys()]) {
      if (key.startsWith(`${ctx.session.id}|`)) mergedProbeCache.delete(key);
    }
  },
  sessionFields: [
    {
      id: 'mr',
      label: 'GitLab merge request',
      kind: 'inline',
      zone: 'title',
      // Searchable: the refs (`!622`/`#82`) and titles.
      search: (ctx) => {
        const settings = ctx.pluginSettings as { showInTitle?: boolean } | undefined;
        if (settings?.showInTitle === false) return null;
        const items = (ctx.pluginState as { mrs?: SessionMr[] } | undefined)?.mrs ?? [];
        return items.flatMap((m) => [m.reference, m.title]);
      },
      value: (ctx) => {
        const settings = ctx.pluginSettings as { showInTitle?: boolean } | undefined;
        if (settings?.showInTitle === false) return null;
        const state = ctx.pluginState as { mrs?: SessionMr[] } | undefined;
        const mrs = state?.mrs ?? [];
        if (mrs.length === 0) {
          const merged = (ctx.pluginState as { merged?: SessionMerged | null } | undefined)?.merged;
          return merged ? (
            <SessionMergedChip forge="GitLab" icon={<GitMerge className="h-2.5 w-2.5" />} merged={merged} />
          ) : null;
        }
        return <SessionMrChip forge="GitLab" icon={<GitMerge className="h-2.5 w-2.5" />} items={mrs} />;
      },
      tip: (ctx) => {
        const settings = ctx.pluginSettings as { showInTitle?: boolean } | undefined;
        if (settings?.showInTitle === false) return null;
        const mrs =
          (ctx.pluginState as { mrs?: SessionMr[] } | undefined)?.mrs ?? [];
        if (mrs.length === 0) {
          const merged = (ctx.pluginState as { merged?: SessionMerged | null } | undefined)?.merged;
          return merged ? `${merged.reference}: merged — ${merged.title}` : null;
        }
        const first = mrs[0];
        return `${first.reference}${mrs.length > 1 ? ` +${mrs.length - 1}` : ''}: open merge request${mrs.length > 1 ? 's' : ''} on this branch — ${first.title}`;
      },
    },
    {
      id: 'mrs',
      label: 'GitLab merge requests',
      kind: 'block',
      zone: 'selected',
      search: (ctx) => {
        const settings = ctx.pluginSettings as
          | { showInPanel?: boolean; showInHeader?: boolean }
          | undefined;
        if ((settings?.showInPanel ?? settings?.showInHeader) === false) return null;
        const items = (ctx.pluginState as { mrs?: SessionMr[] } | undefined)?.mrs ?? [];
        return items.flatMap((m) => [m.reference, m.title]);
      },
      value: (ctx) => {
        const settings = ctx.pluginSettings as
          | { showInPanel?: boolean; showInHeader?: boolean }
          | undefined;
        // `showInHeader` is the legacy key so existing plugins.yaml values apply.
        if ((settings?.showInPanel ?? settings?.showInHeader) === false) return null;
        return <SessionMrs ctx={ctx} />;
      },
    },
  ],
  relatedFolderFields: [
    {
      id: 'mr',
      label: 'GitLab merge request',
      kind: 'inline',
      value: ({ folder, folderState }) => {
        const { mrs = [], merged } = (folderState as RelatedMrState | undefined) ?? {};
        if (mrs.length === 0) {
          return merged ? <SessionMergedChip forge="GitLab" icon={<GitMerge className="h-2.5 w-2.5" />} merged={merged} /> : null;
        }
        return <SessionMrChip forge="GitLab" icon={<GitMerge className="h-2.5 w-2.5" />} items={mrs} label={folder.name} />;
      },
      tip: ({ folder, folderState }) => {
        const { mrs = [], merged } = (folderState as RelatedMrState | undefined) ?? {};
        if (mrs.length) return `${mrs[0].reference}: open merge request — ${mrs[0].title}`;
        return merged ? `${merged.reference}: merged — ${merged.title} (related folder ${folder.name})` : null;
      },
      search: ({ folderState }) => {
        const { mrs = [], merged } = (folderState as RelatedMrState | undefined) ?? {};
        return [...mrs.flatMap((m) => [m.reference, m.title]), ...(merged ? [merged.reference, merged.title] : [])];
      },
    },
    {
      id: 'mrs',
      label: 'GitLab merge requests',
      kind: 'block',
      value: ({ folderState }) => {
        const { mrs = [], merged } = (folderState as RelatedMrState | undefined) ?? {};
        if (mrs.length) return <SessionMrList mrs={mrs} />;
        return merged ? <SessionMergedChip forge="GitLab" icon={<GitMerge className="h-2.5 w-2.5" />} merged={merged} /> : null;
      },
    },
  ],
  renderRail: ({
    pluginSettings,
    viewActive,
    toggleView,
    sessions,
    appState,
    updateAppState,
    sessionApi,
  }) => (
    <GlabMrRail
      pluginSettings={pluginSettings}
      viewActive={viewActive}
      toggleView={toggleView}
      sessions={sessions}
      appState={appState}
      updateAppState={updateAppState}
      sessionApi={sessionApi}
    />
  ),
  renderView: ({ pluginSettings, close, sessions, workspaces, selectSession, selectedSessionId, sessionApi, appState, updateAppState }) => (
    <GlabMrView
      close={close}
      appState={appState}
      updateAppState={updateAppState}
      settings={pluginSettings as { hostname?: unknown; staleDays?: unknown } | undefined}
      selectedSessionId={selectedSessionId}
      env={{
        sessions,
        workspaces,
        selectedSessionId,
        apiFor: sessionApi,
        selectSession,
        checkouts: () => forgeCheckouts(pluginSettings as { repoRoots?: unknown } | undefined),
      }}
    />
  ),
};
