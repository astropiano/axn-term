// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A phone that shows the sessions of "kado" when the connection ends.
let root: Root;
const show = async (snap: Partial<RemoteConsoleSnapshot>, auth: ReturnType<NonNullable<ShellPlatform['remoteAuth']>['get']>) => {
  const console_: RemoteConsoleSnapshot = { role: 'viewer', state: 'idle', ptys: [], claims: {}, ...snap };
  const none = () => () => {};
  const platform: ShellPlatform = {
    ...storyPlatform,
    remoteMirroring: true,
    remoteMirrorHostId: 'host-1',
    remoteConsole: { get: () => console_, subscribe: none },
    remoteAuth: { get: () => auth, subscribe: none, signIn: async () => {}, signOut: async () => {} },
    stateStore: {
      ...storyPlatform.stateStore,
      load: async () =>
        ({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }],
          sessions: [{ ...storySessions[0], id: 'a', workspaceId: 'w1', editors: [], remote: { hostId: 'host-1', name: 'kado' } }],
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'a',
        }) as unknown as WindowState,
    },
  };
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={{ ...storyBackend }}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  return [...document.querySelectorAll('[role=status]')].map((e) => e.textContent).join('\n');
};

beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('says that the computer removed this device and offers to pair again', async () => {
  const text = await show({ errorKind: 'auth' }, { state: 'error', error: 'revoked', needsPairing: true });
  expect(text).toContain('kado is not paired');
  expect(text).toContain('That computer removed this device');
  expect(text).toContain('Pair again');
  expect(text).not.toContain('Looking for');
});

it('says why a sign-in ended', async () => {
  const text = await show({ errorKind: 'auth' }, { state: 'error', error: 'Your sign-in ended on the server.' });
  expect(text).toContain('kado refused the sign-in');
  expect(text).toContain('Your sign-in ended on the server.');
});

it('keeps looking while nothing was refused', async () => {
  expect(await show({}, { state: 'signedIn' })).toContain('Looking for kado');
});
