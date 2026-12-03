// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, ShellSession } from '../../types';
import { glabMrPlugin } from './glabMr';
import { ghPrPlugin } from './ghPr';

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
