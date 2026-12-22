// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_LENGTH, OUTPUT_SAVE_INTERVAL_MS, useShellSessions } from './useShellSessions';
import type { ShellStateStore } from '../platform';
import type { ShellSession, WindowState } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved: WindowState = {
  id: 'w1',
  workspaces: [{ id: 'ws', name: 'workspace-1', collapsed: false }],
  sessions: [
    { id: 's1', workspaceId: 'ws', name: 'one', topic: '', summary: '', tasks: [], progress: 0, output: '' },
  ],
  selectedWorkspaceId: 'ws',
  selectedSessionId: 's1',
};

/** Store whose saves stay pending until the test settles them. */
function controlledStore() {
  const pending: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  const store: ShellStateStore = {
    load: () => Promise.resolve(saved),
    save: vi.fn(
      () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
    ),
    delete: () => Promise.resolve(),
  };
  return { store, pending };
}

let root: Root;
let hook: ReturnType<typeof useShellSessions>;
let renders = 0;

async function mount(store: ShellStateStore) {
  function Harness() {
    hook = useShellSessions('w1', store);
    renders += 1;
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Harness />));
}

/** Run the 2 s dirty flush and settle any work it starts. */
async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.useRealTimers();
});

it('keeps state dirty when a change lands while a save is in flight', async () => {
  const { store, pending } = controlledStore();
  await mount(store);
  // Initial load marks dirty → first flush; once it lands nothing is dirty.
  await tick();
  expect(store.save).toHaveBeenCalledTimes(1);
  await act(async () => pending.shift()!.resolve());
  await tick();
  expect(store.save).toHaveBeenCalledTimes(1);

  // A structural change saves eagerly; a runtime change lands mid-save.
  await act(async () => hook.renameSession('s1', 'renamed'));
  expect(store.save).toHaveBeenCalledTimes(2);
  await act(async () => hook.updateSession('s1', { status: 'running' }));
  await act(async () => pending.shift()!.resolve());

  // The in-flight save did not include the status change: still dirty.
  await tick();
  expect(store.save).toHaveBeenCalledTimes(3);
  const last = vi.mocked(store.save).mock.calls[2][1] as WindowState;
  expect(last.sessions[0].status).toBe('running');
});

it('keeps state dirty and retries when a save fails', async () => {
  const { store, pending } = controlledStore();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await mount(store);
  await tick();
  expect(store.save).toHaveBeenCalledTimes(1);
  await act(async () => pending.shift()!.reject(new DOMException('full', 'QuotaExceededError')));

  await tick();
  expect(store.save).toHaveBeenCalledTimes(2);
  await act(async () => pending.shift()!.resolve());
  await tick();
  expect(store.save).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalled();
  error.mockRestore();
});

it('does not persist plugin banners — stripped on save, stripped on load', async () => {
  const { store, pending } = controlledStore();
  await mount(store);
  await tick();
  await act(async () => pending.shift()!.resolve());

  await act(async () =>
    hook.mergePluginState('s1', 'worktrees', {
      worktree: { path: '/x' },
      banner: { level: 'warning', message: 'devin is running in the main checkout' },
    }),
  );
  await tick();

  const last = vi.mocked(store.save).mock.calls.at(-1)![1] as WindowState;
  const slice = last.sessions[0].pluginState?.worktrees as Record<string, unknown>;
  // The rest of the slice persists; the runtime banner does not.
  expect(slice.worktree).toEqual({ path: '/x' });
  expect(slice).not.toHaveProperty('banner');
  // In memory the banner stays — only the persisted copy is stripped.
  const live = hook.sessions[0].pluginState?.worktrees as Record<string, unknown>;
  expect(live.banner).toBeTruthy();
});

it('strips banners persisted by older versions on load', async () => {
  const legacy: WindowState = {
    ...saved,
    sessions: [
      {
        ...saved.sessions[0],
        pluginState: {
          worktrees: {
            worktree: { path: '/x' },
            banner: { level: 'warning', message: 'devin is running' },
          },
        },
      },
    ],
  };
  const store: ShellStateStore = {
    load: () => Promise.resolve(legacy),
    save: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  };
  await mount(store);
  const slice = hook.sessions[0].pluginState?.worktrees as Record<string, unknown>;
  expect(slice.worktree).toEqual({ path: '/x' });
  expect(slice).not.toHaveProperty('banner');
});

