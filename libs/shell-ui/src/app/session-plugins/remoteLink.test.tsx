// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { ShellPlatform } from '../../platform';
import { registerShellPlatform } from '../../platform';
import { ShellPlatformProvider } from '../../services';
import { SettingsProvider } from '../../SettingsProvider';
import { remoteLinkPlugin } from './remoteLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const VIEWER_SNAPSHOT: RemoteConsoleSnapshot = {
  role: 'viewer',
  state: 'ready',
  hostName: 'axn-term-host-1',
  hostDevice: 'desktop',
  selfViewerId: 'viewer-1',
  ptys: [],
  claims: {},
  viewers: { 'viewer-1': { name: 'This device' } },
  sessionId: 'sub-123/mac',
  authorityUrl: 'wss://hub.example:18094/remote',
};

function viewerPlatform(overrides: Partial<ShellPlatform> = {}): ShellPlatform {
  return {
    remoteConsole: {
      get: () => VIEWER_SNAPSHOT,
      subscribe: () => () => {},
    },
    ...overrides,
  } as unknown as ShellPlatform;
}

function renderView(
  platform: ShellPlatform,
  config?: string | {
    load: () => Promise<string>;
    save: (yaml: string) => Promise<void>;
  },
  ctx?: Parameters<NonNullable<typeof remoteLinkPlugin.renderView>>[0],
) {
  registerShellPlatform(platform);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const view = remoteLinkPlugin.renderView?.((ctx ?? {}) as never);
  const configStore = typeof config === 'string'
    ? { load: () => Promise.resolve(config), save: () => Promise.resolve() }
    : config;
  act(() => {
    root!.render(
      <ShellPlatformProvider platform={platform}>
        <SettingsProvider configStore={configStore}>{view}</SettingsProvider>
      </ShellPlatformProvider>,
    );
  });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  document.body.innerHTML = '';
});

it('viewer mode: renders without remoteAuth — no infinite getSnapshot loop', () => {
  // Regression: the auth fallback `() => ({ state: 'signedOut' })` returned
  // a fresh object each call — useSyncExternalStore re-rendered forever and
  // React tore down the whole app. Reproduces the phone crash.
  const el = renderView(viewerPlatform());
  expect(el.textContent).toContain('Connected to axn-term-host-1');
});

it('viewer mode: shows where it is connected to', () => {
  const el = renderView(viewerPlatform());
  expect(el.textContent).toContain('wss://hub.example:18094/remote');
  expect(el.textContent).toContain('mac'); // session id, sub-prefix stripped
  // The host config form must not render for viewers.
  expect(el.querySelector('input')).toBeNull();
});

it('viewer mode: sign-out calls the platform signOut seam', () => {
  const signOut = vi.fn();
  const el = renderView(viewerPlatform({ signOut }));
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Sign out',
  );
  expect(btn).toBeTruthy();
  act(() => btn!.click());
  expect(signOut).toHaveBeenCalledOnce();
});

it('viewer mode: no sign-out button when the platform has none', () => {
  const el = renderView(viewerPlatform());
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Sign out',
  );
  expect(btn).toBeUndefined();
});

it('host view renders the publish checklist with a this-bound status store', () => {
  // The desktop's store used `this` in get()/subscribe(); the checklist once
  // handed them to useSyncExternalStore detached and the panel crashed.
  const store = {
    snapshot: { state: 'failed' as const, error: 'Sign in to publish this desktop' },
    cbs: new Set<() => void>(),
    get() {
      return this.snapshot;
    },
    subscribe(cb: () => void) {
      this.cbs.add(cb);
      return () => this.cbs.delete(cb);
    },
  };
  const hostSnapshot: RemoteConsoleSnapshot = { ...VIEWER_SNAPSHOT, role: 'authority', state: 'idle', viewers: {} };
  const el = renderView({
    remoteConsole: {
      get: () => hostSnapshot,
      subscribe: () => () => {},
    },
    remoteAuthorityStatus: store,
  } as unknown as ShellPlatform);
  expect(el.textContent).toContain('Publishing');
  expect(el.textContent).toContain('Sign in to publish this desktop');
});

