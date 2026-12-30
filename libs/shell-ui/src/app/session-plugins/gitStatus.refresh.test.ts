// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { bindGitBackend } from '../gitClient';
import { createPluginApi, type PluginApiDeps } from './plugin';
import { gitStatusPlugin } from './gitStatus';
import type { ShellSession } from '../../types';
import type { SessionBackend } from '@axn-term/session-backend';

const STATUS_MAIN = '## main...origin/main\n';
const STATUS_FEATURE = '## feature...origin/feature\n';

function makeBackend(): SessionBackend & { status: string; gitIds: string[] } {
  const backend = {
    status: STATUS_MAIN,
    gitIds: [] as string[],
    createSession: () => Promise.resolve(false),
    write: () => {},
    resize: () => {},
    close: () => {},
    onOutput: () => () => {},
    getCwd: () => Promise.resolve('/repo'),
    execGit: (id: string, _cwd: string, args: string[]) => {
      backend.gitIds.push(id);
      if (args.includes('rev-parse')) return Promise.resolve('/repo\n');
      if (args.includes('status')) return Promise.resolve(backend.status);
      return Promise.resolve('');
    },
  };
  return backend as unknown as SessionBackend & { status: string; gitIds: string[] };
}

function makeSession(repoBranch = 'main'): ShellSession {
  return {
    id: 's1',
    workspaceId: 'w1',
    name: 's1',
    topic: '',
    summary: '',
    tasks: [],
    progress: 0,
    output: '',
    cwd: '/repo',
    repo: {
      name: 'repo',
      branch: repoBranch,
      ahead: 0,
      behind: 0,
      dirty: false,
      untracked: 0,
      remoteBranchMissing: false,
      root: '/repo',
    },
  };
}

