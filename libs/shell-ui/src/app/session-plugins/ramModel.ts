import type { MemoryStats, SessionProcesses, ProcessInfo } from '@axn-term/session-backend';
import type { StatusLevel } from '../panelStatus';

/**
 * The data the RAM view shows, and the pure logic around it: formatting,
 * which session a running docker-compose stack belongs to, and the angles of
 * the sunburst map. No React, no backend — the view and its stories feed it.
 */

/**
 * Green → yellow → orange → red as the system runs out of memory.
 * Notable swap usage counts as pressure on its own: once the OS starts
 * paging heavily it is effectively at the RAM limit even if MemAvailable
 * still looks acceptable.
 */
export function pressureColor(usedPct: number, swapUsedKb: number): string {
  return ['var(--green)', 'var(--yellow)', 'var(--orange)', 'var(--red)'][
    pressureLevel(usedPct, swapUsedKb)
  ];
}

/** The same thresholds as a level: 0 fine, 1 getting tight, 2 near the limit, 3 critical. */
export function pressureLevel(usedPct: number, swapUsedKb: number): StatusLevel {
  if (usedPct >= 90 || swapUsedKb > 2 * 1024 * 1024) return 3;
  if (usedPct >= 80) return 2;
  if (usedPct >= 65 || swapUsedKb > 512 * 1024) return 1;
  return 0;
}

export function formatKbParts(kb: number): { value: string; unit: string } {
  if (kb >= 1024 * 1024) return { value: (kb / 1024 / 1024).toFixed(1), unit: 'GB' };
  if (kb >= 1024) return { value: `${Math.round(kb / 1024)}`, unit: 'MB' };
  return { value: `${kb}`, unit: 'KB' };
}

export function formatKb(kb: number): string {
  const { value, unit } = formatKbParts(kb);
  return `${value} ${unit}`;
}

/** A process in a session's tree; `rssKb` is its own resident set, not its children's. */
export interface RamProcess {
  pid: number;
  /** Executable name (`node`, `claude`). */
  name: string;
  /** The full command line, for the tooltip. */
  command?: string;
  rssKb: number;
  children: RamProcess[];
}

export interface RamContainer {
  id: string;
  name: string;
  /** The compose service (`postgres`), when the container has one. */
  service?: string;
  rssKb: number;
}

/** How a docker-compose stack ended up with its session. */
export type StackVia = { kind: 'cwd' } | { kind: 'related'; folder: string };

/** A running docker-compose project — attributed to exactly one session, or to none. */
export interface RamStack {
  project: string;
  /** The folder the stack was started from (`com.docker.compose.project.working_dir`). */
  workingDir: string;
  containers: RamContainer[];
}

export interface RamSession {
  sessionId: string;
  name: string;
  cwd?: string;
  /** Root processes of the session's tree (usually the shell). */
  processes: RamProcess[];
  /** Stacks attributed to this session, with the way they were matched. */
  stacks: { stack: RamStack; via: StackVia }[];
}

export interface RamSnapshot {
  totalKb: number;
  availableKb: number;
  /** `0` on machines without swap — the swap strip stays off then. */
  swapTotalKb: number;
  swapUsedKb: number;
  /** axn-term's own share. */
  appRssKb: number;
  sessions: RamSession[];
  /** Running stacks no session's folders contain. */
  unattributed: RamStack[];
}

export const processTotalKb = (p: RamProcess): number => p.rssKb + p.children.reduce((n, c) => n + processTotalKb(c), 0);
export const stackTotalKb = (s: RamStack): number => s.containers.reduce((n, c) => n + c.rssKb, 0);
export const processCount = (ps: RamProcess[]): number => ps.reduce((n, p) => n + 1 + processCount(p.children), 0);

export const sessionProcessKb = (s: RamSession): number => s.processes.reduce((n, p) => n + processTotalKb(p), 0);
export const sessionStackKb = (s: RamSession): number => s.stacks.reduce((n, x) => n + stackTotalKb(x.stack), 0);
/** Everything the session is responsible for: its process tree plus its docker stacks. */
export const sessionTotalKb = (s: RamSession): number => sessionProcessKb(s) + sessionStackKb(s);

