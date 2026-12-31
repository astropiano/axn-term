// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { parseAnnouncement, parseConnectInput, targetAddresses, type AnnouncedDesktop } from '@axn-term/session-backend';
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

/** Opens the Remote view with one computer found on the Wi-Fi and taps it. */
async function tapFound(desktop: AnnouncedDesktop, pair: (input: string) => Promise<void>) {
  const el = await phone({ mobilePairing: { discover: async () => [desktop], pair } });
  const row = [...el.querySelectorAll('li button')].find((b) => b.textContent?.includes('fedora')) as HTMLButtonElement;
  await act(async () => row.click());
  return el;
}

it('a desktop found on the Wi-Fi is paired with all its addresses and its id', async () => {
  const desktop = parseAnnouncement(
    { v: '1', server: 'https://fedora.local:18092', alt: 'https://192.168.1.41:18092', sid: 'srv-1', did: 'desk-1', name: 'fedora' },
    '192.168.1.41',
  )!;
  const pair = vi.fn(async (_input: string) => {});
  await tapFound(desktop, pair);
  // apps/web platform.ts: pair(input) → pairWith(parseConnectInput(input)).
  const target = parseConnectInput(pair.mock.calls[0][0])!;
  expect({ tries: targetAddresses(target), serverId: target.serverId }).toEqual({
    tries: ['https://fedora.local:18092', 'https://192.168.1.41:18092'],
    serverId: 'srv-1',
  });
});

it('a computer that shares directly asks for its code', async () => {
  // apps/host Program.cs announces its plain addresses; Android forbids http.
  const host = parseAnnouncement(
    { v: '1', server: 'http://192.168.1.41:7683', alt: 'http://100.64.0.7:7683', sid: 'host-1', did: 'host-1', name: 'fedora' },
    '192.168.1.41',
  )!;
  const pair = vi.fn(async (_input: string) => {});
  const el = await tapFound(host, pair);
  expect(pair).not.toHaveBeenCalled();
  expect(el.textContent).toContain('fedora needs a pairing code');
});
