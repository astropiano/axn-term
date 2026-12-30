import { describe, expect, it } from 'vitest';
import {
  buildProcessTree,
  buildRamSnapshot,
  stacksFromContainers,
  arcLine,
  arcPath,
  onLowerHalf,
  attributeStacks,
  formatKb,
  layoutSunburst,
  mapNodes,
  MIN_ARC,
  MIN_DRAWN,
  drawnAngles,
  processCount,
  processTotalKb,
  sessionTotalKb,
  type MapNode,
  type RamProcess,
  type RamStack,
} from './ramModel';
import { ramSnapshot } from './ramStoryFixtures';

const stack = (project: string, workingDir: string): RamStack => ({ project, workingDir, containers: [{ id: 'c', name: 'c', rssKb: 100 }] });
const sess = (sessionId: string, cwd?: string, relatedFolders?: string[]) => ({ sessionId, cwd, relatedFolders });

describe('attributeStacks', () => {
  it('gives a stack to the session whose folder tree contains its working dir', () => {
    const r = attributeStacks([sess('a', '/w/a'), sess('b', '/w/b')], [stack('p', '/w/b/deploy/compose')]);
    expect(r.bySession.get('b')).toEqual([{ stack: stack('p', '/w/b/deploy/compose'), via: { kind: 'cwd' } }]);
    expect(r.bySession.has('a')).toBe(false);
    expect(r.unattributed).toEqual([]);
  });

  it('matches the folder itself, not a sibling that shares a name prefix', () => {
    const r = attributeStacks([sess('a', '/w/app')], [stack('x', '/w/app'), stack('y', '/w/app-two')]);
    expect(r.bySession.get('a')!.map((x) => x.stack.project)).toEqual(['x']);
    expect(r.unattributed.map((s) => s.project)).toEqual(['y']);
  });

  it('finds a stack through a related folder, and says which', () => {
    const r = attributeStacks([sess('a', '/w/a', ['/w/other'])], [stack('p', '/w/other/stack')]);
    expect(r.bySession.get('a')![0].via).toEqual({ kind: 'related', folder: '/w/other' });
  });

  it('is attributed to ONE session: the own folder beats a related one', () => {
    const r = attributeStacks([sess('rel', '/w/x', ['/w/shared']), sess('own', '/w/shared')], [stack('p', '/w/shared/s')]);
    expect(r.bySession.get('own')).toHaveLength(1);
    expect(r.bySession.has('rel')).toBe(false);
  });

  it('prefers the deepest matching root, and the first session on a tie', () => {
    const deep = attributeStacks([sess('top', '/w'), sess('deep', '/w/repo')], [stack('p', '/w/repo/x')]);
    expect(deep.bySession.has('top')).toBe(false);
    expect(deep.bySession.get('deep')).toHaveLength(1);
    const tie = attributeStacks([sess('first', '/w/repo'), sess('second', '/w/repo')], [stack('p', '/w/repo/x')]);
    expect(tie.bySession.get('first')).toHaveLength(1);
    expect(tie.bySession.has('second')).toBe(false);
  });

  it('leaves a stack nobody contains unattributed, and ignores trailing slashes', () => {
    const r = attributeStacks([sess('a', '/w/a/')], [stack('p', '/elsewhere'), stack('q', '/w/a')]);
    expect(r.unattributed.map((s) => s.project)).toEqual(['p']);
    expect(r.bySession.get('a')).toHaveLength(1);
  });

  it('a session without a cwd or related folders owns nothing', () => {
    expect(attributeStacks([sess('a')], [stack('p', '/w')]).unattributed).toHaveLength(1);
  });
});