it('keeps a name given to addSession when the terminal reports its own title', async () => {
  const store: ShellStateStore = {
    load: () => Promise.resolve(saved),
    save: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  };
  await mount(store);
  let named = '';
  let plain = '';
  await act(async () => {
    named = hook.addSession('ws', '/repo/worktrees/repo-mr-753', '!753 fix the thing') ?? '';
    plain = hook.addSession('ws', '/tmp') ?? '';
  });
  await act(async () => {
    hook.applySessionAutoName(named, 'me@host:/repo/worktrees/repo-mr-753');
    hook.applySessionAutoName(plain, 'me@host:/tmp');
  });
  const byId = (id: string) => hook.sessions.find((s) => s.id === id)!;
  expect(byId(named).name).toBe('!753 fix the thing');
  expect(byId(named).autoName).toBe('/repo/worktrees/repo-mr-753');
  // Without a chosen name the terminal title still names the session.
  expect(byId(plain).name).toBe('/tmp');
});

describe('retained output', () => {
  /** A store that saves at once; the initial load's flush is already done. */
  async function settled(initial: WindowState = saved) {
    const save = vi.fn((_id: string, _state: WindowState) => Promise.resolve());
    await mount({
      load: () => Promise.resolve(initial),
      save: save as ShellStateStore['save'],
      delete: () => Promise.resolve(),
    });
    await tick();
    save.mockClear();
    return save;
  }
  const lastOutput = (save: Awaited<ReturnType<typeof settled>>, i = 0) =>
    save.mock.lastCall![1].sessions[i].output;

  it('neither re-renders nor saves every 2 s, but is written within the output interval', async () => {
    const save = await settled();
    const before = renders;
    for (let t = 0; t < OUTPUT_SAVE_INTERVAL_MS - 4000; t += 2000) {
      await act(async () => hook.appendSessionOutput('s1', `line ${t}\n`));
      await tick();
    }
    expect(renders).toBe(before);
    expect(save).not.toHaveBeenCalled();
    expect(hook.sessionOutput('s1')).toContain('line 0\nline 2000\n');

    await tick();
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(lastOutput(save)).toBe(hook.sessionOutput('s1'));

    // Nothing new since: no further save.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OUTPUT_SAVE_INTERVAL_MS * 2);
    });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('rides along with any other save', async () => {
    const save = await settled();
    await act(async () => hook.appendSessionOutput('s1', 'fresh'));
    await act(async () => hook.renameSession('s1', 'renamed'));
    expect(save).toHaveBeenCalledTimes(1);
    expect(lastOutput(save)).toBe('fresh');
  });

  it('survives a restart and an adoption, and stays capped', async () => {
    const save = await settled({
      ...saved,
      sessions: [{ ...saved.sessions[0], output: 'from last run' }],
    });
    expect(hook.sessionOutput('s1')).toBe('from last run');
    expect(hook.sessions[0].output).toBe('');

    await act(async () => {
      hook.adoptSession('ws', { id: 's2', name: 'two', output: 'handed over' });
      hook.appendSessionOutput('s2', ' + new');
    });
    await tick();
    expect(lastOutput(save, 1)).toBe('handed over + new');

    await act(async () => hook.appendSessionOutput('s1', 'x'.repeat(MAX_OUTPUT_LENGTH) + 'end'));
    expect(hook.sessionOutput('s1')).toHaveLength(MAX_OUTPUT_LENGTH);
    expect(hook.sessionOutput('s1').endsWith('end')).toBe(true);
  });

  it('is forgotten once its session is closed', async () => {
    await settled();
    await act(async () => {
      hook.adoptSession('ws', { id: 's2', name: 'two', output: 'secret' });
      hook.closeSession('s2');
    });
    await tick();
    expect(hook.sessionOutput('s2')).toBe('');
  });

  it('is not saved early by plugins that repeat what they already reported', async () => {
    const repo = { name: 'axn', branch: 'main', dirty: 1 } as unknown as ShellSession['repo'];
    const save = await settled({
      ...saved,
      sessions: [{ ...saved.sessions[0], repo, pluginState: { demo: { files: ['a'], attention: null } } }],
    });
    const before = hook.sessions;
    await act(async () => {
      hook.appendSessionOutput('s1', 'line');
      hook.updateSession('s1', { repo: { ...repo } as ShellSession['repo'], process: undefined });
      hook.mergePluginState('s1', 'demo', { files: ['a'], attention: null });
    });
    await tick();
    expect(hook.sessions).toBe(before);
    expect(save).not.toHaveBeenCalled();

    // A real change still goes out with the next flush.
    await act(async () => hook.mergePluginState('s1', 'demo', { files: ['a', 'b'] }));
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(hook.sessions[0].pluginState).toEqual({ demo: { files: ['a', 'b'], attention: null } });
  });
});