const norm = (p: string) => p.replace(/\/+$/, '') || '/';
const inside = (dir: string, root: string) => {
  const d = norm(dir);
  const r = norm(root);
  return d === r || d.startsWith(`${r}/`);
};

/**
 * Give every running docker-compose stack to ONE session: the one whose
 * folder tree contains the folder the stack was started from. A session's own
 * folder (`cwd`) beats a related folder; of several matches the most specific
 * (deepest) root wins; a tie goes to the session listed first. A stack no
 * session's folders contain is `unattributed` — never guessed.
 */
export function attributeStacks(
  sessions: { sessionId: string; cwd?: string; relatedFolders?: string[] }[],
  stacks: RamStack[],
): { bySession: Map<string, { stack: RamStack; via: StackVia }[]>; unattributed: RamStack[] } {
  const bySession = new Map<string, { stack: RamStack; via: StackVia }[]>();
  const unattributed: RamStack[] = [];
  for (const stack of stacks) {
    let best: { sessionId: string; via: StackVia; rank: number; depth: number } | undefined;
    for (const s of sessions) {
      const candidates: { via: StackVia; root: string; rank: number }[] = [];
      if (s.cwd && inside(stack.workingDir, s.cwd)) candidates.push({ via: { kind: 'cwd' }, root: s.cwd, rank: 2 });
      for (const f of s.relatedFolders ?? []) {
        if (inside(stack.workingDir, f)) candidates.push({ via: { kind: 'related', folder: f }, root: f, rank: 1 });
      }
      for (const c of candidates) {
        const depth = norm(c.root).length;
        if (!best || c.rank > best.rank || (c.rank === best.rank && depth > best.depth)) {
          best = { sessionId: s.sessionId, via: c.via, rank: c.rank, depth };
        }
      }
    }
    if (!best) {
      unattributed.push(stack);
      continue;
    }
    const list = bySession.get(best.sessionId) ?? [];
    list.push({ stack, via: best.via });
    bySession.set(best.sessionId, list);
  }
  return { bySession, unattributed };
}

// ---------------------------------------------------------------------------
// Sunburst map
// ---------------------------------------------------------------------------

/** A node of the map: a session, a process, a docker stack or one of its containers. */
export interface MapNode {
  id: string;
  label: string;
  valueKb: number;
  kind: 'session' | 'process' | 'stack' | 'container' | 'other';
  /** Index of the session it belongs to — picks the hue. */
  hue: number;
  children: MapNode[];
  /** What the info popover adds to name and size. */
  meta?: { pid?: number; command?: string; workingDir?: string; via?: StackVia };
}

export interface MapArc {
  node: MapNode;
  depth: number;
  /** Radians, 0 = 12 o'clock, clockwise — the node's true share. */
  a0: number;
  a1: number;
  /** Too narrow for a label: drawn (at least `MIN_DRAWN`), explained on hover or click only. */
  tiny: boolean;
}

/** Arcs narrower than this (radians, ~0.6°) get no text. */
export const MIN_ARC = 0.01;
/** Every arc is drawn at least this wide (~1.4°), so even a sliver can be hovered and tapped. */
export const MIN_DRAWN = 0.025;

/** The angles an arc is drawn with: its own, widened around its centre to `MIN_DRAWN` when narrower. */
export function drawnAngles(a: Pick<MapArc, 'a0' | 'a1'>): [number, number] {
  const span = a.a1 - a.a0;
  if (span >= MIN_DRAWN) return [a.a0, a.a1];
  const mid = (a.a0 + a.a1) / 2;
  return [mid - MIN_DRAWN / 2, mid + MIN_DRAWN / 2];
}

/**
 * Lay out `nodes` as concentric rings: ring `depth` 0 shares the full circle
 * by value, every node's children share that node's slice. At most `rings`
 * rings deep. Every node with memory gets an arc; the narrow ones are flagged
 * `tiny` (no label) rather than left out.
 */