const STALE_CONFIG = [
  'remoteEnabled: true',
  "remoteAuthorityUrl: 'wss://stale.example:18095/remote'",
  "remoteAuthIssuer: 'https://stale.example:18096/auth/realms/axn-term'",
].join('\n');

const SIGNED_OUT = { state: 'signedOut' };
const IDLE_STATUS = { state: 'idle' };
const FAILED_STATUS = { state: 'failed', error: 'hub said no' };

function hostPlatform(status: (hubUrl: string) => Promise<unknown>): ShellPlatform {
  const hostSnapshot: RemoteConsoleSnapshot = { ...VIEWER_SNAPSHOT, role: 'authority', state: 'idle', viewers: {} };
  return {
    remoteConsole: { get: () => hostSnapshot, subscribe: () => () => {} },
    remoteAuthorityStatus: { get: () => IDLE_STATUS, subscribe: () => () => {} },
    remoteServer: { status, connect: vi.fn() },
    remoteAuth: {
      get: () => SIGNED_OUT,
      subscribe: () => () => {},
      signIn: vi.fn(),
      signOut: vi.fn(),
    },
  } as unknown as ShellPlatform;
}

/** The setup lives in the "Add host" modal — open it first. */
function openSetup(el: HTMLElement) {
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Add host',
  );
  expect(btn).toBeTruthy();
  act(() => btn!.click());
}

it('host view: a saved server that does not answer gates sign-in', async () => {
  // Stale saved config (dead ports from an old deployment): the Server step
  // must not show done and Sign in must stay disabled — no login against
  // nonsense.
  const status = vi.fn().mockRejectedValue(new TypeError('unreachable'));
  const el = renderView(hostPlatform(status), STALE_CONFIG);
  openSetup(el);
  await act(async () => {});
  expect(el.textContent).toContain('needs attention');
  expect(el.textContent).toContain('not answering');
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Sign in…',
  ) as HTMLButtonElement | undefined;
  expect(btn).toBeTruthy();
  expect(btn!.disabled).toBe(true);
});

it('host view: any HTTP answer (even 401) counts as reachable', async () => {
  const status = vi.fn().mockRejectedValue(Object.assign(new Error('HTTP 401'), { status: 401 }));
  const el = renderView(hostPlatform(status), STALE_CONFIG);
  openSetup(el);
  await act(async () => {});
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Sign in…',
  ) as HTMLButtonElement | undefined;
  expect(btn).toBeTruthy();
  expect(btn!.disabled).toBe(false);
});

const PAIRED_CONFIG = [
  'remoteEnabled: true',
  'remoteDevices:',
  '  - hostId: axn-AbCdEf0123456789',
  '    deviceId: dev_1234abcd',
  '    url: http://192.168.1.10:7683',
  "    name: 'workstation'",
].join('\n');

const SIGNED_IN = { state: 'signedIn', user: 'dev_1234abcd' };
const CONNECTED_STATUS = { state: 'connected' };

