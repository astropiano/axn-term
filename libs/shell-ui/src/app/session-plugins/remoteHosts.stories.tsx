import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { dump } from 'js-yaml';
import type { RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { RemoteStatus } from '@axn-term/session-backend/remote';
import { registerShellPlatform, type ShellPlatform } from '../../platform';
import { ShellPlatformProvider } from '../../services';
import { SettingsProvider } from '../../SettingsProvider';
import type { AppSettings } from '../../themes';
import { remoteLinkPlugin } from './remoteLink';

/**
 * The Remote plugin's hosts story — the rail's shell-target box (globe +
 * Local + one entry per paired host, each spawning a session there) and
 * the full Remote view with its Hosts section, shown the way the app
 * mounts them: rail on the left, view toggled by the globe.
 */

const paired: NonNullable<AppSettings['remoteDevices']> = [
  { hostId: 'axn-fedora01', deviceId: 'dev_aaaa1111', url: 'http://192.168.1.41:7683', name: 'fedora.local' },
  { hostId: 'axn-rpi400001', deviceId: 'dev_bbbb2222', url: 'http://192.168.1.77:7683', name: 'rpi4' },
];

type Auth = ReturnType<NonNullable<ShellPlatform['remoteAuth']>['get']>;
type Publish = { state: 'idle' | 'connecting' | 'connected' | 'failed'; error?: string };
type Args = { settings: Partial<AppSettings>; auth: Auth; publish: Publish; status?: RemoteStatus; hosting?: boolean; wide?: boolean };

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function hostSnapshot(publishing: boolean): RemoteConsoleSnapshot {
  return {
    role: 'authority',
    state: publishing ? 'ready' : 'idle',
    hostName: 'fedora',
    hostDevice: 'desktop',
    ptys: publishing ? [{ id: 'local-1', name: 'zsh' }] : [],
    claims: publishing ? { 'local-1': { 'phone-1': { cols: 48, rows: 60 } } } : {},
    viewers: publishing ? { 'phone-1': { name: 'Pixel', platform: 'android' } } : {},
  };
}

function platform(opts: { auth: Auth; publish: Publish; status?: RemoteStatus; hosting?: boolean }): ShellPlatform {
  const snapshot = hostSnapshot(opts.publish.state === 'connected');
  return {
    remoteConsole: { get: () => snapshot, subscribe: () => () => {} },
    remoteAuth: {
      get: () => opts.auth,
      subscribe: () => () => {},
      signIn: async () => {},
      signOut: async () => {},
      forgetDevice: async () => {},
    },
    remoteAuthorityStatus: { get: () => opts.publish, subscribe: () => () => {} },
    remoteServer: {
      connect: async () => ({}),
      pairingLink: () => null,
      status: async () =>
        opts.status ?? { account: { sub: 's', user: 'demo' }, sessions: [], attempts: [] },
    },
    // The embedded host — a real desktop has this; it turns "This device"
    // into the ShareDeviceSection (hosting controls + paired roster).
    host: {
      status: async () => ({ state: opts.hosting === false ? 'stopped' : 'running', port: 7683, url: 'http://192.168.1.10:7683', logTail: [] }),
      start: async () => ({ state: 'running', port: 7683, logTail: [] }),
      stop: async () => ({ state: 'stopped', logTail: [] }),
      issuePairLink: async () => ({
        key: 'demo-key',
        link: 'axn-term://pair#demo',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        fingerprint: 'aa:bb:cc',
      }),
      listDevices: async () => [
        { id: 'dev_laptop1', name: 'work-laptop', createdAt: ago(9000), lastSeenAt: ago(190), expiresAt: ago(-38_000) },
        { id: 'dev_pixel01', name: 'Pixel', createdAt: ago(9000), lastSeenAt: ago(2) },
      ],
      listDeviceHistory: async () => [
        { id: 'dev_tablet1', name: 'old-tablet', createdAt: ago(90_000), lastSeenAt: ago(30_000), removedAt: ago(20_000), reason: 'revoked' },
      ],
      revokeDevice: async () => {},
    },
  } as unknown as ShellPlatform;
}

function Wrap({ settings, platform: p, children }: { settings: Partial<AppSettings>; platform: ShellPlatform; children: React.ReactNode }) {
  registerShellPlatform(p);
  const store = { load: async () => dump(settings), save: async () => {} };
  return (
    <ShellPlatformProvider platform={p}>
      <SettingsProvider configStore={store}>{children}</SettingsProvider>
    </ShellPlatformProvider>
  );
}

/** The plugin the way the app mounts it: the rail column beside the view,
 *  the globe toggling it. Host entries announce the session they'd spawn. */
function RemotePlugin({ settings, viewOpen = true, wide, ...opts }: Args & { viewOpen?: boolean }) {
  const p = platform(opts);
  const [open, setOpen] = useState(viewOpen);
  const [opened, setOpened] = useState<string | null>(null);
  const rail = remoteLinkPlugin.renderRail?.({
    viewActive: open,
    toggleView: () => setOpen((v) => !v),
    openSession: (o?: { remote?: boolean | string; name?: string }) => {
      setOpened(typeof o?.remote === 'string' ? `session on ${o.name ?? o.remote}` : 'local session');
      return 's-1';
    },
  } as never);
  return (
    <Wrap settings={settings} platform={p}>
      <div className={`flex ${wide ? 'h-[1080px] w-[980px]' : 'h-[560px] w-[640px]'} overflow-hidden rounded border border-[var(--border)] bg-[var(--bg)]`}>
        <div className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-[var(--hairline)] bg-[var(--chrome)] px-1 py-2">
          {rail}
          {opened && <div className="mt-auto text-center text-[9px] text-[var(--accent)]">{opened}</div>}
        </div>
        <div className="min-w-0 flex-1">{open ? remoteLinkPlugin.renderView?.({ openSession: () => 's-1' } as never) : null}</div>
      </div>
    </Wrap>
  );
}

/** Just the rail column — the box appears only with paired hosts. */
function RailOnly({ settings, ...opts }: Args) {
  const p = platform(opts);
  return (
    <Wrap settings={settings} platform={p}>
      <div className="flex w-[52px] flex-col items-center gap-1 rounded border border-[var(--border)] bg-[var(--chrome)] px-1 py-2">
        {remoteLinkPlugin.renderRail?.({
          viewActive: false,
          toggleView: () => {},
          openSession: () => 's-1',
        } as never)}
      </div>
    </Wrap>
  );
}

/** Phone in "work locally" mode — the platform has no host controls, no
 *  remoteConsole, no remoteServer; the view must not claim this device is
 *  a host. Renders the full Remote view at phone width. */
function PhoneLocal({ settings }: { settings: Partial<AppSettings> }) {
  const p = {
    localShell: true,
    remoteAuth: {
      get: () => ({ state: 'signedOut' as const }),
      subscribe: () => () => {},
      signIn: async () => {},
      signOut: async () => {},
    },
  } as unknown as ShellPlatform;
  return (
    <Wrap settings={settings} platform={p}>
      <div className="h-[640px] w-[390px] overflow-hidden rounded border border-[var(--border)]">
        {remoteLinkPlugin.renderView?.({} as never)}
      </div>
    </Wrap>
  );
}

const meta = { title: 'Remote/Hosts', component: RemotePlugin } satisfies Meta<typeof RemotePlugin>;
export default meta;
type Story = StoryObj<typeof meta>;

const signedIn: Args = {
  settings: {
    remoteEnabled: true,
    remoteDevices: paired,
    remoteAuthorityUrl: 'wss://192.168.1.41:18092/gw/remote',
  },
  auth: { state: 'signedIn', user: 'demo' },
  publish: { state: 'connected' },
};

/** The whole plugin with two paired hosts — globe inside the shell-target
 *  box, Hosts section listing both cards. */
export const TwoHosts: Story = { args: signedIn };

/** The full page at a desktop width: both ways in open, a phone viewing. */
export const Sharing: Story = { args: { ...signedIn, wide: true } };

/** Nothing shared, nothing paired — where everyone starts. */
export const Private: Story = {
  args: { ...signedIn, settings: { remoteEnabled: true }, publish: { state: 'idle' }, hosting: false, wide: true },
};

/** The server turned this desktop away — its reason sits on the row. */
export const PublishFailed: Story = {
  args: { ...signedIn, publish: { state: 'failed', error: 'The server does not accept this account' }, wide: true },
};

/** One paired host — box with globe, Local, and the host entry. */
export const OneHost: Story = {
  args: { ...signedIn, settings: { remoteEnabled: true, remoteDevices: [paired[0]] } },
};

/** Nothing paired — bare globe, setup view. */
export const NoHosts: Story = {
  args: {
    settings: { remoteEnabled: true },
    auth: { state: 'signedOut' },
    publish: { state: 'idle' },
  },
};

/** Rail only, two hosts. */
export const RailHosts: Story = {
  render: (args) => <RailOnly {...args} />,
  args: signedIn,
};

/** Rail only, nothing paired — bare globe. */
export const RailEmpty: Story = {
  render: (args) => <RailOnly {...args} />,
  args: { settings: { remoteEnabled: true }, auth: { state: 'signedOut' }, publish: { state: 'idle' } },
};

/** Phone local mode — no host/console/server on the platform: title is a
 *  plain "Remote" (no auto host claim), "This device" reads Local shell. */
export const PhoneLocalMode: Story = {
  render: () => <PhoneLocal settings={{}} />,
  args: signedIn,
};