describe('totals', () => {
  const tree: RamProcess = { pid: 1, name: 'zsh', rssKb: 10, children: [{ pid: 2, name: 'node', rssKb: 100, children: [{ pid: 3, name: 'esbuild', rssKb: 5, children: [] }] }] };
  it('sums a process with its sub-processes, own memory kept separate', () => {
    expect(processTotalKb(tree)).toBe(115);
    expect(tree.rssKb).toBe(10);
    expect(processCount([tree])).toBe(3);
  });
  it('a session is its processes plus its docker stacks, and the fixture is consistent', () => {
    const snap = ramSnapshot();
    const s = snap.sessions.find((x) => x.sessionId === 's-api')!;
    expect(sessionTotalKb(s)).toBeGreaterThan(sessionTotalKb({ ...s, stacks: [] }));
    // every fixture stack is placed exactly once
    const placed = snap.sessions.flatMap((x) => x.stacks.map((y) => y.stack.project)).concat(snap.unattributed.map((x) => x.project));
    expect(placed.sort()).toEqual(['billing', 'demo-shop', 'orders']);
    expect(snap.sessions.find((x) => x.sessionId === 's-review')!.stacks[0].via).toEqual({ kind: 'related', folder: '/work/billing' });
  });
  it('formats sizes', () => {
    expect(formatKb(512)).toBe('512 KB');
    expect(formatKb(2048)).toBe('2 MB');
    expect(formatKb(1.5 * 1024 * 1024)).toBe('1.5 GB');
  });
});

describe('sunburst', () => {
  const node = (id: string, valueKb: number, children: MapNode[] = []): MapNode => ({ id, label: id, valueKb, kind: 'process', hue: 0, children });
  it('shares the circle by value, biggest first, children inside their parent slice', () => {
    const { arcs } = layoutSunburst([node('small', 25), node('big', 75, [node('x', 50), node('y', 25)])], 2);
    const big = arcs.find((a) => a.node.id === 'big')!;
    expect(big.a0).toBe(0);
    expect(big.a1).toBeCloseTo(Math.PI * 1.5);
    const x = arcs.find((a) => a.node.id === 'x')!;
    expect(x.depth).toBe(1);
    expect(x.a0).toBeGreaterThanOrEqual(big.a0);
    expect(arcs.find((a) => a.node.id === 'y')!.a1).toBeCloseTo(big.a1);
  });
  it('stops at the ring limit, and draws slivers as tiny arcs instead of dropping them', () => {
    const { arcs } = layoutSunburst([node('a', 1000, [node('deep', 1000, [node('deeper', 1000)])]), node('dust', 1), node('zero', 0)], 2);
    expect(arcs.some((a) => a.node.id === 'deeper')).toBe(false);
    expect(arcs.some((a) => a.node.id === 'zero')).toBe(false);
    const dust = arcs.find((a) => a.node.id === 'dust')!;
    expect(dust.tiny).toBe(true);
    expect(arcs.find((a) => a.node.id === 'a')!.tiny).toBe(false);
    expect(MIN_ARC).toBeGreaterThan(0);
  });
  it('widens a sliver to a hoverable minimum around its centre, and leaves a wide arc alone', () => {
    const [d0, d1] = drawnAngles({ a0: 1, a1: 1.0001 });
    expect(d1 - d0).toBeCloseTo(MIN_DRAWN);
    expect((d0 + d1) / 2).toBeCloseTo(1.00005);
    expect(drawnAngles({ a0: 1, a1: 2 })).toEqual([1, 2]);
  });
  it('draws a full circle for a lone node and a closed path otherwise', () => {
    const { arcs } = layoutSunburst([node('only', 5)], 1);
    expect(arcs[0].a1 - arcs[0].a0).toBeCloseTo(Math.PI * 2);
    expect(arcPath(0, 0, 10, 20, arcs[0].a0, arcs[0].a1)).toContain('A');
    expect(arcPath(0, 0, 10, 20, 0, 1)).toMatch(/^M .* Z$/);
  });
  it('maps a snapshot: sessions on the inner ring, stacks next to processes, loose docker last', () => {
    const nodes = mapNodes(ramSnapshot());
    expect(nodes.at(-1)!.id).toBe('unattributed');
    const acc = nodes.find((n) => n.id === 's-api')!;
    expect(acc.children.map((c) => c.kind).sort()).toEqual(['process', 'stack']);
    expect(acc.valueKb).toBe(acc.children.reduce((n, c) => n + c.valueKb, 0));
  });
});

describe('arc text line', () => {
  it('runs clockwise, or backwards for text on the lower half, between the same points', () => {
    const fwd = arcLine(100, 100, 50, 0, 1);
    const back = arcLine(100, 100, 50, 0, 1, true);
    expect(fwd).toMatch(/^M 100\.00 50\.00 A 50 50 0 0 1 /);
    expect(back).toMatch(/ A 50 50 0 0 0 100\.00 50\.00$/);
    expect(onLowerHalf(0.1)).toBe(false);
    expect(onLowerHalf(Math.PI)).toBe(true);
    expect(onLowerHalf(Math.PI * 1.9)).toBe(false);
  });
});