it('paired host: card shows the host, its state, and a forget action', async () => {
  const hostSnapshot: RemoteConsoleSnapshot = { ...VIEWER_SNAPSHOT, role: 'authority', state: 'idle', viewers: {} };
  const el = renderView(
    {
      remoteConsole: { get: () => hostSnapshot, subscribe: () => () => {} },
      remoteAuthorityStatus: { get: () => CONNECTED_STATUS, subscribe: () => () => {} },
      remoteAuth: {
        get: () => SIGNED_IN,
        subscribe: () => () => {},
        signIn: vi.fn(),
        signOut: vi.fn(),
      },
    } as unknown as ShellPlatform,
    PAIRED_CONFIG,
  );
  await act(async () => {});
  expect(el.textContent).toContain('This device');
  expect(el.textContent).toContain('Hosts');
  expect(el.textContent).toContain('workstation');
  expect(el.textContent).toContain('Connected');
  // Ids and the destructive action wait behind the row's details.
  expect(el.textContent).not.toContain('axn-AbCdEf0123456789');
  expect(forgetBtn(el)).toBeUndefined();
  openDetails(el);
  expect(el.textContent).toContain('axn-AbCdEf0123456789');
  expect(el.textContent).toContain('dev_1234abcd');
  expect(el.textContent).toContain('Publishing');
  expect(forgetBtn(el)).toBeTruthy();
});

it('paired host: Open session asks the app for a remote-bound session', async () => {
  const openSession = vi.fn(() => 'new-id');
  const hostSnapshot: RemoteConsoleSnapshot = { ...VIEWER_SNAPSHOT, role: 'authority', state: 'idle', viewers: {} };
  const el = renderView(
    {
      remoteConsole: { get: () => hostSnapshot, subscribe: () => () => {} },
      remoteAuthorityStatus: { get: () => CONNECTED_STATUS, subscribe: () => () => {} },
      remoteAuth: {
        get: () => SIGNED_IN,
        subscribe: () => () => {},
        signIn: vi.fn(),
        signOut: vi.fn(),
      },
    } as unknown as ShellPlatform,
    PAIRED_CONFIG,
    { openSession } as never,
  );
  await act(async () => {});
  const btn = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Open session',
  );
  expect(btn).toBeTruthy();
  act(() => btn!.click());
  expect(openSession).toHaveBeenCalledWith({
    remote: 'axn-AbCdEf0123456789',
    name: 'workstation',
  });
});

function pairedPlatform(overrides: Partial<ShellPlatform> = {}): ShellPlatform {
  const hostSnapshot: RemoteConsoleSnapshot = { ...VIEWER_SNAPSHOT, role: 'authority', state: 'idle', viewers: {} };
  return {
    remoteConsole: { get: () => hostSnapshot, subscribe: () => () => {} },
    remoteAuthorityStatus: { get: () => CONNECTED_STATUS, subscribe: () => () => {} },
    remoteAuth: {
      get: () => SIGNED_IN,
      subscribe: () => () => {},
      signIn: vi.fn(),
      signOut: vi.fn(),
    },
    ...overrides,
  } as unknown as ShellPlatform;
}

const forgetBtn = (el: HTMLElement) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Forget host');

function openDetails(el: HTMLElement) {
  const btn = el.querySelector<HTMLButtonElement>('button[aria-label^="Details for"]');
  expect(btn).toBeTruthy();
  act(() => btn!.click());
}

it('paired host: Forget updates settings AND calls the platform forgetDevice', async () => {
  // Regression: the forget ran only one of the two clears — either the
  // platform pairing (axn-mobile:* keys on mobile) survived while settings
  // dropped the row, or vice versa, resurrecting the card on next load.
  // updateSettings must be invoked before forgetDevice — the platform one
  // reloads the page and a later settings write would never land.
  const saved: string[] = [];
  const forgetDevice = vi.fn(async () => {});
  const el = renderView(
    pairedPlatform({
      remoteAuth: {
        get: () => SIGNED_IN,
        subscribe: () => () => {},
        signIn: vi.fn(),
        signOut: vi.fn(),
        forgetDevice,
      } as ShellPlatform['remoteAuth'],
    }),
    {
      load: () => Promise.resolve(PAIRED_CONFIG),
      save: (yaml: string) => {
        saved.push(yaml);
        return Promise.resolve();
      },
    },
  );
  await act(async () => {});
  openDetails(el);
  const btn = forgetBtn(el);
  expect(btn).toBeTruthy();
  act(() => btn!.click());
  await act(async () => {});
  expect(forgetDevice).toHaveBeenCalledWith('axn-AbCdEf0123456789');
  // The settings write landed with the forgotten host gone.
  expect(saved.at(-1)).not.toContain('axn-AbCdEf0123456789');
});

