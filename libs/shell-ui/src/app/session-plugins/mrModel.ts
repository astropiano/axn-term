/**
 * The merge/pull request model shared by the glab-mr and gh-pr plugins: the
 * item types, the "whose move is it" rules and the one status colour rule.
 * Pure — the JSX that shows it is in mrChips.tsx.
 */
import type { MrTone } from './mrStatus';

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
