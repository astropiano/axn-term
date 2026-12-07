// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, ShellSession } from '../../types';
import { syncSessionMrs } from './glabMr';
import { bindAppRuntime } from '../appRuntime';
import { ghPrPlugin } from './ghPr';
import { FORGE_REFRESH_SLOTS, patchChangesState, runForgeRefresh } from './forge';

/**
 * glab-mr / gh-pr fetch the MRs/PRs of each related folder's branch into
 * `pluginState.related[<path>]`, next to the session's own.
 */

const repo = (root: string, branch: string, remote: string): RepoInfo => ({
  name: root.split('/').pop()!,
  group: 'g',
  branch,
  ahead: 0,
  behind: 0,
  dirty: false,
  untracked: 0,
  remoteBranchMissing: false,
  root,
  remote,
});

const OWN = '/w/own';
const DOCS = '/w/docs';
const GONE = '/w/gone';

function session(remote: string, extra: Partial<ShellSession> = {}): ShellSession {
  return {
    id: `s-${remote}`,
    workspaceId: 'w',
    name: 's',
    topic: '',
    summary: '',
    tasks: [],
    progress: 0,
    output: '',
    repo: repo(OWN, 'feat/own', remote),
    relatedFolders: [DOCS, GONE],
    relatedFolderInfo: {
      [DOCS]: { exists: true, repo: repo(DOCS, 'feat/docs', remote) },
      [GONE]: { exists: false },
    },
    ...extra,
  };
}

function ctxFor(s: ShellSession, exec: (cmd: string, cwd?: string) => Promise<string>) {
  const updates: Record<string, unknown>[] = [];
  const ctx = {
    session: s,
    getSession: () => s,
    pluginState: undefined,
    pluginSettings: {},
    exec: vi.fn(exec),
    updatePluginState: (p: Record<string, unknown>) => updates.push(p),
  };
  return { ctx, updates };
}