it('paired host: Forget on a platform without forgetDevice signs out', async () => {
  // Web/mobile: the pairing lives outside the settings blob (axn-mobile:*
  // keys) — sign-out is the only way to actually clear it.
  const signOut = vi.fn();
  const el = renderView(pairedPlatform({ signOut }), PAIRED_CONFIG);
  await act(async () => {});
  openDetails(el);
  act(() => forgetBtn(el)!.click());
  await act(async () => {});
  expect(signOut).toHaveBeenCalledOnce();
});

it('paired host: Forget with neither seam falls back to clearing settings', async () => {
  const saved: string[] = [];
  const el = renderView(
    pairedPlatform({
      remoteAuth: {
        get: () => SIGNED_IN,
        subscribe: () => () => {},
        signIn: vi.fn(),
        signOut: vi.fn(),
        // no forgetDevice
      } as ShellPlatform['remoteAuth'],
    }),
    {
      load: () => Promise.resolve(PAIRED_CONFIG),
      save: (yaml: string) => {
        saved.push(yaml);
        return Promise.resolve();
      },
    },
  );
  await act(async () => {});
  openDetails(el);
  act(() => forgetBtn(el)!.click());
  await act(async () => {});
  expect(saved.at(-1)).not.toContain('axn-AbCdEf0123456789');
  expect(saved.at(-1)).not.toContain('remoteDevice');
});

it('mobile pairing: an already-paired host is not offered again', async () => {
  // The desktop app AND its sidecar announce the same server; pairing is
  // already established, so neither entry belongs in the Wi-Fi list.
  const discover = vi.fn(async () => [
    { server: 'http://172.18.0.1:7683', desktopId: 'axn-AbCdEf0123456789', name: 'workstation' },
    { server: 'http://172.18.0.9:7683', desktopId: 'other-host', name: 'other' },
  ]);
  const el = renderView(
    pairedPlatform({
      mobilePairing: { discover, pair: vi.fn(async () => {}), scanCode: vi.fn(async () => null) },
    }),
    PAIRED_CONFIG,
  );
  await act(async () => {});
  await act(async () => {});
  expect(el.textContent).toContain('other');
  // The paired desktop matches by identity — never listed as a pairing offer.
  expect(el.querySelector('ul')).not.toBeNull();
  expect(el.querySelector('ul')!.textContent).not.toContain('workstation');
});

it('mobile pairing: a paired host recognized by address shows the all-paired empty state', async () => {
  // The announcement's desktopId doesn't have to match — the same pairing
  // target via a differently-spelled URL still counts as already paired
  // (host:port is the address identity; a different port IS another host).
  const discover = vi.fn(async () => [
    { server: 'http://192.168.1.10:7683/', desktopId: 'unknown-id', name: 'workstation' },
  ]);
  const el = renderView(
    pairedPlatform({
      mobilePairing: { discover, pair: vi.fn(async () => {}), scanCode: vi.fn(async () => null) },
    }),
    PAIRED_CONFIG,
  );
  await act(async () => {});
  await act(async () => {});
  expect(el.querySelector('ul')).toBeNull();
  expect(el.textContent).toContain('Every desktop found here is already paired');
});

function renderRail(
  platform: ShellPlatform,
  config: string,
  ctx: Parameters<NonNullable<typeof remoteLinkPlugin.renderRail>>[0],
) {
  registerShellPlatform(platform);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const configStore = { load: () => Promise.resolve(config), save: () => Promise.resolve() };
  const rail = remoteLinkPlugin.renderRail?.(ctx);
  act(() => {
    root!.render(
      <ShellPlatformProvider platform={platform}>
        <SettingsProvider configStore={configStore}>{rail}</SettingsProvider>
      </ShellPlatformProvider>,
    );
  });
  return host;
}