describe('git-status refresh on output', () => {
  let backend: ReturnType<typeof makeBackend>;
  let session: ShellSession;
  const updates: Partial<ShellSession>[] = [];

  function ctxFor(): PluginApiDeps {
    return {
      backend,
      updateSession: (_id, patch) => {
        updates.push(patch);
        session = { ...session, ...patch };
      },
      mergePluginState: () => {},
      pluginSettings: {},
      plugins: [gitStatusPlugin],
      openBrowser: () => {},
      openTab: () => {},
      openSubShell: () => undefined,
      openSession: () => {},
      pluginData: {},
      mergePluginData: () => {},
      getLiveSession: (id) => (session.id === id ? session : undefined),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    backend = makeBackend();
    bindGitBackend(backend);
    session = makeSession('main');
    updates.length = 0;
  });

  afterEach(() => {
    bindGitBackend(null);
    vi.useRealTimers();
  });

  it('patches session.repo after output settles', async () => {
    const ctx = createPluginApi(session, gitStatusPlugin, ctxFor());
    backend.status = STATUS_FEATURE; // user ran `git checkout feature`
    gitStatusPlugin.onOutput!(ctx, 'some output');
    await vi.advanceTimersByTimeAsync(2000);
    expect(updates.some((p) => p.repo?.branch === 'feature')).toBe(true);
  });

  it('routes execGit through the session pty id, not the session id', async () => {
    session = { ...session, mainPtyId: 'pty-9' };
    const ctx = createPluginApi(session, gitStatusPlugin, ctxFor());
    gitStatusPlugin.onOutput!(ctx, 'some output');
    await vi.advanceTimersByTimeAsync(2000);
    expect(backend.gitIds.length).toBeGreaterThan(0);
    expect(backend.gitIds.every((id) => id === 'pty-9')).toBe(true);
  });

  describe('in a slow repository', () => {
    let running = 0;
    let maxRunning = 0;
    let statusRuns = 0;
    let statusArgs: string[] = [];
    const ctx = () => createPluginApi(session, gitStatusPlugin, ctxFor());

    /** `git status` answers after `ms` with the state the repo had at its start. */
    function slowStatus(ms: number, answer: (out: string) => Promise<string> = (out) => Promise.resolve(out)) {
      const { execGit } = backend;
      backend.execGit = (id, cwd, args) => {
        if (!args.includes('status')) return execGit!(id, cwd, args);
        statusArgs = args;
        statusRuns += 1;
        maxRunning = Math.max(maxRunning, ++running);
        const out = backend.status;
        return new Promise<void>((r) => setTimeout(r, ms)).then(() => {
          running -= 1;
          return answer(out);
        });
      };
    }

    beforeEach(() => {
      running = maxRunning = statusRuns = 0;
    });
    afterEach(() => {
      void gitStatusPlugin.onClose!(ctx());
    });

    it('never runs two at once and still applies the final state', async () => {
      slowStatus(5000);
      for (let t = 0; t < 20_000; t += 2000) {
        gitStatusPlugin.onOutput!(ctx(), 'building');
        await vi.advanceTimersByTimeAsync(2000);
      }
      // The last command finishes while a refresh that began before it runs.
      expect({ running, maxRunning }).toEqual({ running: 1, maxRunning: 1 });
      backend.status = STATUS_FEATURE;
      gitStatusPlugin.onOutput!(ctx(), '$ git checkout feature');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(maxRunning).toBe(1);
      expect(session.repo?.branch).toBe('feature');
      const runs = statusRuns;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(statusRuns).toBe(runs);
    });

    it('counts the pause between refreshes from the end of the last one', async () => {
      slowStatus(5000);
      gitStatusPlugin.onOutput!(ctx(), 'a');
      await vi.advanceTimersByTimeAsync(5400); // 400 ms quiet + 5 s status
      expect([statusRuns, running]).toEqual([1, 0]);
      gitStatusPlugin.onOutput!(ctx(), 'b');
      await vi.advanceTimersByTimeAsync(1400);
      expect(statusRuns).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(statusRuns).toBe(2);
    });

    it('refreshes again after a failed git', async () => {
      slowStatus(5000, () => Promise.reject(new Error('index.lock')));
      gitStatusPlugin.onOutput!(ctx(), 'a');
      await vi.advanceTimersByTimeAsync(3000);
      gitStatusPlugin.onOutput!(ctx(), 'b');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(statusRuns).toBe(2);
    });

    it('gives up on a git that never answers, and ignores it if it does later', async () => {
      slowStatus(60 * 60_000);
      backend.status = '## stale\n';
      gitStatusPlugin.onOutput!(ctx(), 'a');
      await vi.advanceTimersByTimeAsync(1000);
      backend.execGit = makeBackend().execGit;
      gitStatusPlugin.onOutput!(ctx(), 'b');
      updates.length = 0;
      session = { ...session, repo: undefined };
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(session.repo).toMatchObject({ branch: 'main' });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(session.repo).toMatchObject({ branch: 'main' });
    });

    it('leaves nothing behind when the session closes during a refresh', async () => {
      slowStatus(5000);
      gitStatusPlugin.onOutput!(ctx(), 'a');
      await vi.advanceTimersByTimeAsync(1000);
      backend.status = STATUS_FEATURE;
      gitStatusPlugin.onOutput!(ctx(), 'b');
      expect(running).toBe(1);
      void gitStatusPlugin.onClose!(ctx());
      session = { ...session, repo: undefined }; // any result would now be a change
      expect(vi.getTimerCount()).toBe(1); // the fake git itself
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(statusRuns).toBe(1);
      expect(updates).toEqual([]);
    });

    it('takes no index.lock for the background status', async () => {
      slowStatus(0);
      gitStatusPlugin.onOutput!(ctx(), 'a');
      await vi.advanceTimersByTimeAsync(1000);
      // Global options only work before the subcommand.
      expect(statusArgs.indexOf('--no-optional-locks')).toBeGreaterThanOrEqual(0);
      expect(statusArgs.indexOf('--no-optional-locks')).toBeLessThan(statusArgs.indexOf('status'));
    });
  });
});
