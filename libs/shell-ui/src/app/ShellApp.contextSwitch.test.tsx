// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoutingBackend, type SessionBackend } from '@axn-term/session-backend';
import type { ShellPlatform } from '../platform';
import type { ShellSession, WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Selecting a remote in the rail hands ShellApp another backend and another
// state store; the store answers later. A session must never meet the
// backend of the other side.
let calls: string[] = [];
const backend = (name: string) =>
  ({
    ...storyBackend,
    createSession: async (id: string) => {
      calls.push(`${name} create ${id}`);
      return true;
    },
    close: (id: string) => void calls.push(`${name} close ${id}`),
  }) as unknown as SessionBackend;
const store = (ids: string[], delay: number, remote?: ShellSession['remote']): ShellPlatform['stateStore'] => ({
  ...storyPlatform.stateStore,
  load: async () => {
    await new Promise((r) => setTimeout(r, delay));
    return {
      id: 'main',
      workspaces: [{ id: 'w1', name: 'one' }],
      sessions: ids.map((id) => ({ ...storySessions[0], id, workspaceId: 'w1', editors: [], mainPtyId: undefined, remote })),
      selectedWorkspaceId: 'w1',
      selectedSessionId: ids[0],
    } as unknown as WindowState;
  },
});

let root: Root;
const show = async (
  b: SessionBackend,
  stateStore: ShellPlatform['stateStore'],
  remoteBackendFor?: (hostId: string) => SessionBackend | undefined,
) => {
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={b}
          remoteBackendFor={remoteBackendFor}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={{ ...storyPlatform, stateStore }}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  return calls.splice(0).sort();
};

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('switching to a remote and back starts and closes nothing on the other side', async () => {
  expect(await show(backend('local'), store(['a', 'b'], 0))).toEqual(['local create a', 'local create b']);
  expect(await show(backend('remote'), store(['r'], 1000))).toEqual(['remote create r']);
  expect(await show(backend('local again'), store(['a', 'b'], 1000))).toEqual([
    'local again create a',
    'local again create b',
  ]);
});

it('a new backend for the same sessions takes over at once', async () => {
  const same = store(['a'], 0);
  await show(backend('old'), same);
  expect(await show(backend('new'), same)).toEqual(['new create a']);
});

it('the terminal of a remote listens on that remote after Local and back', async () => {
  const wired = (name: string) =>
    ({
      ...backend(name),
      onOutput: (id: string) => {
        calls.push(`${name} listen ${id}`);
        return () => {};
      },
      resize: (id: string) => void calls.push(`${name} resize ${id}`),
      releasePty: (id: string) => void calls.push(`${name} release ${id}`),
    }) as unknown as SessionBackend;
  // The phone: its own shells wait behind the selected computer.
  const showComputer = (name: string) => {
    const computer = wired(name);
    const routes = new RoutingBackend(wired('phone'));
    routes.addRemote(computer);
    return show(routes, store(['r'], 50, { hostId: 'h', name: 'kado' }), () => computer);
  };

  await showComputer('computer');
  const left = await show(new RoutingBackend(wired('phone')), store(['a'], 50));
  expect(left.filter((c) => c.endsWith(' r'))).toEqual(['computer release r']);
  const back = await showComputer('computer again');
  expect(back).toContain('computer again listen r');
  expect(back.filter((c) => c.endsWith(' r') && !c.startsWith('computer again'))).toEqual([]);
});