const railBtn = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

function remoteContextStore(initial: string | null = null) {
  let current = initial;
  const cbs = new Set<() => void>();
  return {
    get: () => current,
    subscribe: (cb: () => void) => {
      cbs.add(cb);
      return () => cbs.delete(cb);
    },
    select: vi.fn((hostId: string | null) => {
      current = hostId;
      for (const cb of cbs) cb();
    }),
  };
}

it('rail: tapping a host entry selects the remote context — it never spawns a session', async () => {
  // UX contract (docs/remote.md): the rail's remote box is a context
  // switcher — a tap chooses which remote's UI you're mirroring. Spawning
  // is the host card's explicit "Open session" button only. The
  // spawn-on-tap regression this guards shipped undetected because only
  // the view was unit-tested.
  const selectedRemote = remoteContextStore();
  const toggleView = vi.fn();
  const openSession = vi.fn();
  const el = renderRail(viewerPlatform({ selectedRemote }), PAIRED_CONFIG, {
    viewActive: false,
    toggleView,
    openSession,
    sessions: [],
    selectedSessionId: undefined,
  } as never);
  await act(async () => {});
  const entry = railBtn(el, 'workstation');
  expect(entry).toBeTruthy();
  act(() => entry!.click());
  expect(selectedRemote.select).toHaveBeenCalledWith('axn-AbCdEf0123456789');
  expect(toggleView).not.toHaveBeenCalled();
  expect(openSession).not.toHaveBeenCalled();
});

it('rail: Local selects the local context; the selected remote carries the accent', async () => {
  const selectedRemote = remoteContextStore('axn-AbCdEf0123456789');
  const openSession = vi.fn();
  const el = renderRail(viewerPlatform({ selectedRemote }), PAIRED_CONFIG, {
    viewActive: false,
    toggleView: vi.fn(),
    openSession,
    sessions: [],
    selectedSessionId: undefined,
  } as never);
  await act(async () => {});
  // The selected remote's entry is accented — the rail says where you are.
  expect(railBtn(el, 'workstation')?.getAttribute('aria-pressed')).toBe('true');
  expect(railBtn(el, 'Local')?.getAttribute('aria-pressed')).toBeNull();
  act(() => railBtn(el, 'Local')!.click());
  expect(selectedRemote.select).toHaveBeenCalledWith(null);
  expect(openSession).not.toHaveBeenCalled();
});

const button = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

/** A desktop with the embedded host; `state` is what the sidecar reports. */
function sharingPlatform(state: 'running' | 'stopped', overrides: Partial<ShellPlatform['host']> = {}) {
  const host = {
    status: vi.fn(async () => ({ state, url: 'http://192.168.1.10:7683', logTail: [] })),
    start: vi.fn(async () => ({ state: 'running', url: 'http://192.168.1.10:7683', logTail: [] })),
    stop: vi.fn(async () => ({ state: 'stopped', logTail: [] })),
    issuePairLink: vi.fn(async () => ({
      key: 'k',
      link: 'axn-term://pair#once',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      fingerprint: 'aa',
    })),
    listDevices: vi.fn(async () => []),
    listDeviceHistory: vi.fn(async () => []),
    revokeDevice: vi.fn(async () => {}),
    ...overrides,
  };
  const platform = pairedPlatform({
    host: host as unknown as ShellPlatform['host'],
    remoteAuthorityStatus: { get: () => IDLE_STATUS, subscribe: () => () => {} } as never,
  });
  return { host, platform };
}