export function layoutSunburst(nodes: MapNode[], rings: number): { arcs: MapArc[] } {
  const arcs: MapArc[] = [];
  const place = (list: MapNode[], depth: number, from: number, to: number) => {
    const total = list.reduce((n, x) => n + x.valueKb, 0);
    if (total <= 0) return;
    let a = from;
    for (const node of [...list].sort((x, y) => y.valueKb - x.valueKb)) {
      if (node.valueKb <= 0) continue;
      const span = ((to - from) * node.valueKb) / total;
      arcs.push({ node, depth, a0: a, a1: a + span, tiny: span < MIN_ARC });
      if (depth + 1 < rings && node.children.length > 0) place(node.children, depth + 1, a, a + span);
      a += span;
    }
  };
  place(nodes, 0, 0, Math.PI * 2);
  return { arcs };
}

/** SVG path of the ring segment between radii `r0`..`r1` and angles `a0`..`a1`, centred on (cx, cy). */
export function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const pt = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  // a full circle needs two half arcs
  if (a1 - a0 >= Math.PI * 2 - 1e-6) {
    const mid = a0 + Math.PI;
    return `${arcPath(cx, cy, r0, r1, a0, mid)} ${arcPath(cx, cy, r0, r1, mid, a1)}`;
  }
  return `M ${pt(r1, a0)} A ${r1} ${r1} 0 ${large} 1 ${pt(r1, a1)} L ${pt(r0, a1)} A ${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)} Z`;
}

/**
 * Centre line of a ring segment at radius `r`, for text to follow. Clockwise
 * from `a0` to `a1`; `reverse` runs it counter-clockwise (from `a1` back to
 * `a0`) so text on the lower half of the circle reads left to right.
 */
export function arcLine(cx: number, cy: number, r: number, a0: number, a1: number, reverse = false): string {
  const pt = (a: number) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return reverse ? `M ${pt(a1)} A ${r} ${r} 0 ${large} 0 ${pt(a0)}` : `M ${pt(a0)} A ${r} ${r} 0 ${large} 1 ${pt(a1)}`;
}

/** Whether text at angle `a` (0 = 12 o'clock, clockwise) would read upside down if it ran clockwise. */
export const onLowerHalf = (a: number) => a > Math.PI / 2 && a < (3 * Math.PI) / 2;

