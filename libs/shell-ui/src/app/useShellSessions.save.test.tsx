// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTPUT_LENGTH,
  OUTPUT_SAVE_INTERVAL_MS,
  SAVE_FAILURES_BEFORE_NOTICE,
  useShellSessions,
} from './useShellSessions';
import type { ShellStateStore } from '../platform';
import type { ShellSession, WindowState } from '../types';
// Activates the source locale — the save-failure notice is a translated string.
import '../i18n';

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

it('ignores a terminal title that repeats: no render, no save', async () => {
  const save = vi.fn(() => Promise.resolve());
  await mount({ load: () => Promise.resolve(saved), save, delete: () => Promise.resolve() });
  await act(async () => hook.applySessionAutoName('s1', '~/repo'));
  await tick();
  save.mockClear();
  const [sessions, before] = [hook.sessions, renders];

  // A shell reports its title with every prompt.
  for (let i = 0; i < 10; i++) await act(async () => hook.applySessionAutoName('s1', '~/repo'));
  await tick();
  expect(hook.sessions).toBe(sessions);
  // React may call the component once more before it sees the state is the same.
  expect(renders).toBeLessThanOrEqual(before + 1);
  expect(save).not.toHaveBeenCalled();

  await act(async () => hook.applySessionAutoName('s1', '~/other'));
  expect(hook.sessions[0].name).toBe('~/other');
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

describe('a store that keeps output apart (splitOutput)', () => {
  type Save = (id: string, state: WindowState, outputs?: Record<string, string>) => Promise<void>;
  const two: WindowState = {
    ...saved,
    sessions: [
      { ...saved.sessions[0], output: 'one, from last run' },
      { ...saved.sessions[0], id: 's2', name: 'two', output: 'two, from last run' },
    ],
  };

  /** A split store that saves at once; the initial load's flush is already done. */
  async function settled(initial: WindowState = two, impl: Save = () => Promise.resolve()) {
    const save = vi.fn(impl);
    await mount({
      splitOutput: true,
      load: () => Promise.resolve(initial),
      save: save as ShellStateStore['save'],
      delete: () => Promise.resolve(),
    });
    await tick();
    return save;
  }
  const outputsOf = (save: Awaited<ReturnType<typeof settled>>, call = -1) => save.mock.calls.at(call)![2];

  it('does not write back the output it just loaded', async () => {
    const save = await settled();
    expect(hook.sessionOutput('s1')).toBe('one, from last run');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]).toHaveLength(2);
    expect(save.mock.calls[0][1].sessions.map((s) => s.output)).toEqual(['', '']);
  });

  it('sends no output with structural and runtime saves', async () => {
    const save = await settled();
    save.mockClear();
    await act(async () => {
      hook.appendSessionOutput('s1', '\nfresh');
      hook.renameSession('s1', 'renamed');
    });
    await act(async () => {
      hook.updateSession('s2', { status: 'running', progress: 40 });
      hook.mergePluginState('s2', 'demo', { step: 2 });
    });
    await tick();
    expect(save).toHaveBeenCalledTimes(2);
    for (const call of save.mock.calls) {
      expect(call).toHaveLength(2);
      expect(JSON.stringify(call[1])).not.toContain('from last run');
      expect(JSON.stringify(call[1])).not.toContain('fresh');
    }
    expect(save.mock.lastCall![1].sessions[1].progress).toBe(40);
  });

  it('writes output on the slower interval, only for the sessions that printed', async () => {
    const save = await settled();
    save.mockClear();
    await act(async () => hook.appendSessionOutput('s2', '\nmore'));
    for (let t = 0; t < OUTPUT_SAVE_INTERVAL_MS - 4000; t += 2000) await tick();
    expect(save).not.toHaveBeenCalled();
    await tick();
    await tick();
    expect(save).toHaveBeenCalledTimes(1);
    expect(outputsOf(save)).toEqual({ s2: 'two, from last run\nmore' });

    // Written: nothing more to do until a session prints again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OUTPUT_SAVE_INTERVAL_MS * 2);
    });
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => hook.appendSessionOutput('s1', '!'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OUTPUT_SAVE_INTERVAL_MS + 2000);
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(outputsOf(save)).toEqual({ s1: 'one, from last run!' });
  });

  it('writes unsaved output when the window saves before closing', async () => {
    const save = await settled();
    save.mockClear();
    await act(async () => hook.appendSessionOutput('s1', '\nlast words'));
    await act(async () => {
      await hook.saveNow();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(outputsOf(save)).toEqual({ s1: 'one, from last run\nlast words' });
    // Saved: a second close-save has no output left to write.
    await act(async () => {
      await hook.saveNow();
    });
    expect(save.mock.lastCall).toHaveLength(2);
  });

  it('writes the output of a session handed over by another window with the next save', async () => {
    const save = await settled();
    save.mockClear();
    await act(async () => {
      hook.appendSessionOutput('s1', ' (not due yet)');
      hook.adoptSession('ws', { id: 's3', name: 'three', output: 'handed over' });
      hook.renameSession('s3', 'moved in');
    });
    await tick();
    // The first save that has the session in it brings its output — the
    // window it left drops its copy as soon as the hand-over is acknowledged.
    const withSession = save.mock.calls.filter((c) => c[1].sessions.some((s) => s.id === 's3'));
    expect(withSession.length).toBeGreaterThan(0);
    expect(withSession[0][2]).toEqual({ s3: 'handed over' });
    expect(save.mock.calls.filter((c) => c[2])).toHaveLength(1);
    expect(hook.sessionOutput('s3')).toBe('handed over');
    await act(async () => hook.renameSession('s3', 'again'));
    expect(save.mock.lastCall).toHaveLength(2);
  });

  it('keeps output unsaved when its save failed, or when more arrived meanwhile', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending: { resolve: () => void; reject: (e: unknown) => void }[] = [];
    const save = await settled(
      two,
      () => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })),
    );
    await act(async () => pending.shift()!.resolve());
    save.mockClear();

    await act(async () => hook.appendSessionOutput('s1', ' a'));
    let closing: Promise<void> = Promise.resolve();
    await act(async () => {
      closing = hook.saveNow();
      closing.catch(() => {});
    });
    await act(async () => pending.shift()!.reject(new Error('disk full')));
    await expect(closing).rejects.toThrow('disk full');

    // The retry carries it again; output printed during that save stays
    // unsaved and goes out with the one after.
    await act(async () => {
      closing = hook.saveNow();
    });
    expect(outputsOf(save)).toEqual({ s1: 'one, from last run a' });
    await act(async () => hook.appendSessionOutput('s1', ' b'));
    await act(async () => pending.shift()!.resolve());
    await closing;
    await act(async () => {
      closing = hook.saveNow();
    });
    expect(outputsOf(save)).toEqual({ s1: 'one, from last run a b' });
    await act(async () => pending.shift()!.resolve());
    error.mockRestore();
  });
});

