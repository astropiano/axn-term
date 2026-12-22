/**
 * Filtering and ordering for the command palette: a fuzzy match on the
 * title, whole words on the keywords and the group, recently used first.
 * Pure functions over plain rows, so the palette, its tests and any other
 * list can use them.
 */

/** What the search looks at. */
export interface SearchEntry {
  id: string;
  title: string;
  /** The header the entry is listed under. */
  group: string;
  /** Words to find it by that the title does not contain. */
  keywords?: string;
}

/** What a scattered match has to score per letter typed to count. */
const MIN_PER_LETTER = 2;

const isWordStart = (text: string, at: number) =>
  at === 0 || /[\s\-_/:.·(]/.test(text[at - 1]) || (/[A-Z]/.test(text[at]) && /[a-z]/.test(text[at - 1]));

/**
 * How well `term` matches `text`: its letters in order, not necessarily
 * together ("nws" finds "New session"). Higher is better; `null` is no match.
 * A run of adjacent letters, a match at the start of a word and one at the
 * very start count for more; letters skipped in between count against it,
 * and a match that is all skips is none.
 */
export function fuzzyScore(term: string, text: string): number | null {
  const needle = term.toLowerCase();
  if (!needle) return 0;
  const hay = text.toLowerCase();
  // The whole term in one piece beats any scattered match.
  const whole = hay.indexOf(needle);
  if (whole >= 0) {
    // Prefer the occurrence that starts a word.
    let at = whole;
    for (let i = whole; i >= 0; i = hay.indexOf(needle, i + 1)) {
      if (isWordStart(text, i)) {
        at = i;
        break;
      }
    }
    return 100 + needle.length * 4 + (at === 0 ? 30 : isWordStart(text, at) ? 15 : 0) - Math.min(at, 20) * 0.5;
  }
  let score = 0;
  let from = 0;
  let previous = -2;
  for (let n = 0; n < needle.length; n++) {
    const first = hay.indexOf(needle[n], from);
    if (first < 0) return null;
    let at = first;
    // A later occurrence that starts a word reads better ("ns" is New
    // Session, not NewS…) — if the rest of the term still fits behind it.
    if (first !== previous + 1 && !isWordStart(text, first)) {
      for (let i = hay.indexOf(needle[n], first + 1); i >= 0; i = hay.indexOf(needle[n], i + 1)) {
        if (!isWordStart(text, i)) continue;
        if (inOrder(needle.slice(n + 1), hay, i + 1)) at = i;
        break;
      }
    }
    score += at === previous + 1 ? 6 : isWordStart(text, at) ? 8 : 1;
    if (previous >= 0) score -= Math.min(at - previous - 1, 10) * 0.3;
    previous = at;
    from = at + 1;
  }
  // Letters that merely happen to occur, far apart and inside words, are
  // noise ("web" in "neW sub-shEll taB"), not a match.
  return score < needle.length * MIN_PER_LETTER ? null : score;
}

/** Do the letters of `rest` occur in `hay` in order, from `from` on? */
function inOrder(rest: string, hay: string, from: number): boolean {
  for (const ch of rest) {
    const next = hay.indexOf(ch, from);
    if (next < 0) return false;
    from = next + 1;
  }
  return true;
}

/**
 * The score of an entry for a query of one or more words; every word has to
 * be found — in the title (fuzzy) or, as written, in the keywords or the
 * group. `null`: the entry does not match.
 */
export function entryScore(entry: SearchEntry, query: string): number | null {
  const words = query.trim().split(/\s+/).filter(Boolean);
  let total = 0;
  for (const word of words) {
    const inTitle = fuzzyScore(word, entry.title);
    const lower = word.toLowerCase();
    const aside =
      entry.keywords?.toLowerCase().includes(lower) || entry.group.toLowerCase().includes(lower) ? 20 : null;
    if (inTitle === null && aside === null) return null;
    total += Math.max(inTitle ?? 0, aside ?? 0);
  }
  return total;
}

/** How much a recently used entry is moved up among equally good matches. */
const RECENT_BONUS = 12;

/**
 * The entries to show for `query`, in order, each under its `group`:
 *
 * - no query: the recently used ones first, under `recentGroup`, the most
 *   recent at the top, then everything else in the order given;
 * - a query: the matching entries, the groups ordered by their best match
 *   and the entries in a group by how well they match — a recently used one
 *   ahead of an equally good other.
 *
 * Entries of one group always come together, so the list can put a header
 * over each run.
 */
export function searchEntries<T extends SearchEntry>(
  entries: T[],
  query: string,
  recent: readonly string[] = [],
  recentGroup = '',
): T[] {
  const rank = new Map(recent.map((id, i) => [id, i]));
  if (!query.trim()) {
    const used = entries
      .filter((e) => rank.has(e.id))
      .sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
      .map((e) => ({ ...e, group: recentGroup }));
    return [...used, ...grouped(entries.filter((e) => !rank.has(e.id)).map((entry) => ({ entry, score: 0 })))];
  }
  const scored: { entry: T; score: number }[] = [];
  for (const entry of entries) {
    const score = entryScore(entry, query);
    if (score === null) continue;
    const used = rank.get(entry.id);
    scored.push({ entry, score: score + (used === undefined ? 0 : RECENT_BONUS - Math.min(used, RECENT_BONUS - 1)) });
  }
  return grouped(scored, true);
}

/** Keeps the entries of a group together; with `byScore`, the best group and the best entry first. */
function grouped<T extends SearchEntry>(scored: { entry: T; score: number }[], byScore = false): T[] {
  const groups = new Map<string, { best: number; rows: { entry: T; score: number }[] }>();
  for (const row of scored) {
    const group = groups.get(row.entry.group) ?? { best: -Infinity, rows: [] };
    group.best = Math.max(group.best, row.score);
    group.rows.push(row);
    groups.set(row.entry.group, group);
  }
  const list = [...groups.values()];
  if (byScore) {
    // Array.prototype.sort is stable: ties keep the order given.
    list.sort((a, b) => b.best - a.best);
    for (const group of list) group.rows.sort((a, b) => b.score - a.score);
  }
  return list.flatMap((group) => group.rows.map((row) => row.entry));
}

/** The list of recently used ids after `id` was used: it first, the oldest dropped. */
export function recentAfter(recent: readonly string[], id: string, max = 8): string[] {
  return [id, ...recent.filter((other) => other !== id)].slice(0, max);
}
