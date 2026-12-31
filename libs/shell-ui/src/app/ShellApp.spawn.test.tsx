// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import type { ShellPlatform } from '../platform';
import type { ShellSession, WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let saved: WindowState | undefined;
type SpawnOpts = { sandboxContainer?: string };
const createSession = vi.fn(async (_id: string, _opts: SpawnOpts) => true);
const createSubshell = vi.fn(async (_id: string, _opts: SpawnOpts) => {});
const containers = (spawn: typeof createSession | typeof createSubshell) =>
  Object.fromEntries(spawn.mock.calls.map(([id, opts]) => [id, opts.sandboxContainer]));
const stamps = () => Object.fromEntries(saved!.sessions.map((s) => [s.id, s.sandboxContainer]));

async function boot(sessions: ShellSession[]) {
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: {
      ...storyPlatform.stateStore,
      load: async () =>
        ({
          id: 'main',
          workspaces: [
            { id: 'w1', name: 'sandboxed', sandbox: { container: 'jail' } },
            { id: 'w2', name: 'open' },
          ],
          sessions,
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'sess-1',
        }) as WindowState,
      save: async (_id: string, state: WindowState) => {
        saved = structuredClone(state);
      },
    },
  };
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={{ ...storyBackend, createSession, createSubshell } as unknown as SessionBackend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  saved = undefined;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const [shown, background, other] = storySessions;

it('starts every session in its sandbox container, the one on screen too', async () => {
  await boot([
    { ...shown, editors: [{ id: 'sub-1', path: '', kind: 'shell' }], activeTab: 'sub-1' },
    background,
    { ...storySessions[3], sandboxContainer: 'earlier' },
    other,
  ]);
  const expected = { 'sess-1': 'jail', 'sess-2': 'jail', 'sess-3': undefined, 'sess-4': 'earlier' };
  expect(containers(createSession)).toEqual(expected);
  expect(containers(createSubshell)).toEqual({ 'sub-1': 'jail' });
  expect(stamps()).toEqual(expected);
});

it('does not record a container for a shell that was already running', async () => {
  createSession.mockResolvedValue(false);
  await boot([shown, background]);
  expect(containers(createSession)['sess-1']).toBe('jail');
  expect(stamps()).toEqual({ 'sess-1': undefined, 'sess-2': undefined });
});