it('sharing: the Direct switch starts and stops hosting, and the headline follows', async () => {
  const { host: sidecar, platform } = sharingPlatform('stopped');
  const el = renderView(platform, 'remoteEnabled: true');
  await act(async () => {});
  const direct = () => el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Direct hosting"]')!;
  expect(direct().getAttribute('aria-checked')).toBe('false');
  expect(el.textContent).toContain('This device is private');
  expect(el.querySelector('[data-host]')?.getAttribute('data-host')).toBe('off');

  await act(async () => direct().click());
  expect(sidecar.start).toHaveBeenCalledOnce();
  expect(direct().getAttribute('aria-checked')).toBe('true');
  expect(el.textContent).toContain('This device is shared');
  expect(el.querySelector('[data-host]')?.getAttribute('data-host')).toBe('running');

  await act(async () => direct().click());
  expect(sidecar.stop).toHaveBeenCalledOnce();
  expect(el.textContent).toContain('This device is private');
});

it('sharing: Pair a device shows a one-time link that can be hidden again', async () => {
  const { host: sidecar, platform } = sharingPlatform('running');
  const el = renderView(platform, 'remoteEnabled: true');
  await act(async () => {});
  expect(el.textContent).not.toContain('axn-term://pair#once');
  await act(async () => button(el, 'Pair a device')!.click());
  expect(sidecar.issuePairLink).toHaveBeenCalledOnce();
  expect(el.textContent).toContain('axn-term://pair#once');
  expect(el.textContent).toMatch(/Expires in (5:00|4:5\d)/);
  act(() => button(el, 'Hide code')!.click());
  expect(el.textContent).not.toContain('axn-term://pair#once');
});

it('sharing: every paired device is listed, those in use first, past ones under History', async () => {
  const { host: sidecar, platform } = sharingPlatform('running', {
    listDevices: vi.fn(async () => [
      { id: 'd-old', name: 'old-laptop', createdAt: minutesAgo(9000), lastSeenAt: minutesAgo(300) },
      { id: 'd-new', name: 'Pixel', createdAt: minutesAgo(9000), lastSeenAt: minutesAgo(2) },
    ]),
    listDeviceHistory: vi.fn(async () => [
      { id: 'd-gone', name: 'lost-phone', createdAt: minutesAgo(9000), lastSeenAt: minutesAgo(5000), removedAt: minutesAgo(4000), reason: 'revoked' },
    ]),
  });
  const el = renderView(platform, 'remoteEnabled: true');
  await act(async () => {});
  const text = el.textContent!;
  expect(text.indexOf('Pixel')).toBeGreaterThan(-1);
  expect(text.indexOf('Pixel')).toBeLessThan(text.indexOf('old-laptop'));
  expect(text).not.toContain('lost-phone');

  const history = el.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  act(() => history.click());
  expect(el.textContent).toContain('lost-phone');

  await act(async () => button(el, 'Revoke')!.click());
  expect(sidecar.revokeDevice).toHaveBeenCalledWith('d-new');
});

it('sharing: a failed publish shows its reason on the server row', async () => {
  const { platform } = sharingPlatform('stopped');
  const el = renderView(
    {
      ...platform,
      remoteAuthorityStatus: {
        get: () => FAILED_STATUS,
        subscribe: () => () => {},
      },
    } as unknown as ShellPlatform,
    "remoteEnabled: true\nremoteAuthorityUrl: 'wss://hub.example/remote'",
  );
  await act(async () => {});
  expect(el.querySelector('[data-publish]')?.getAttribute('data-publish')).toBe('failed');
  expect(el.querySelector('[role="alert"]')?.textContent).toBe('hub said no');
});

it('sharing: a hand-configured hub is named by its address, not called this device', async () => {
  const { platform } = sharingPlatform('running');
  const el = renderView(platform, "remoteEnabled: true\nremoteAuthorityUrl: 'wss://hub.example:18094/remote'");
  await act(async () => {});
  expect(el.textContent).toContain('hub.example:18094 relays your sessions');
});