describe('saves that change nothing', () => {
  async function settled() {
    const save = vi.fn((_id: string, _state: WindowState) => Promise.resolve());
    await mount({
      load: () =>
        Promise.resolve({
          ...saved,
          sessions: [{ ...saved.sessions[0], cwd: '/repo', editors: [] }],
          pluginTabs: { notes: { editors: [], activeTab: 'a' } },
          pluginData: { notes: { open: true, list: ['a'] } },
        } as WindowState),
      save: save as ShellStateStore['save'],
      delete: () => Promise.resolve(),
    });
    await tick();
    save.mockClear();
    return save;
  }

  it('are not made for patches that repeat the current values', async () => {
    const save = await settled();
    const before = { sessions: hook.sessions, tabs: hook.pluginTabs, data: hook.pluginData, ws: hook.workspaces };
    await act(async () => {
      hook.mergePluginData('notes', { open: true, list: ['a'] });
      hook.updatePluginTabs('notes', { activeTab: 'a' });
      hook.updatePluginTabs('notes', () => null);
      hook.updatePluginTabs('notes', (set) => ({ editors: set.editors }));
      hook.updateSessionWith('s1', () => null);
      hook.updateSessionWith('s1', (s) => ({ editors: s.editors }));
      hook.updateSessionWith('missing', () => ({ name: 'x' }));
      hook.updateSession('s1', { cwd: '/repo' });
      hook.updateWorkspace('ws', { name: 'workspace-1' });
      hook.moveWorkspace('ws', -1);
      hook.reorderWorkspace('ws', 0);
      hook.deleteWorkspace('ws');
    });
    await tick();
    expect(save).not.toHaveBeenCalled();
    expect(hook.sessions).toBe(before.sessions);
    expect(hook.pluginTabs).toBe(before.tabs);
    expect(hook.pluginData).toBe(before.data);
    expect(hook.workspaces).toBe(before.ws);
  });

  it('are still made at once for patches that change something', async () => {
    const save = await settled();
    await act(async () => hook.mergePluginData('notes', { open: false }));
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => hook.updatePluginTabs('notes', { activeTab: 'b' }));
    expect(save).toHaveBeenCalledTimes(2);
    await act(async () => hook.updatePluginTabs('fresh', () => ({ activeTab: 'x' })));
    expect(save).toHaveBeenCalledTimes(3);
    await act(async () => hook.updateSessionWith('s1', () => ({ activeTab: 'editor' })));
    expect(save).toHaveBeenCalledTimes(4);
    await act(async () => hook.updateSession('s1', { cwd: '/elsewhere' }));
    expect(save).toHaveBeenCalledTimes(5);
    await act(async () => hook.updateWorkspace('ws', { name: 'api' }));
    expect(save).toHaveBeenCalledTimes(6);
    const last = save.mock.lastCall![1];
    expect(last.pluginData).toEqual({ notes: { open: false, list: ['a'] } });
    expect(last.pluginTabs).toEqual({
      notes: { editors: [], activeTab: 'b' },
      fresh: { editors: [], activeTab: 'x' },
    });
    expect(last.sessions[0]).toMatchObject({ activeTab: 'editor', cwd: '/elsewhere' });
    expect(last.workspaces[0].name).toBe('api');
  });
});