const settle = async () => {
  await vi.runAllTimersAsync();
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('glab-mr: one batched lookup by branch', () => {
  const GITLAB = 'git@gitlab.example.com:g/own.git';
  const openMr = (iid: number, branch: string) => ({
    iid: String(iid), reference: `!${iid}`, title: `mr ${iid}`, webUrl: `https://gitlab.example.com/g/own/-/merge_requests/${iid}`,
    sourceBranch: branch, targetBranch: 'main', project: { fullPath: 'g/own' }, resolvableDiscussionsCount: 0, resolvedDiscussionsCount: 0,
  });
  const reply = (p0: unknown) => JSON.stringify({ data: { p0 } });

  /** A session whose plugin state really updates, so a second sync sees the first. */
  function live(id: string, remote = GITLAB, extra: Partial<ShellSession> = {}) {
    const s: ShellSession = { ...session(remote, extra), id };
    const writes: Record<string, unknown>[] = [];
    const api = {
      session: s,
      getSession: () => s,
      exec: vi.fn(async (cmd: string, cwd?: string) => runtimeExec(cmd, cwd)),
      updatePluginState: (patch: Record<string, unknown>) => {
        writes.push(patch);
        s.pluginState = { ...s.pluginState, 'glab-mr': { ...(s.pluginState?.['glab-mr'] as object), ...patch } };
      },
    };
    return { s, api, writes };
  }

  let runtimeExec: (cmd: string, cwd?: string) => Promise<string>;
  beforeEach(() => {
    vi.useRealTimers();
    runtimeExec = async () => '{}';
    bindAppRuntime({ exec: (cmd: string) => runtimeExec(cmd), statPath: async () => null, resolveSessionId: () => null } as never);
  });
  afterEach(() => bindAppRuntime(null));

  const sync = (sessions: ReturnType<typeof live>[]) =>
    syncSessionMrs({
      sessions: sessions.map((x) => x.s),
      sessionApi: (id) => sessions.find((x) => x.s.id === id)?.api as never,
    });
  const branchQueries = (x: ReturnType<typeof live>) => 0 + x.api.exec.mock.calls.length;

  it('asks once for every session’s branches and hands each its MRs, related folders included', async () => {
    const a = live('s-batch-a');
    const b = live('s-batch-b', GITLAB, { repo: repo('/w/b', 'feat/b', GITLAB), relatedFolders: [], relatedFolderInfo: {} });
    const queries: string[] = [];
    runtimeExec = async (cmd) => {
      queries.push(cmd);
      return reply({ open: { nodes: [openMr(1, 'feat/own'), openMr(7, 'feat/docs'), openMr(9, 'feat/b')] }, merged: { nodes: [] } });
    };
    await sync([a, b]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('"g/own"');
    for (const branch of ['feat/own', 'feat/docs', 'feat/b']) expect(queries[0]).toContain(JSON.stringify(branch));
    // the gone related folder is never part of it
    expect(queries[0]).not.toContain('gone');
    const stateA = a.s.pluginState!['glab-mr'] as { mrs: { iid: number }[]; related: Record<string, { mrs: { iid: number }[] }> };
    expect(stateA.mrs.map((m) => m.iid)).toEqual([1]);
    expect(stateA.related[DOCS].mrs.map((m) => m.iid)).toEqual([7]);
    expect((b.s.pluginState!['glab-mr'] as { mrs: { iid: number }[] }).mrs.map((m) => m.iid)).toEqual([9]);
    expect(branchQueries(a)).toBe(0); // the sessions themselves ran nothing
  });

  it('asks for at most two projects per query — GitLab refuses a more complex one', async () => {
    const mk = (id: string, project: string, branch: string) =>
      live(id, `git@gitlab.example.com:g/${project}.git`, { repo: repo(`/w/${id}`, branch, `git@gitlab.example.com:g/${project}.git`), relatedFolders: [], relatedFolderInfo: {} });
    const sessions = ['p1', 'p2', 'p3', 'p4', 'p5'].map((p, i) => mk(`s-many-${i}`, p, `feat/${p}`));
    const queries: string[] = [];
    runtimeExec = async (cmd) => (queries.push(cmd), reply({ open: { nodes: [] }, merged: { nodes: [] } }));
    await sync(sessions);
    expect(queries).toHaveLength(3);
    for (const q of queries) expect((q.match(/project\(fullPath/g) ?? []).length).toBeLessThanOrEqual(2);
  });

  it('splits a query GitLab still refuses for complexity, and keeps going', async () => {
    const mk = (id: string, project: string, branch: string) =>
      live(id, `git@gitlab.example.com:g/${project}.git`, { repo: repo(`/w/${id}`, branch, `git@gitlab.example.com:g/${project}.git`), relatedFolders: [], relatedFolderInfo: {} });
    const a = mk('s-split-a', 'pa', 'feat/a');
    const b = mk('s-split-b', 'pb', 'feat/b');
    runtimeExec = async (cmd) => {
      if ((cmd.match(/project\(fullPath/g) ?? []).length > 1) {
        return JSON.stringify({ errors: [{ message: 'Query has complexity of 351, which exceeds max complexity of 250' }] });
      }
      return reply({ open: { nodes: [openMr(1, cmd.includes('feat/a') ? 'feat/a' : 'feat/b')] }, merged: { nodes: [] } });
    };
    await sync([a, b]);
    expect((a.s.pluginState!['glab-mr'] as { mrs: unknown[] }).mrs).toHaveLength(1);
    expect((b.s.pluginState!['glab-mr'] as { mrs: unknown[] }).mrs).toHaveLength(1);
  });

  it('writes nothing when a later sync finds the same MRs', async () => {
    const a = live('s-noop');
    runtimeExec = async () => reply({ open: { nodes: [openMr(1, 'feat/own')] }, merged: { nodes: [] } });
    await sync([a]);
    expect(a.writes).toHaveLength(1);
    await sync([a]);
    expect(a.writes).toHaveLength(1);
  });

  it('keeps a branch’s merged MR when no open one exists and HEAD continues it', async () => {
    const a = live('s-merged', GITLAB, { relatedFolders: [], relatedFolderInfo: {} });
    runtimeExec = async () =>
      reply({
        open: { nodes: [] },
        merged: { nodes: [{ iid: '810', reference: '!810', title: 'done', webUrl: 'https://gitlab.example.com/g/own/-/merge_requests/810', sourceBranch: 'feat/own', mergedAt: '2026-12-03T13:12:12Z', diffRefs: { headSha: 'abc' } }] },
      });
    a.api.exec.mockImplementation(async (cmd: string) => (/merge-base/.test(cmd) ? 'ancestor 1\nafter 0\ndirty 0\nuntracked 0' : ''));
    await sync([a]);
    const st = a.s.pluginState!['glab-mr'] as { mrs: unknown[]; merged: { reference: string } | null };
    expect(st.mrs).toEqual([]);
    expect(st.merged?.reference).toBe('!810');
    expect(a.api.exec.mock.calls[0][1]).toBe(OWN); // probed in the checkout
  });

  it('leaves GitHub checkouts to gh-pr', async () => {
    const a = live('s-gh', 'git@github.com:o/own.git');
    const queries: string[] = [];
    runtimeExec = async (cmd) => (queries.push(cmd), '{}');
    await sync([a]);
    expect(queries).toHaveLength(0);
    expect(a.writes).toHaveLength(0);
  });

  it('keeps the previous state when the lookup fails', async () => {
    const a = live('s-fail', GITLAB, { relatedFolders: [], relatedFolderInfo: {} });
    runtimeExec = async () => reply({ open: { nodes: [openMr(1, 'feat/own')] }, merged: { nodes: [] } });
    await sync([a]);
    runtimeExec = async () => {
      throw new Error('dial tcp: i/o timeout');
    };
    await sync([a]);
    expect((a.s.pluginState!['glab-mr'] as { mrs: { iid: number }[] }).mrs.map((m) => m.iid)).toEqual([1]);
    expect(a.writes).toHaveLength(1);
  });
});

describe('gh-pr related folders', () => {
  it('fetches each existing related folder’s branch into related[path]', async () => {
    const s = session('git@github.com:o/own.git');
    const { ctx, updates } = ctxFor(s, async (cmd, cwd) => {
      if (/pr list/.test(cmd) && !/merged/.test(cmd)) {
        return cwd === DOCS
          ? JSON.stringify([{ number: 9, title: 'docs', url: 'https://github.com/o/docs/pull/9' }])
          : '[]';
      }
      if (/pr list/.test(cmd)) return '[]';
      throw new Error('no detail');
    });
    ghPrPlugin.onSessionOpen!(ctx as never);
    await settle();
    const last = updates.at(-1)!;
    expect((last.related as Record<string, { prs: Array<{ number: number }> }>)[DOCS].prs.map((p) => p.number)).toEqual([9]);
    expect(ctx.exec.mock.calls.some(([, cwd]) => cwd === GONE)).toBe(false);
  });
});

describe('bounded per-session refreshes', () => {
  it('runs at most FORGE_REFRESH_SLOTS at once, and one per key', async () => {
    vi.useRealTimers();
    let running = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const task = () =>
      new Promise<void>((resolve) => {
        running += 1;
        peak = Math.max(peak, running);
        gates.push(() => {
          running -= 1;
          resolve();
        });
      });
    const all = Array.from({ length: 8 }, (_, i) => runForgeRefresh(`k${i}`, task));
    // the same key while queued or running: no second task
    const dup = runForgeRefresh('k0', task);
    expect(dup).toBe(all[0]);
    await Promise.resolve();
    expect(running).toBe(FORGE_REFRESH_SLOTS);
    while (gates.length) {
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(all);
    expect(peak).toBe(FORGE_REFRESH_SLOTS);
  });

  it('only writes a patch that changes something', () => {
    expect(patchChangesState({ mrs: [], merged: null }, { mrs: [], merged: null })).toBe(false);
    expect(patchChangesState({ mrs: [{ iid: 1 }] }, { mrs: [] })).toBe(true);
    expect(patchChangesState({ related: {} }, undefined)).toBe(true);
  });
});