it('mobile pairing: controls carry their labels', async () => {
  // Regression: `t` handed down as a prop is not a macro binding — the
  // labels rendered empty.
  const el = renderView({
    localShell: true,
    mobilePairing: { discover: vi.fn(async () => []), pair: vi.fn(async () => {}) },
  } as unknown as ShellPlatform);
  await act(async () => {});
  expect(button(el, 'Look again')).toBeTruthy();
  expect(el.querySelector('input[inputmode="url"]')?.getAttribute('aria-label')).toBe('Server address or pairing link');
});

const THREE_HOSTS_CONFIG = [
  'remoteEnabled: true',
  'remoteMaxRemotes: 2',
  'remoteDevices:',
  '  - hostId: host-1',
  '    deviceId: dev_1',
  '    url: http://a.example:7683',
  "    name: 'alpha'",
  '  - hostId: host-2',
  '    deviceId: dev_2',
  '    url: http://b.example:7683',
  "    name: 'bravo'",
  '  - hostId: host-3',
  '    deviceId: dev_3',
  '    url: http://c.example:7683',
  "    name: 'charlie'",
].join('\n');

it('rail: remoteMaxRemotes caps the host entries shown', async () => {
  const selectedRemote = remoteContextStore();
  const el = renderRail(viewerPlatform({ selectedRemote }), THREE_HOSTS_CONFIG, {
    viewActive: false,
    toggleView: vi.fn(),
    openSession: vi.fn(),
    sessions: [],
    selectedSessionId: undefined,
  } as never);
  await act(async () => {});
  // Cap = 2 of 3 roster entries; Local always shows.
  expect(railBtn(el, 'Local')).toBeTruthy();
  expect(railBtn(el, 'alpha')).toBeTruthy();
  expect(railBtn(el, 'bravo')).toBeTruthy();
  expect(railBtn(el, 'charlie')).toBeUndefined();
});

it('mobile pairing at cap: asked to forget a host first, then pairing retries', async () => {
  const pair = vi.fn(async () => {});
  const forgetDevice = vi.fn(async () => {});
  const el = renderView({
    localShell: true,
    mobilePairing: { pair },
    remoteAuth: {
      get: () => SIGNED_OUT,
      subscribe: () => () => {},
      signIn: vi.fn(),
      signOut: vi.fn(),
      forgetDevice,
    },
  } as unknown as ShellPlatform, [
    'remoteEnabled: true',
    'remoteMaxRemotes: 3',
    'remoteDevices:',
    '  - hostId: host-1',
    '    deviceId: dev_1',
    '    url: http://a.example:7683',
    "    name: 'alpha'",
    '  - hostId: host-2',
    '    deviceId: dev_2',
    '    url: http://b.example:7683',
    "    name: 'bravo'",
    '  - hostId: host-3',
    '    deviceId: dev_3',
    '    url: http://c.example:7683',
    "    name: 'charlie'",
  ].join('\n'));
  await act(async () => {});

  // At cap: a connect attempt doesn't reach the seam — the dialog asks
  // to remove a remote first.
  const input = el.querySelector<HTMLInputElement>('input[inputmode="url"]')!;
  act(() => {
    // Controlled input: go through the native setter so React picks it up.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'axn-term://pair#newhost',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = input.closest('form')!;
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {});
  expect(pair).not.toHaveBeenCalled();
  expect(el.textContent).toContain('Remove a remote first');

  // Forgetting one frees the slot and offers the retry.
  const forget = [...el.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === 'Forget' && b.closest('li')?.textContent?.includes('alpha'),
  );
  expect(forget).toBeTruthy();
  await act(async () => {
    forget!.click();
  });
  expect(forgetDevice).toHaveBeenCalledWith('host-1');
  await act(async () => {});
  const retry = button(el, 'Pair now');
  expect(retry).toBeTruthy();
  await act(async () => {
    retry!.click();
  });
  await act(async () => {});
  expect(pair).toHaveBeenCalledWith('axn-term://pair#newhost');
});
