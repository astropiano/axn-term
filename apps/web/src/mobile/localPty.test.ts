import { expect, it, vi } from 'vitest';
import { LocalPtyBackend } from './localPty';

type Listener = (e: { id: string; data: string; code: number }) => void;

function setup(ids: string[] = []) {
  const listeners: Record<string, Listener> = {};
  const starts: ((r: { spawned: boolean }) => void)[] = [];
  const plugin = {
    addListener: async (event: string, cb: Listener) => {
      listeners[event] = cb;
      return { remove: async () => {} };
    },
    start: vi.fn(() => new Promise<{ spawned: boolean }>((resolve) => starts.push(resolve))),
    kill: vi.fn(async () => {}),
    list: async () => ({ ids }),
  };
  const backend = new LocalPtyBackend(plugin as never);
  return {
    backend,
    plugin,
    starts,
    data: (id: string, text: string) => listeners.data({ id, data: btoa(text), code: 0 }),
    exit: (id: string, code = 0) => listeners.exit({ id, data: '', code }),
  };
}
const size = { cols: 80, rows: 24 };
const settled = () => new Promise((r) => setTimeout(r, 0));

it('tells an attached PTY from a new one', async () => {
  const { backend, starts } = setup();
  const attached = backend.createSession('s', size);
  await settled();
  starts[0]({ spawned: false });
  expect(await attached).toBe(false);
});

it('keeps the end of an older PTY away from the one being started', async () => {
  const { backend, starts, data, exit } = setup();
  const exits: string[] = [];
  let shown = '';
  backend.onSessionExit((id) => exits.push(id));
  backend.onOutput('s', (d) => { shown += new TextDecoder().decode(d); });

  backend.close('s');
  const started = backend.createSession('s', size);
  await settled();
  data('s', 'old');
  exit('s', 129);
  starts[0]({ spawned: true });
  await started;
  data('s', 'new');
  expect(shown).toBe('new');
  expect(exits).toEqual([]);
  exit('s');
  expect(exits).toEqual(['s']);
});

it('shows the output of a sub-shell run again in the same view', async () => {
  const { backend, starts, data, exit } = setup();
  let shown = '';
  backend.onOutput('tab', (d) => { shown += new TextDecoder().decode(d); });
  for (const run of ['first ', 'second']) {
    const started = backend.createSubshell('tab', { ...size, parentId: 's', command: 'ls' });
    await settled();
    starts.shift()!({ spawned: true });
    await started;
    data('tab', run);
    exit('tab');
  }
  expect(shown).toBe('first second');
});

it('ends left-over shells once, and keeps main shells and sub-shell tabs', async () => {
  const { backend, plugin } = setup(['a', 'promoted', 'tab', 'gone']);
  const state = {
    sessions: [
      { id: 'a' },
      { id: 'b', mainPtyId: 'promoted', editors: [{ id: 'tab', kind: 'shell' }, { id: 'gone', kind: 'editor' }] },
    ],
  };
  const store = backend.reclaimOnLoad({ load: async () => state, save: async () => {} } as never);
  expect(await store.load('main')).toBe(state);
  await store.load('main');
  expect(plugin.kill.mock.calls).toEqual([[{ id: 'gone' }]]);
});

it('closes a session whose shell ended while a remote was shown', async () => {
  const { backend, starts, exit } = setup();
  const state = { sessions: [{ id: 'a' }, { id: 'b', mainPtyId: 'promoted' }, { id: 'c' }], selectedSessionId: 'a' };
  const store = backend.reclaimOnLoad({ load: async () => state, save: async () => {} } as never);
  await settled();
  expect(await store.load('main')).toBe(state);
  exit('a');
  exit('promoted');
  expect(await store.load('main')).toEqual({ ...state, sessions: [{ id: 'c' }] });
  // Started again under the same id: alive, so it stays.
  void backend.createSession('a', size);
  await settled();
  starts[0]({ spawned: true });
  expect(await store.load('main')).toEqual({ ...state, sessions: [{ id: 'a' }, { id: 'c' }] });
});
