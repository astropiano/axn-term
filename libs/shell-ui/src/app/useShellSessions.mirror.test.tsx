// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMirrorStateStore } from '../../../session-backend/src/MirrorStateStore';
import { useShellSessions } from './useShellSessions';
import type { ShellStateStore } from '../platform';
import type { WindowState } from '../types';
import '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const local: WindowState = {
  id: 'w1',
  workspaces: [{ id: 'ws', name: 'phone', collapsed: false }],
  sessions: [
    { id: 'l1', workspaceId: 'ws', name: 'one', topic: '', summary: '', tasks: [], progress: 0, output: '' },
  ],
  selectedWorkspaceId: 'ws',
  selectedSessionId: 'l1',
  pluginData: { 'axn-plugins': { git: false } },
};
const localStore: ShellStateStore = {
  load: () => Promise.resolve(local),
  save: vi.fn(() => Promise.resolve()),
  delete: () => Promise.resolve(),
};

/** The desktop's replicated model, as RemoteBackend hands it out. */
function desktop() {
  return {
    sessionId: 'desk',
    state: 'ready',
    invoke: vi.fn(() => Promise.resolve({ ok: true })),
    vm: () => ({
      ptys: [
        { id: 'p1', name: 'first', workspaceId: 'dw', status: 'running' },
        { id: 'p2', name: 'second', workspaceId: 'dw', status: 'running' },
      ],
      workspaces: [{ id: 'dw', name: 'desk' }],
      pluginStates: [{ key: 'app:axn-plugins', data: JSON.stringify({ git: true }) }],
    }),
    onChange: () => () => {},
    onStateChange: () => () => {},
  };
}

/** A mirror whose connection takes `ms` to come up. */
function mirror(session: ReturnType<typeof desktop>, ms: number): ShellStateStore {
  const ready = new Promise((r) => setTimeout(() => r(session), ms));
  return createMirrorStateStore(() => ready as never, { attachOnly: true }) as unknown as ShellStateStore;
}

