// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ShellPlatform } from '@axn-term/shell-ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The Android app with one paired host selected in the rail. ShellApp is
// replaced by a probe; everything App.tsx builds for it is the real thing.
const shell = vi.hoisted(() => ({ props: [] as { backend: unknown; platform: ShellPlatform }[] }));

vi.mock('@capacitor/core', () => {
  const plugin = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => ({ remove: async () => {}, status: 200, body: '{}' })) });
  return {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
    registerPlugin: () => plugin,
  };
});
vi.mock('@axn-term/shell-ui', async (orig) => ({
  ...(await orig<typeof import('@axn-term/shell-ui')>()),
  ShellApp: (p: (typeof shell.props)[number]) => {
    shell.props.push(p);
    return null;
  },
}));

const { KeycloakContext } = await import('./KeycloakContext');
const updateToken = vi.fn(async (_minValidity?: number): Promise<string | undefined> => 'jwt');
const signedIn = { authenticated: true, token: 't1', username: 'kado', login() {}, logout() {}, cancelLogin: vi.fn(), updateToken };
let setAuth: (value: object) => void;
function Auth({ children }: { children: ReactNode }) {
  const [value, set] = useState<object>(signedIn);
  setAuth = set;
  return <KeycloakContext.Provider value={value as never}>{children}</KeycloakContext.Provider>;
}

let root: Root;
beforeEach(async () => {
  shell.props.length = 0;
  updateToken.mockClear();
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 })); // this device was removed
  localStorage.setItem('axn-term:selected-remote', 'host-1');
  localStorage.setItem('axn-term:settings', JSON.stringify({
    remoteDevice: { hostId: 'host-1', deviceId: 'dev_1', url: 'https://192.168.1.5:7684', name: 'kado', spki: 'c3BraQ' },
  }));
  const { setServerConfig } = await import('./serverConfig');
  setServerConfig({
    source: 'discovery', embedded: true, remoteOnly: false, origin: 'https://192.168.1.5:7684',
    remoteHubUrl: 'wss://192.168.1.5:7684/remote', shellWsUrl: 'wss://192.168.1.5:7684/ws',
  });
  const { default: App } = await import('./App');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(<App AuthProvider={Auth} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  vi.unstubAllGlobals();
});

const platform = () => shell.props.at(-1)!.platform;

it('tells the shell about the sign-in code, and why a sign-in ended', async () => {
  const seen: unknown[] = [];
  platform().remoteAuth!.subscribe(() => seen.push(platform().remoteAuth!.get().state));
  expect(platform().remoteAuth!.get()).toEqual({ state: 'signedIn', user: 'kado' });

  await act(async () => setAuth({ ...signedIn, authenticated: false, username: null }));
  await act(async () =>
    setAuth({
      ...signedIn, authenticated: false, username: null,
      pending: { userCode: 'ABCD-EFGH', verificationUri: 'https://srv/device', open() {} },
    }));
  expect(platform().remoteAuth!.get()).toEqual({ state: 'pending', userCode: 'ABCD-EFGH', verificationUri: 'https://srv/device' });
  platform().remoteAuth!.cancelSignIn!();
  expect(signedIn.cancelLogin).toHaveBeenCalledOnce();

  await act(async () => setAuth({ ...signedIn, authenticated: false, username: null, authError: 'revoked' }));
  expect(platform().remoteAuth!.get()).toEqual({ state: 'error', error: 'revoked', needsPairing: true });
  expect(seen).toEqual(['signedOut', 'pending', 'error']);
});

it('asks the host again when it refuses a token that is still valid', async () => {
  await vi.waitFor(() => expect(platform().remoteConsole!.get().errorKind).toBe('auth'), { timeout: 4000 });
  expect(updateToken.mock.calls.filter(([min]) => min === Infinity)).toHaveLength(1);
});

// A new store object closes the shells: see ShellStateStore.
it.each(['host-1', null])('keeps the state store and the connection through sign-in changes (selected: %s)', async (selected) => {
  if (!selected) await act(async () => platform().selectedRemote!.select(null));
  const { stateStore } = platform();
  const before = platform();
  const { backend } = shell.props.at(-1)!;
  await act(async () => setAuth({ ...signedIn, authenticated: false, username: null }));
  await act(async () => setAuth({ ...signedIn, username: 'someone' }));
  expect(platform()).not.toBe(before);
  expect(platform().stateStore).toBe(stateStore);
  expect(shell.props.at(-1)!.backend).toBe(backend);
});