describe('from measurements to the snapshot', () => {
  const info = (pid: number, ppid: number, name: string, rssKb: number) => ({ pid, ppid, name, command: name, rssKb });

  it('builds the tree from ppid links; a process whose parent is not listed is a root; biggest first', () => {
    const tree = buildProcessTree([info(1, 0, 'zsh', 10), info(2, 1, 'small', 5), info(3, 1, 'big', 500), info(4, 3, 'child', 50), info(9, 8, 'orphan', 1)]);
    expect(tree.map((p) => p.name)).toEqual(['zsh', 'orphan']);
    expect(tree[0].children.map((p) => p.name)).toEqual(['big', 'small']);
    expect(tree[0].children[0].children[0].name).toBe('child');
    expect(processTotalKb(tree[0])).toBe(565);
  });

  it('survives a process listed as its own parent', () => {
    expect(buildProcessTree([info(5, 5, 'weird', 1)]).map((p) => p.pid)).toEqual([5]);
  });

  it('groups running compose containers into stacks, per project and folder; skips stopped and standalone ones', () => {
    const c = (id: string, over: object = {}) => ({ id, name: id, state: 'running', project: 'shop', service: id, workingDir: '/w/shop', memKb: 100, ...over });
    const stacks = stacksFromContainers([
      c('web'),
      c('db'),
      c('old', { state: 'exited' }),
      c('plain', { project: undefined }),
      c('other', { workingDir: '/w/other' }),
      c('nomem', { memKb: undefined, project: 'bare', workingDir: undefined }),
    ]);
    expect(stacks.map((s) => [s.project, s.workingDir, s.containers.map((x) => x.id)])).toEqual([
      ['shop', '/w/shop', ['web', 'db']],
      ['shop', '/w/other', ['other']],
      ['bare', '', ['nomem']],
    ]);
    expect(stacks[2].containers[0].rssKb).toBe(0);
  });

  const stats = { totalKb: 1000, availableKb: 400, swapTotalKb: 800, swapFreeKb: 650, appRssKb: 50, sessions: [{ sessionId: 's1', rssKb: 300 }, { sessionId: 's2', rssKb: 0 }] };
  const sessions = [
    { id: 's1', name: 'one', cwd: '/w/shop' },
    { id: 's2', name: 'two', cwd: '/w/two', relatedFolders: ['/w/elsewhere'] },
  ];

  it('puts processes and stacks on their sessions, loose stacks aside, and carries the totals', () => {
    const snap = buildRamSnapshot({
      stats,
      sessions,
      processes: [{ sessionId: 's1', processes: [info(1, 0, 'zsh', 10), info(2, 1, 'node', 290)] }],
      containers: [
        { id: 'a', name: 'a', state: 'running', project: 'shop', service: 'web', workingDir: '/w/shop/deploy', memKb: 100 },
        { id: 'b', name: 'b', state: 'running', project: 'lost', service: 'x', workingDir: '/nowhere', memKb: 7 },
      ],
    });
    expect([snap.totalKb, snap.availableKb, snap.appRssKb]).toEqual([1000, 400, 50]);
    expect([snap.swapTotalKb, snap.swapUsedKb]).toEqual([800, 150]);
    expect(snap.sessions[0].processes[0].children[0].name).toBe('node');
    expect(snap.sessions[0].stacks.map((x) => x.stack.project)).toEqual(['shop']);
    expect(snap.sessions[1].processes).toEqual([]);
    expect(snap.unattributed.map((x) => x.project)).toEqual(['lost']);
    expect(sessionTotalKb(snap.sessions[0])).toBe(10 + 290 + 100);
  });

  it('without a process listing a session shows its total as one entry, or nothing when it is idle', () => {
    const snap = buildRamSnapshot({ stats, sessions, processes: null, containers: [] });
    expect(snap.sessions[0].processes).toMatchObject([{ name: 'processes', rssKb: 300, pid: 0, children: [] }]);
    expect(snap.sessions[1].processes).toEqual([]);
  });
});
