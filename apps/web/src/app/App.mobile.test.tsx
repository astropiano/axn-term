// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The Android app with one paired host selected in the rail. ShellApp is
// replaced by a probe; everything App.tsx builds for it is the real thing.
const shell = vi.hoisted(() => ({ props: [] as { backend: unknown; platform: unknown; fileReader: (id?: string) => unknown }[] }));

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
const auth = { authenticated: true, token: 't1', username: 'kado', login() {}, logout() {}, updateToken: async () => 'jwt' };
const Auth = ({ children }: { children: ReactNode }) => (
  <KeycloakContext.Provider value={auth as never}>{children}</KeycloakContext.Provider>
);

let root: Root;
beforeEach(async () => {
  shell.props.length = 0;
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
});

it('offers the host file and process features while a remote is selected', async () => {
  const { backend, fileReader } = shell.props.at(-1)! as { backend: SessionBackend; fileReader: (id?: string) => unknown };
  const missing = (['readFile', 'writeFile', 'listDir', 'statPath', 'getCwd', 'execGit', 'readBytes', 'getForegroundProcess'] as const)
    .filter((k) => !backend[k]);
  expect({ missing, fileReader: typeof fileReader('mirrored-session') }).toEqual({ missing: [], fileReader: 'object' });
});
