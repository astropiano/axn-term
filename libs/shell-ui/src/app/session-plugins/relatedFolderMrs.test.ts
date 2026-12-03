// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, ShellSession } from '../../types';
import { glabMrPlugin } from './glabMr';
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

describe('glab-mr related folders', () => {
  it('fetches each existing related folder’s branch into related[path]', async () => {
    const s = session('git@gitlab.example.com:g/own.git');
    const { ctx, updates } = ctxFor(s, async (cmd, cwd) => {
      if (/mr list/.test(cmd) && !/--merged/.test(cmd)) {
        return cwd === DOCS
          ? JSON.stringify([{ iid: 7, title: 'docs', web_url: 'https://gitlab.example.com/g/docs/-/merge_requests/7' }])
          : '[]';
      }
      if (/--merged/.test(cmd)) return '[]';
      throw new Error('no detail');
    });
    glabMrPlugin.onSessionOpen!(ctx as never);
    await settle();
    const last = updates.at(-1)!;
    expect(last.mrs).toEqual([]);
    expect(Object.keys(last.related as object)).toEqual([DOCS]);
    expect((last.related as Record<string, { mrs: Array<{ iid: number }> }>)[DOCS].mrs.map((m) => m.iid)).toEqual([7]);
    // the gone folder is never asked about
    expect(ctx.exec.mock.calls.some(([, cwd]) => cwd === GONE)).toBe(false);
  });

  it('keeps a related folder’s merged MR when no open one exists', async () => {
    const s = session('git@gitlab.example.com:g/own.git', { id: 's-merged' });
    const { ctx, updates } = ctxFor(s, async (cmd, cwd) => {
      if (/--merged/.test(cmd)) {
        return cwd === DOCS
          ? JSON.stringify([
              { iid: 810, title: 'docs', web_url: 'https://gitlab.example.com/g/docs/-/merge_requests/810', sha: 'abc', merged_at: '2026-12-03T13:12:12Z' },
            ])
          : '[]';
      }
      if (/mr list/.test(cmd)) return '[]';
      if (/merge-base --is-ancestor/.test(cmd)) return cwd === DOCS ? 'ancestor 1\nafter 0\ndirty 0\nuntracked 0' : 'ancestor 0';
      throw new Error('no detail');
    });
    glabMrPlugin.onSessionOpen!(ctx as never);
    await settle();
    const related = updates.at(-1)!.related as Record<string, { mrs: unknown[]; merged: { reference: string; url: string } | null }>;
    expect(related[DOCS].mrs).toEqual([]);
    expect(related[DOCS].merged).toMatchObject({ reference: '!810', url: 'https://gitlab.example.com/g/docs/-/merge_requests/810' });
    // the merged chip renders for the folder
    const field = glabMrPlugin.relatedFolderFields!.find((f) => f.id === 'mr')!;
    const folder = { path: DOCS, name: 'docs' };
    expect(field.tip!({ folder, folderState: related[DOCS] } as never)).toMatch(/^!810: merged/);
    expect(field.value({ folder, folderState: related[DOCS] } as never)).not.toBeNull();
  });

  it('leaves a GitHub related folder to gh-pr', async () => {
    const s = session('git@gitlab.example.com:g/own.git', {
      relatedFolderInfo: { [DOCS]: { exists: true, repo: repo(DOCS, 'feat/docs', 'git@github.com:o/docs.git') } },
    });
    const { ctx } = ctxFor(s, async () => '[]');
    glabMrPlugin.onSessionOpen!(ctx as never);
    await settle();
    expect(ctx.exec.mock.calls.some(([, cwd]) => cwd === DOCS)).toBe(false);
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
