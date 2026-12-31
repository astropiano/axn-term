// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { ShellPlatform } from '../../platform';
import { registerShellPlatform } from '../../platform';
import { ShellPlatformProvider } from '../../services';
import { SettingsProvider } from '../../SettingsProvider';
import { remoteLinkPlugin } from './remoteLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  localStorage.clear();
});

/** What apps/web's browserPlatform + App.tsx hand the Remote view on Android. */
async function phone(overrides: Partial<ShellPlatform>) {
  const platform = {
    localShell: true,
    signOut: () => {},
    mobilePairing: { discover: async () => [], scanCode: async () => null, pair: async () => {} },
    ...overrides,
  } as unknown as ShellPlatform;
  registerShellPlatform(platform);
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <ShellPlatformProvider platform={platform}>
        <SettingsProvider>{remoteLinkPlugin.renderView?.({} as never)}</SettingsProvider>
      </ShellPlatformProvider>,
    ),
  );
  return host;
}

describe('phone paired with a sign-in (OIDC) server, signed out', () => {
  // ShellApp's overlay says "sign in again or pair the host once more" and
  // its button opens this view.
  const signedOut = { state: 'signedOut' } as const;
  const signIn = vi.fn(async () => {});
  const remoteAuth = { get: () => signedOut, subscribe: () => () => {}, signIn, signOut: async () => {} };
  const disconnected: RemoteConsoleSnapshot = {
    role: 'viewer', state: 'closed', errorKind: 'auth', ptys: [], claims: {}, authorityUrl: 'wss://term.example/remote',
  };
  it.each([
    ['mirror configured (features.cloud=false)', { get: () => disconnected, subscribe: () => () => {} }],
    ['no mirror (features.cloud=true)', undefined],
  ])('has a way to sign in — %s', async (_name, remoteConsole) => {
    const el = await phone({ remoteAuth, remoteConsole } as never);
    const buttons = [...el.querySelectorAll('button')].map((b) => b.textContent?.trim());
    expect(buttons.filter((b) => /sign in/i.test(b ?? '')), `buttons on the page: ${buttons.join(' | ')}`).not.toEqual([]);
  });
});

it('says that the computer removed this device, and offers pairing instead of a sign-in', async () => {
  const removed = { state: 'error', error: 'revoked', needsPairing: true } as const;
  const remoteAuth = { get: () => removed, subscribe: () => () => {}, signIn: async () => {}, signOut: async () => {} };
  const el = await phone({ remoteAuth });
  expect(el.textContent).toContain('That computer removed this device');
  expect([...el.querySelectorAll('button')].filter((b) => /sign in/i.test(b.textContent ?? ''))).toEqual([]);
});

it('cancelling a sign-in keeps the pairings', async () => {
  const pending = { state: 'pending', userCode: 'ABCD-EFGH', verificationUri: 'https://srv/device' } as const;
  const signOut = vi.fn(async () => {});
  const cancelSignIn = vi.fn();
  const remoteAuth = { get: () => pending, subscribe: () => () => {}, signIn: async () => {}, signOut, cancelSignIn };
  const el = await phone({ remoteAuth });
  expect(el.textContent).toContain('ABCD-EFGH');
  await act(async () => [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel')!.click());
  expect(cancelSignIn).toHaveBeenCalledOnce();
  expect(signOut).not.toHaveBeenCalled();
});
