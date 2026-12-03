/**
 * List-view helpers shared by the glab-mr and gh-pr views: text matching,
 * staleness and sort order. Pure — the unit tests live in mrList.test.ts.
 * Both plugins' item types (`GlabMrItem` / `GhPrItem`) satisfy `MrListItem`.
 */
export interface MrListItem {
  title: string;
  /** e.g. `!75` / `#75`. */
  reference: string;
  /** GitLab `group/project`, GitHub `owner/repo`. */
  project: string;
  sourceBranch: string;
  targetBranch: string;
  author: string;
  assignees: string[];
  draft: boolean;
  /** ISO string. */
  updatedAt: string;
  threadSummary?: { lastComment?: { author?: string; at: string } };
}

export type MrSortMode = 'attention' | 'newest' | 'oldest';

export interface MrListFilter {
  query?: string;
  hideDrafts?: boolean;
  hideStale?: boolean;
  staleDays: number;
  now?: number;
}

/** Substring match — title, ref, project, branches, author and assignees. */
export function mrMatches(mr: MrListItem, query: string | undefined): boolean {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  return [mr.title, mr.reference, mr.project, mr.sourceBranch, mr.targetBranch, mr.author, ...mr.assignees].some(
    (v) => v.toLowerCase().includes(q),
  );
}

/**
 * Last user-visible activity as ms epoch. `updatedAt` alone misses comments —
 * GitLab does not bump it for notes (see the overview-fetch comment), so the
 * newest open-thread note (`threadSummary.lastComment.at`) counts too.
 * 0 = unknown.
 */
export function mrLastActivity(mr: Pick<MrListItem, 'updatedAt' | 'threadSummary'>): number {
  const updated = Date.parse(mr.updatedAt);
  const noted = Date.parse(mr.threadSummary?.lastComment?.at ?? '');
  return Math.max(Number.isNaN(updated) ? 0 : updated, Number.isNaN(noted) ? 0 : noted);
}

/** No activity for `staleDays` — with no signal at all an MR counts as stale. */
export function mrIsStale(
  mr: Pick<MrListItem, 'updatedAt' | 'threadSummary'>,
  staleDays: number,
  now = Date.now(),
): boolean {
  if (staleDays <= 0) return false;
  const at = mrLastActivity(mr);
  return at <= 0 || now - at > staleDays * 86_400_000;
}

/** Does the row survive the list filters? `query` + draft/stale flags. */
export function mrVisible(mr: MrListItem, filter: MrListFilter): boolean {
  if (!mrMatches(mr, filter.query)) return false;
  if (filter.hideDrafts && mr.draft) return false;
  if (filter.hideStale && mrIsStale(mr, filter.staleDays, filter.now)) return false;
  return true;
}

/** Matches the query but excluded by a flag filter — counted for the notice. */
export function mrHiddenByFlags(mr: MrListItem, filter: MrListFilter): boolean {
  return mrMatches(mr, filter.query) && !mrVisible(mr, { ...filter, query: undefined });
}

/** `attention` = needs-action first then newest; `newest`/`oldest` by activity. */
export function sortMrs<T extends MrListItem>(
  mrs: T[],
  mode: MrSortMode,
  needsAction: (m: T) => boolean,
): T[] {
  const byActivity = (a: T, b: T) => mrLastActivity(b) - mrLastActivity(a);
  return [...mrs].sort((a, b) =>
    mode === 'newest'
      ? byActivity(a, b)
      : mode === 'oldest'
        ? -byActivity(a, b)
        : Number(needsAction(b)) - Number(needsAction(a)) || byActivity(a, b),
  );
}

export const MR_SORT_MODES: MrSortMode[] = ['attention', 'newest', 'oldest'];