let root: Root;
let hook: ReturnType<typeof useShellSessions>;
function Harness({ store }: { store: ShellStateStore }) {
  hook = useShellSessions('w1', store);
  return null;
}
const show = (store: ShellStateStore) => act(async () => root.render(<Harness store={store} />));
/** Small steps: one long act() would hold every render back until its end. */
const wait = async (ms: number) => {
  for (let t = 0; t < ms; t += 50) await act(async () => { await vi.advanceTimersByTimeAsync(50); });
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("switching to a remote does not write this device's plugin switches to the desktop", async () => {
  await show(localStore);
  await wait(3000);
  const session = desktop();
  // Something changes shortly before the 2 s flush — a running terminal
  // does that all the time — then the user picks the remote.
  await wait(800);
  await act(async () => hook.updateSession('l1', { status: 'running' }));
  await show(mirror(session, 400));
  await wait(5000);
  const pushed = session.invoke.mock.calls
    .map((c) => c as unknown as [string, unknown[]])
    .filter(([path, args]) => path === '/vm/setPluginState' && args[0] === 'app:axn-plugins')
    .map(([, args]) => args[1]);
  expect(pushed).toEqual([]);
});

it('saves what changed just before the switch to the store it belongs to', async () => {
  await show(localStore);
  await wait(3000);
  vi.mocked(localStore.save).mockClear();
  // Not saved at once, it waits for the next flush.
  await act(async () => hook.updateSession('l1', { status: 'running' }));
  await show(mirror(desktop(), 400));
  await wait(5000);
  const saved = vi.mocked(localStore.save).mock.calls.map(([, state]) => state as WindowState);
  expect(saved.at(-1)?.sessions).toMatchObject([{ id: 'l1', status: 'running' }]);
  expect(saved.every((s) => s.sessions[0].id === 'l1')).toBe(true);
});

it('does not touch the remote it leaves', async () => {
  const connect = vi.fn(() => Promise.resolve(desktop()));
  await show(createMirrorStateStore(connect as never, { attachOnly: true }) as unknown as ShellStateStore);
  await wait(3000);
  await act(async () => hook.setSelectedSessionId('p2'));
  connect.mockClear();
  await show(localStore);
  await wait(5000);
  expect(connect).not.toHaveBeenCalled();
  expect(hook.sessions.map((s) => s.id)).toEqual(['l1']);
});

it('tells when the model is the one of the selected store', async () => {
  await show(localStore);
  await wait(100);
  expect(hook.modelReady).toBe(true);
  await show(mirror(desktop(), 1200));
  expect(hook.modelReady).toBe(false);
  await wait(1000);
  // The stand-in of a mirror that is still connecting.
  expect([hook.loaded, hook.sessions.length, hook.modelReady]).toEqual([true, 0, false]);
  await wait(1000);
  expect([hook.sessions.length, hook.modelReady]).toEqual([2, true]);
  expect(hook.pluginData).toEqual({ 'axn-plugins': { git: true } });
});

it('keeps the selected terminal when the remote takes over 750 ms to connect', async () => {
  const layout = JSON.stringify({ selectedWorkspaceId: 'dw', selectedSessionId: 'p2' });
  localStorage.setItem('axn-mirror:desk', layout);
  await show(mirror(desktop(), 1200));
  await wait(5000);
  expect(hook.sessions.map((s) => s.id)).toEqual(['p1', 'p2']);
  expect(hook.selectedSessionId).toBe('p2');
  expect(hook.stateNotice).toBeNull();
});

it('a fast connect keeps the selected terminal', async () => {
  const layout = JSON.stringify({ selectedWorkspaceId: 'dw', selectedSessionId: 'p2' });
  localStorage.setItem('axn-mirror:desk', layout);
  await show(mirror(desktop(), 100));
  await wait(5000);
  expect(hook.selectedSessionId).toBe('p2');
});

it('keeps the selected terminal while the desktop publishes no sessions yet', async () => {
  const layout = JSON.stringify({ selectedWorkspaceId: 'dw', selectedSessionId: 'p2' });
  localStorage.setItem('axn-mirror:desk', layout);
  const session = desktop();
  const full = session.vm();
  let changed = () => {};
  session.vm = () => ({ ...full, ptys: [] });
  session.onChange = ((cb: () => void) => { changed = cb; return () => {}; }) as never;
  await show(mirror(session, 100));
  await wait(5000);
  expect(hook.selectedSessionId).toBe('');
  session.vm = () => full;
  changed();
  await wait(500);
  expect(hook.selectedSessionId).toBe('p2');
});

it('keeps the sessions on screen while a lost connection comes back', async () => {
  const session = desktop();
  let changed = () => {};
  session.onChange = ((cb: () => void) => { changed = cb; return () => {}; }) as never;
  let connected: Promise<unknown> = Promise.resolve(session);
  await show(createMirrorStateStore(() => connected as never, { attachOnly: true }) as unknown as ShellStateStore);
  await wait(1000);
  connected = new Promise(() => {});
  changed();
  await wait(3000);
  expect(hook.sessions.map((s) => s.id)).toEqual(['p1', 'p2']);
});

it('never saves the previous model under the new store', async () => {
  let loaded: (state: WindowState) => void = () => {};
  const other: ShellStateStore = {
    load: () => new Promise((resolve) => { loaded = resolve; }),
    save: vi.fn(() => Promise.resolve()),
    delete: () => Promise.resolve(),
  };
  await show(localStore);
  await wait(3000);
  await show(other);
  await wait(100);
  await act(async () => {
    loaded({ ...local, sessions: [{ ...local.sessions[0], id: 'other' }], selectedSessionId: 'other' });
    // Saves asked for right between the load and the render that shows it.
    for (let i = 0; i < 20; i += 1) {
      hook.updateSession('l1', { progress: i });
      void hook.saveNow();
      await Promise.resolve();
    }
  });
  await wait(3000);
  const saved = vi.mocked(other.save).mock.calls.map(([, state]) => (state as WindowState).sessions[0].id);
  expect(new Set(saved)).toEqual(new Set(['other']));
});