/** The map's nodes for a snapshot — one per session, children = processes and stacks (stacks have containers below). */
export function mapNodes(snapshot: RamSnapshot): MapNode[] {
  const procNode = (p: RamProcess, hue: number, sid: string): MapNode => ({
    id: `${sid}:p${p.pid}`,
    label: p.name,
    valueKb: processTotalKb(p),
    kind: 'process',
    hue,
    meta: { pid: p.pid, command: p.command },
    children: [
      // the process's own memory as the first slice below it, then its children
      ...(p.children.length > 0 && p.rssKb > 0
        ? [{ id: `${sid}:p${p.pid}:self`, label: p.name, valueKb: p.rssKb, kind: 'process' as const, hue, children: [] }]
        : []),
      ...p.children.map((c) => procNode(c, hue, sid)),
    ],
  });
  const nodes: MapNode[] = snapshot.sessions.map((s, i) => ({
    id: s.sessionId,
    label: s.name,
    valueKb: sessionTotalKb(s),
    kind: 'session',
    hue: i,
    children: [
      ...s.processes.map((p) => procNode(p, i, s.sessionId)),
      ...s.stacks.map(({ stack, via }) => ({
        id: `${s.sessionId}:stack:${stack.project}`,
        label: `docker compose · ${stack.project}`,
        valueKb: stackTotalKb(stack),
        kind: 'stack' as const,
        hue: i,
        meta: { workingDir: stack.workingDir, via },
        children: stack.containers.map((c) => ({
          id: `${s.sessionId}:stack:${stack.project}:${c.id}`,
          label: c.service ?? c.name,
          valueKb: c.rssKb,
          kind: 'container' as const,
          hue: i,
          children: [],
        })),
      })),
    ],
  }));
  const rest = snapshot.unattributed.reduce((n, s) => n + stackTotalKb(s), 0);
  if (rest > 0) {
    nodes.push({
      id: 'unattributed',
      label: 'Docker, no session',
      valueKb: rest,
      kind: 'other',
      hue: -1,
      children: snapshot.unattributed.map((stack) => ({
        id: `unattributed:${stack.project}`,
        label: `docker compose · ${stack.project}`,
        valueKb: stackTotalKb(stack),
        kind: 'stack' as const,
        hue: -1,
        meta: { workingDir: stack.workingDir },
        children: stack.containers.map((c) => ({
          id: `unattributed:${stack.project}:${c.id}`,
          label: c.service ?? c.name,
          valueKb: c.rssKb,
          kind: 'container' as const,
          hue: -1,
          children: [],
        })),
      })),
    });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// From measurements to the snapshot the view shows
// ---------------------------------------------------------------------------

/** A flat process list as a tree: a process whose parent is not in the list is a root. */
export function buildProcessTree(list: ProcessInfo[]): RamProcess[] {
  const nodes = new Map<number, RamProcess>(list.map((p) => [p.pid, { pid: p.pid, name: p.name, command: p.command, rssKb: p.rssKb, children: [] }]));
  const roots: RamProcess[] = [];
  for (const p of list) {
    const node = nodes.get(p.pid)!;
    const parent = p.ppid !== p.pid ? nodes.get(p.ppid) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (ps: RamProcess[]) => {
    ps.sort((a, b) => processTotalKb(b) - processTotalKb(a));
    ps.forEach((p) => sort(p.children));
  };
  sort(roots);
  return roots;
}

/** The part of a docker container this view needs. */
export interface DockerContainerLite {
  id: string;
  name: string;
  state: string;
  project?: string;
  service?: string;
  workingDir?: string;
  memKb?: number;
}

/**
 * Running compose containers grouped into stacks, one per project (and
 * working dir — two projects can share a name in different folders). Stopped
 * containers hold no memory; standalone containers (no compose project) are
 * not stacks and are left out.
 */
export function stacksFromContainers(containers: DockerContainerLite[]): RamStack[] {
  const stacks = new Map<string, RamStack>();
  for (const c of containers) {
    if (c.state !== 'running' || !c.project) continue;
    const key = `${c.project}\0${c.workingDir ?? ''}`;
    const stack = stacks.get(key) ?? { project: c.project, workingDir: c.workingDir ?? '', containers: [] };
    stack.containers.push({ id: c.id, name: c.name, service: c.service, rssKb: c.memKb ?? 0 });
    stacks.set(key, stack);
  }
  return [...stacks.values()];
}

export interface RamInput {
  stats: Pick<MemoryStats, 'totalKb' | 'availableKb' | 'swapTotalKb' | 'swapFreeKb' | 'appRssKb' | 'sessions'>;
  sessions: { id: string; name: string; cwd?: string; relatedFolders?: string[] }[];
  /** `null` = the backend cannot list processes: each session shows its total only. */
  processes: SessionProcesses[] | null;
  containers: DockerContainerLite[];
}

/** Everything measured, as the snapshot the view renders; stacks go to the session that contains their folder. */
export function buildRamSnapshot({ stats, sessions, processes, containers }: RamInput): RamSnapshot {
  const { bySession, unattributed } = attributeStacks(
    sessions.map((s) => ({ sessionId: s.id, cwd: s.cwd, relatedFolders: s.relatedFolders })),
    stacksFromContainers(containers),
  );
  return {
    totalKb: stats.totalKb,
    availableKb: stats.availableKb,
    swapTotalKb: stats.swapTotalKb,
    swapUsedKb: stats.swapTotalKb - stats.swapFreeKb,
    appRssKb: stats.appRssKb,
    sessions: sessions.map((s) => {
      const listed = processes?.find((p) => p.sessionId === s.id);
      const total = stats.sessions.find((x) => x.sessionId === s.id)?.rssKb ?? 0;
      return {
        sessionId: s.id,
        name: s.name,
        cwd: s.cwd,
        processes: listed ? buildProcessTree(listed.processes) : total > 0 ? [{ pid: 0, name: 'processes', rssKb: total, children: [] }] : [],
        stacks: bySession.get(s.id) ?? [],
      };
    }),
    unattributed,
  };
}
