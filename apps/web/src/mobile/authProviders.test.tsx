// @vitest-environment happy-dom
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('@capacitor/browser', () => ({ Browser: { open: async () => {}, close: async () => {} } }));

import { KeycloakContext, type KeycloakContextValue } from '../app/KeycloakContext';
import { setServerConfig } from '../app/serverConfig';
import { DeviceAuthProvider } from './DeviceAuthProvider';
import { EmbeddedAuthProvider } from './EmbeddedAuthProvider';
import { loadSession, saveSession } from './session';

let auth: KeycloakContextValue;
const Probe = () => {
  auth = useContext(KeycloakContext) as KeycloakContextValue;
  return null;
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let root: Root;
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const oidc = () =>
  setServerConfig({
    source: 'discovery', remoteOnly: true, origin: 'https://srv',
    keycloak: { url: 'https://srv/auth', realm: 'axn', clientId: 'web' },
  });
const mountDevice = () =>
  act(async () => root.render(<DeviceAuthProvider serverId="srv"><Probe /></DeviceAuthProvider>));

it('signing out during a token refresh stays signed out', async () => {
  oidc();
  saveSession('srv', 'web', { accessToken: 'old', refreshToken: 'r1', accessExpiresAt: 0 });
  let answer!: (r: Response) => void;
  vi.stubGlobal('fetch', (url: string) =>
    url.endsWith('/token') ? new Promise<Response>((r) => (answer = r)) : Promise.resolve(json({})));
  await mountDevice(); // expired token → the start-up refresh is in flight
  await act(async () => auth.logout!());
  expect(auth.authenticated).toBe(false);
  await act(async () => answer(json({ access_token: 'new', refresh_token: 'r2', expires_in: 300 })));
  await tick(10);
  expect({ authenticated: auth.authenticated, stored: loadSession('srv', 'web') }).toEqual({ authenticated: false, stored: null });
});

it('a refresh whose answer is lost on a network switch does not unpair the phone', async () => {
  // DeviceStore.Rotate, reduced: an old token gets the same successor again
  // until that one was used, then presenting it reads as theft.
  const host = { current: 1, used: false, revoked: false };
  const rotate = (presented: string): Response => {
    const n = Number(presented.slice(1));
    if (n === host.current) Object.assign(host, { current: n + 1, used: false });
    else if (n !== host.current - 1 || host.used) host.revoked = true;
    if (host.revoked) return json({ error: 'refresh token reuse — device revoked' }, 401);
    return json({ access_token: 'jwt', refresh_token: `r${host.current}`, expires_in: 900 });
  };
  setServerConfig({ source: 'discovery', embedded: true, remoteOnly: false, origin: 'https://h:7684' });
  saveSession('host-1', 'embedded', { accessToken: 'old', refreshToken: 'r1', accessExpiresAt: 0 }, 'dev_1');
  let dropAnswer = true;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const res = rotate(new URLSearchParams(init.body as string).get('refresh_token')!);
    if (dropAnswer) throw new TypeError('Failed to fetch'); // host rotated, the Wi-Fi went away
    return res;
  });
  await act(async () => root.render(<EmbeddedAuthProvider serverId="host-1"><Probe /></EmbeddedAuthProvider>));
  await tick(1);
  dropAnswer = false; // back on a network
  for (let i = 0; i < 8; i++) {
    await tick(10_000);
    await act(async () => void (await auth.updateToken!(30)));
  }
  expect({ authenticated: auth.authenticated, error: auth.authError, revokedOnHost: host.revoked })
    .toEqual({ authenticated: true, error: null, revokedOnHost: false });
});

it('says that the host removed this device, but not after signing out', async () => {
  setServerConfig({ source: 'discovery', embedded: true, remoteOnly: false, origin: 'https://h:7684' });
  saveSession('host-1', 'embedded', { accessToken: 'old', refreshToken: 'r1', accessExpiresAt: 0 }, 'dev_1');
  let answer!: (r: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>((r) => (answer = r)));
  await act(async () => root.render(<EmbeddedAuthProvider serverId="host-1"><Probe /></EmbeddedAuthProvider>));
  await tick(1);
  await act(async () => auth.logout!());
  await act(async () => answer(json({ error: 'unknown device' }, 401)));
  await tick(1);
  expect(auth).toMatchObject({ authenticated: false, authError: null });

  await act(async () => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement('div')));
  // Still valid for a while — only a forced refresh can find out.
  saveSession('host-1', 'embedded', { accessToken: 'jwt', refreshToken: 'r1', accessExpiresAt: Date.now() + 900_000 }, 'dev_1');
  await act(async () => root.render(<EmbeddedAuthProvider serverId="host-1"><Probe /></EmbeddedAuthProvider>));
  expect(auth.authenticated).toBe(true);
  await act(async () => void auth.updateToken(Infinity));
  await act(async () => answer(json({ error: 'unknown device' }, 401)));
  await tick(1);
  expect(auth.authenticated).toBe(false);
  expect(auth.authError).toContain('pair again');
});
