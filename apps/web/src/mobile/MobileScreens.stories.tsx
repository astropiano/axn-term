import type { Meta, StoryObj } from '@storybook/react-vite';
import { dump } from 'js-yaml';
import {
  registerShellPlatform,
  remoteLinkPlugin,
  SettingsProvider,
  ShellPlatformProvider,
  type AppSettings,
  type ShellPlatform,
} from '@axn-term/shell-ui';
import { ConnectScreen } from './ConnectScreen';

/**
 * The mobile app's screens the way a phone sees them, end to end: the
 * launch picker (local shell vs. pairing), the connect flow, and the
 * Remote panel in its two phone states — local-only and paired.
 * Everything renders at phone width.
 */

const noop = () => {};

function Phone({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative h-[740px] w-[390px] overflow-hidden rounded-lg border border-[var(--border)] [transform:translateZ(0)]">
      {children}
    </div>
  );
}

// Snapshot objects must be cached — a fresh object per get() call loops
// useSyncExternalStore (React #185), the same trap the real platform had.
const signedOutSnap = { state: 'signedOut' } as const;
const signedInSnap = { state: 'signedIn', user: 'phone' } as const;

/** Platform surface the Remote view sees in "Work on this device" mode:
 *  local PTYs only — no host controls, no console, no remoteServer. */
const localPlatform = {
  localShell: true,
  remoteAuth: {
    get: () => signedOutSnap,
    subscribe: () => () => {},
    signIn: async () => {},
    signOut: async () => {},
  },
} as unknown as ShellPlatform;

/** Paired mode: the embedded-auth seam answers signed-in, still no
 *  host/console — the phone is a client, never a host. */
const pairedPlatform = {
  localShell: true,
  remoteAuth: {
    get: () => signedInSnap,
    subscribe: () => () => {},
    signIn: async () => {},
    signOut: async () => {},
    getAccessToken: async () => 'demo-jwt',
    resolvedDeviceUrl: () => 'https://192.168.1.41:17684',
    forgetDevice: async () => {},
  },
} as unknown as ShellPlatform;

function RemoteView({ platform, settings }: { platform: ShellPlatform; settings: Partial<AppSettings> }) {
  registerShellPlatform(platform);
  const store = { load: async () => dump(settings), save: async () => {} };
  return (
    <ShellPlatformProvider platform={platform}>
      <SettingsProvider configStore={store}>
        {remoteLinkPlugin.renderView?.({ openSession: () => 's-1' } as never)}
      </SettingsProvider>
    </ShellPlatformProvider>
  );
}

const meta = { title: 'Mobile/Screens', component: Phone } satisfies Meta<typeof Phone>;
export default meta;
type Story = StoryObj<typeof meta>;

/** What the app shows on first launch — two equal ways in. */
export const Start: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <ConnectScreen onPaired={noop} onLocal={noop} native discover={async () => []} />
    </Phone>
  ),
};

/** The connect path — desktops found on the Wi-Fi, QR + address below. */
export const Connect: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <ConnectScreen
        onPaired={noop}
        onLocal={noop}
        native
        initialMode="connect"
        discover={async () => [
          { server: 'https://fedora.local:18092/gw', serverId: 'srv', desktopId: 'host-1', name: 'fedora' },
          { server: 'https://192.168.1.50:18092/gw', serverId: 'srv2', desktopId: 'host-2', name: 'studio-mac' },
        ]}
      />
    </Phone>
  ),
};

/** Remote panel after "Work on this device" — no pairing, no host
 *  capability: plain "Remote" title, "This device" reads Local shell.
 *  This must never claim the phone is a host. */
export const RemoteLocal: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteView platform={localPlatform} settings={{}} />
    </Phone>
  ),
};

/** Remote panel paired to a desktop — the host card offers "New session
 *  on fedora"; the phone itself still claims no host role. */
export const RemotePaired: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteView
        platform={pairedPlatform}
        settings={{
          remoteDevices: [
            {
              hostId: 'axn-fedora01',
              deviceId: 'dev_phone01',
              url: 'https://192.168.1.41:17684',
              name: 'fedora',
              spki: 'demo-pin',
            },
          ],
        }}
      />
    </Phone>
  ),
};