describe('queued saves', () => {
  it('collapse into one further write with the latest state', async () => {
    const { store, pending } = controlledStore();
    await mount(store);
    await tick();
    await act(async () => pending.shift()!.resolve());
    vi.mocked(store.save).mockClear();

    // One save under way, four more asked for behind it.
    await act(async () => hook.renameSession('s1', 'first'));
    expect(store.save).toHaveBeenCalledTimes(1);
    const settledOrder: string[] = [];
    let closing: Promise<void> = Promise.resolve();
    await act(async () => {
      hook.renameSession('s1', 'second');
      hook.addWorkspace('extra');
      hook.renameSession('s1', 'third');
      closing = hook.saveNow().then(() => void settledOrder.push('closing'));
    });
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(settledOrder).toEqual([]);

    // The first write lands: exactly one more starts, with everything.
    await act(async () => pending.shift()!.resolve());
    expect(store.save).toHaveBeenCalledTimes(2);
    const second = vi.mocked(store.save).mock.calls[1][1] as WindowState;
    expect(second.sessions[0].name).toBe('third');
    expect(second.workspaces.map((w) => w.name)).toEqual(['workspace-1', 'extra']);
    // A caller waiting to destroy the window is held until that write is done.
    expect(settledOrder).toEqual([]);
    await act(async () => pending.shift()!.resolve());
    await closing;
    expect(settledOrder).toEqual(['closing']);

    await tick();
    expect(store.save).toHaveBeenCalledTimes(2);
    expect(pending).toHaveLength(0);
  });

  it('share one write when asked for in the same tick', async () => {
    const { store, pending } = controlledStore();
    await mount(store);
    await tick();
    await act(async () => pending.shift()!.resolve());
    vi.mocked(store.save).mockClear();

    let all: Promise<void[]> = Promise.resolve([]);
    await act(async () => {
      all = Promise.all([hook.saveNow(), hook.saveNow(), hook.saveNow()]);
    });
    expect(store.save).toHaveBeenCalledTimes(1);
    await act(async () => pending.shift()!.resolve());
    await all;
    await tick();
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  it('still run after a failed write, and reject only the callers of the failed one', async () => {
    const { store, pending } = controlledStore();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount(store);
    await tick();
    await act(async () => pending.shift()!.resolve());
    vi.mocked(store.save).mockClear();

    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    await act(async () => {
      first = hook.saveNow();
      first.catch(() => {});
    });
    await act(async () => {
      second = hook.saveNow();
    });
    await act(async () => pending.shift()!.reject(new Error('disk full')));
    await expect(first).rejects.toThrow('disk full');
    expect(store.save).toHaveBeenCalledTimes(2);
    await act(async () => pending.shift()!.resolve());
    await expect(second).resolves.toBeUndefined();
    error.mockRestore();
  });
});

describe('failed saves', () => {
  it('are logged, shown after three in a row, and the notice goes once a save works', async () => {
    const { store, pending } = controlledStore();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    await mount(store);
    const failNext = async () => {
      await tick();
      await act(async () => pending.shift()!.reject(new Error('No space left on device')));
    };

    await failNext();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('[shell] saving the window state failed (1 in a row)');
    expect(error.mock.calls[0][0]).toContain('No space left on device');
    expect(hook.stateNotice).toBeNull();
    await failNext();
    expect(hook.stateNotice).toBeNull();
    await failNext();
    expect(SAVE_FAILURES_BEFORE_NOTICE).toBe(3);
    expect(hook.stateNotice).toContain('could not be saved');
    expect(error).toHaveBeenCalledTimes(3);

    // Still failing: the notice stays, the log is not flooded.
    await failNext();
    await failNext();
    expect(hook.stateNotice).toContain('could not be saved');
    expect(error).toHaveBeenCalledTimes(3);

    // The retry that works clears it.
    await tick();
    await act(async () => pending.shift()!.resolve());
    expect(hook.stateNotice).toBeNull();
    expect(debug.mock.calls.some((c) => String(c[0]).includes('saved again after 5 failed saves'))).toBe(true);

    // A single later failure does not bring it back.
    await act(async () => hook.renameSession('s1', 'x'));
    await act(async () => pending.shift()!.reject(new Error('blip')));
    expect(hook.stateNotice).toBeNull();
    await tick();
    await act(async () => pending.shift()!.resolve());
    error.mockRestore();
    debug.mockRestore();
  });

  it('can be dismissed without hiding the backup notice behind it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending: { reject: (e: unknown) => void }[] = [];
    await mount({
      load: () => Promise.resolve({ ...saved, restoredFromBackup: true } as WindowState),
      save: () => new Promise<void>((_resolve, reject) => pending.push({ reject })),
      delete: () => Promise.resolve(),
    });
    expect(hook.stateNotice).toContain('restored from a backup');
    for (let i = 0; i < SAVE_FAILURES_BEFORE_NOTICE; i += 1) {
      await tick();
      await act(async () => pending.shift()!.reject(new Error('full')));
    }
    expect(hook.stateNotice).toContain('could not be saved');
    await act(async () => hook.dismissStateNotice());
    expect(hook.stateNotice).toContain('restored from a backup');
    error.mockRestore();
  });
});

describe('a saved state that cannot be read', () => {
  const unreadable = () => {
    const { store } = controlledStore();
    const load = vi.fn<ShellStateStore['load']>(() => Promise.reject('Too many open files (os error 24)'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return { store: { ...store, load }, load };
  };

  it('is never written over, and loads on a retry', async () => {
    const { store, load } = unreadable();
    await mount(store);
    expect(hook.loaded).toBe(false);
    expect(hook.loadError).toContain('Too many open files');
    expect(hook.sessions).toEqual([]);
    // Closing or reloading the window saves as well.
    await act(async () => hook.saveNow());
    await tick();
    expect(store.save).not.toHaveBeenCalled();

    load.mockResolvedValue(saved);
    await act(async () => hook.retryLoad());
    expect(hook.loadError).toBeNull();
    expect(hook.loaded).toBe(true);
    expect(hook.sessions.map((s) => s.name)).toEqual(['one']);
  });

  it('is replaced once the user chooses a new window', async () => {
    const { store } = unreadable();
    await mount(store);
    await act(async () => hook.startFresh());
    expect(hook.loaded).toBe(true);
    expect(hook.sessions).toHaveLength(1);
    expect(store.save).toHaveBeenCalledTimes(1);
  });

  it('keeps a mirror waiting for its remote', async () => {
    const { store } = unreadable();
    await mount({ ...store, attachOnly: true });
    expect(hook.loadError).toBeNull();
    expect(hook.loaded).toBe(true);
    expect(hook.sessions).toEqual([]);
    expect(hook.stateNotice).toContain('Waiting for remote sessions');
  });

  it('is not what a first start looks like', async () => {
    const { store, load } = unreadable();
    load.mockResolvedValue(null);
    await mount(store);
    expect(hook.loadError).toBeNull();
    expect(hook.sessions).toHaveLength(1);
    expect(store.save).toHaveBeenCalledTimes(1);
  });
});
