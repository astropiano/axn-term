import type { SunburstNode } from './sunburst';
import type { MrTone } from './mrStatus';

/**
 * The repo → responsible-person → MR tree behind the forge plugins' map
 * view. Pure — the unit tests live in mrMapModel.test.ts.
 * `GlabMrItem`/`GhPrItem` both satisfy `MrMapItem`.
 */
export interface MrMapItem {
  key: string;
  iid: number;
  reference: string;
  title: string;
  url: string;
  /** GitLab `group/project`, GitHub `owner/repo`. */
  project: string;
  sourceBranch: string;
  targetBranch: string;
  author: string;
  assignees: string[];
  draft: boolean;
}

/** Why a middle-ring group owns its MRs. */
export type MrMapRole = 'assignee' | 'author' | 'assignees';

export interface MrMapNode<T extends MrMapItem = MrMapItem> extends SunburstNode {
  kind: 'repo' | 'person' | 'mr';
  /** Person nodes: who the group stands for — one login, or every login of a shared multi-assignee set. */
  people?: string[];
  role?: MrMapRole;
  /** Leaf back-reference — `kind === 'mr'` only. */
  mr?: T;
  /** Ticket key spotted in the MR title via the plugin's ticketRegex — shown next to the reference when the arc has room. */
  ticket?: string;
  children: MrMapNode<T>[];
}

/** `group/sub/proj` → `sub/proj` — the repo label that fits an arc. */
export function repoShort(fullPath: string): string {
  const parts = fullPath.split('/');
  return parts.length > 1 ? parts.slice(1).join('/') : fullPath;
}

/** Status severity for ordering the outer dots: your-move first (mirrors `worstTone`). */
const TONE_ORDER: MrTone[] = ['red', 'orange', 'yellow', 'green', 'violet', 'gray'];
const toneRank = (tone: MrTone) => {
  const i = TONE_ORDER.indexOf(tone);
  return i < 0 ? TONE_ORDER.length : i;
};

/** The user responsible for an MR: its single assignee, its author when unassigned, or the shared assignee set. */
function responsible(mr: MrMapItem): { key: string; label: string; people: string[]; role: MrMapRole } {
  if (mr.assignees.length === 1) {
    return { key: `a:${mr.assignees[0]}`, label: mr.assignees[0], people: mr.assignees, role: 'assignee' };
  }
  if (mr.assignees.length === 0) {
    const name = mr.author || '—';
    return { key: `u:${name}`, label: name, people: mr.author ? [mr.author] : [], role: 'author' };
  }
  const names = [...mr.assignees].sort();
  // The full names rarely fit an arc — the count does; names go to hover/popover.
  return { key: `m:${names.join('+')}`, label: `${names.length} assignees`, people: names, role: 'assignees' };
}

/**
 * Sunburst nodes for one MR set: ring 0 = repositories (one slice each,
 * sized by MR count), ring 1 = who is responsible — the assignee, the author
 * when nobody is assigned, or one shared "N assignees" node per distinct
 * multi-assignee set — ring 2 = the MRs themselves, equal shares, most
 * urgent first.
 */
export function mrMapNodes<T extends MrMapItem>(
  mrs: T[],
  statusOf: (m: T) => { tone: MrTone; reasons: string[] },
  ticketOf?: (m: T) => string | undefined,
): MrMapNode<T>[] {
  const byRepo = new Map<string, T[]>();
  for (const mr of mrs) {
    const list = byRepo.get(mr.project) ?? [];
    list.push(mr);
    byRepo.set(mr.project, list);
  }
  const repos = [...byRepo.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  return repos.map(([project, repoMrs], hue) => {
    const byPerson = new Map<string, { label: string; people: string[]; role: MrMapRole; mrs: T[] }>();
    for (const mr of repoMrs) {
      const r = responsible(mr);
      const group = byPerson.get(r.key) ?? { label: r.label, people: r.people, role: r.role, mrs: [] };
      group.mrs.push(mr);
      byPerson.set(r.key, group);
    }
    const persons = [...byPerson.entries()].sort((a, b) => b[1].mrs.length - a[1].mrs.length || a[1].label.localeCompare(b[1].label));
    return {
      id: `repo:${project}`,
      label: repoShort(project),
      value: repoMrs.length,
      hue,
      kind: 'repo' as const,
      children: persons.map(([key, group]) => ({
        id: `repo:${project}:${key}`,
        label: group.label,
        value: group.mrs.length,
        hue,
        kind: 'person' as const,
        people: group.people,
        role: group.role,
        children: [...group.mrs]
          .sort((a, b) => toneRank(statusOf(a).tone) - toneRank(statusOf(b).tone) || a.title.localeCompare(b.title))
          .map((mr) => ({
            id: `mr:${mr.key}`,
            label: `${mr.reference} ${mr.title}`,
            value: 1,
            hue,
            kind: 'mr' as const,
            mr,
            ticket: ticketOf?.(mr),
            children: [],
          })),
      })),
    };
  });
}
