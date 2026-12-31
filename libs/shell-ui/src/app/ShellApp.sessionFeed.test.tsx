// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import type { ShellPlatform } from '../platform';
import type { ShellSession, WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { registerSessionViewPlugin } from './session-plugins';
import type { PluginApi, SessionViewContext } from './session-plugins/plugin';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// What a session's PTY feeds into the app — text for plugins, folder and
// foreground program — driven through the whole app. All sessions looked at
// are background ones, so no mounted terminal takes part.
const ID = 'sess-3';
const PWSH = 'sess-4';

let root: Root;
let mounted = false;
const listeners = new Map<string, Set<(bytes: Uint8Array) => void>>();
let exit: ((ptyId: string) => void) | undefined;
const getCwd = vi.fn<(id: string) => Promise<string | null>>();
const getForegroundProcess = vi.fn<(id: string) => Promise<string | null>>();
const statPath = vi.fn<(id: string, base: string, path: string) => Promise<{ path: string; isDir: boolean } | null>>();
const onOutput = vi.fn<(ctx: SessionViewContext & PluginApi, text: string) => void>();
const texts = (id = ID) => onOutput.mock.calls.filter(([ctx]) => ctx.session.id === id).map(([, text]) => text);

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const emit = (id: string, text: string) =>
  act(async () => { listeners.get(id)?.forEach((cb) => cb(new TextEncoder().encode(text))); });
/** The session as plugins see it now. */
const live = async (id = ID): Promise<ShellSession> => {
  await emit(id, '.');
  await tick(60);
  return onOutput.mock.calls.filter(([ctx]) => ctx.session.id === id).at(-1)![0].getSession()!;
};
const unmount = async () => {
  if (mounted) await act(async () => root.unmount());
  mounted = false;
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  listeners.clear();
  getCwd.mockResolvedValue('/work');
  getForegroundProcess.mockResolvedValue('zsh');
  statPath.mockImplementation(async (_id, _base, path) => ({ path, isDir: true }));
  registerSessionViewPlugin({ id: 'feed-probe', title: 'probe', onOutput, processPattern: /^feedagent$/, agentInput: {} });
  const backend = {
    ...storyBackend,
    getCwd,
    getForegroundProcess,
    getDefaultShell: async () => '/bin/zsh',
    statPath,
    onSessionExit: (cb: (ptyId: string) => void) => {
      exit = cb;
      return () => {};
    },
    onOutput: (id: string, cb: (bytes: Uint8Array) => void) => {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(cb));
      return () => set.delete(cb);
    },
  } as unknown as SessionBackend;
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: {
      ...storyPlatform.stateStore,
      load: () =>
        Promise.resolve({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }, { id: 'w2', name: 'two' }],
          sessions: storySessions.map((s) => (s.id === PWSH ? { ...s, shell: 'pwsh.exe', cwd: 'C:\\start' } : s)),
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'sess-1',
        } as WindowState),
    },
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={backend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  mounted = true;
  await tick(3000);
  onOutput.mockClear();
});
afterEach(async () => {
  await unmount();
  // The headless buffers' queue outlives the app: let it run dry on this clock.
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('hands plugins one plain text per batch, with escape sequences split across chunks removed', async () => {
  await emit(ID, 'one \x1b]7;file://host/wo');
  await emit(ID, 'rk\x07two \x1b[3');
  await emit(ID, '1mred\x1b[0m');
  expect(texts()).toEqual([]);
  await tick(60);
  expect(texts()).toEqual(['one two red']);
  expect(onOutput.mock.calls.at(-1)![0].session.output).toMatch(/one two red$/);
});

it('shows output still waiting for its batch to a live session lookup', async () => {
  await emit(ID, 'first');
  await tick(60);
  await emit(ID, ' second');
  expect(onOutput.mock.calls.at(-1)![0].getSession()!.output).toMatch(/first second$/);
  expect(texts()).toEqual(['first']);
});

it('hands plugins the last output before an exit closes the session', async () => {
  await emit(ID, 'bye');
  await act(async () => exit!(ID));
  expect(texts()).toEqual(['bye']);
});

it('follows the folder of a shell and does not stack requests on a slow host', async () => {
  expect((await live()).cwd).toBe('/work');
  let answer!: (cwd: string) => void;
  getCwd.mockImplementation((id) => (id === ID ? new Promise((r) => (answer = r)) : Promise.resolve('/work')));
  const asked = () => getCwd.mock.calls.filter(([id]) => id === ID).length;
  await tick(1000);
  const before = asked();
  await tick(5000);
  expect(asked()).toBe(before);
  await act(async () => answer('/elsewhere'));
  expect((await live()).cwd).toBe('/elsewhere');
  await tick(1000);
  expect(asked()).toBeGreaterThan(before);
});

it('takes the folder of PowerShell from its title, and only when it is one', async () => {
  // The title parser runs in the headless terminal, which writes asynchronously.
  const title = async (path: string) => {
    await emit(PWSH, `\x1b]0;${path}\x07`);
    await tick(200);
  };
  expect((await live(PWSH)).cwd).toBe('C:\\start');
  await title('C:\\code');
  expect((await live(PWSH)).cwd).toBe('C:\\code');

  statPath.mockResolvedValue({ path: 'C:\\tool.exe', isDir: false });
  await title('C:\\tool.exe');
  expect((await live(PWSH)).cwd).toBe('C:\\code');

  // A slow answer for a folder already left again.
  let slow!: (stat: { path: string; isDir: boolean }) => void;
  statPath.mockImplementation((_id, _base, path) =>
    path === 'C:\\slow' ? new Promise((r) => (slow = r)) : Promise.resolve({ path, isDir: true }));
  await title('C:\\slow');
  await title('C:\\fast');
  await act(async () => slow({ path: 'C:\\slow', isDir: true }));
  expect((await live(PWSH)).cwd).toBe('C:\\fast');
});

it('tracks the foreground program, and an agent taking over its own input', async () => {
  expect(await live()).toMatchObject({ status: 'idle', process: undefined });
  getForegroundProcess.mockResolvedValue('feedagent');
  await tick(1000);
  expect(await live()).toMatchObject({ status: 'running', process: 'feedagent', agentInput: 'feed-probe' });
  getForegroundProcess.mockResolvedValue('zsh');
  await tick(1000);
  const after = await live();
  expect(after).toMatchObject({ status: 'idle' });
  expect(after.process).toBeUndefined();
  expect(after.agentInput).toBeUndefined();
});

it('stops listening and polling when the app goes away', async () => {
  await emit(ID, 'pending');
  await unmount();
  const calls = [getCwd.mock.calls.length, getForegroundProcess.mock.calls.length];
  await vi.advanceTimersByTimeAsync(5000);
  expect([getCwd.mock.calls.length, getForegroundProcess.mock.calls.length]).toEqual(calls);
  expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
  expect(texts()).toEqual([]);
});
