import type { Meta, StoryObj } from '@storybook/react-vite';
import { dump } from 'js-yaml';
import type { RemoteConsoleSnapshot } from '@axn-term/session-backend';
import {
  registerShellPlatform,
  remoteLinkPlugin,
  SettingsProvider,
  ShellPlatformProvider,
  type AppSettings,
  type ShellPlatform,
} from '@axn-term/shell-ui';

/**
 * The mobile app's screens the way a phone sees them, end to end: the
 * Remote panel in its phone states — unpaired (with the in-plugin
 * pairing flow: Wi-Fi discovery, QR scan, address), paired, and the
 * rail's per-remote marks. Everything renders at phone width.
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

/** Unpaired + mobile pairing capability: the Hosts section carries the
 *  pairing flow in-panel — discovered desktops, QR scan, address field. */
export const RemotePairing: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteView
        platform={{
          ...localPlatform,
          mobilePairing: {
            discover: async () => [
              { server: 'https://fedora.local:18092/gw', serverId: 'srv', desktopId: 'host-1', name: 'fedora' },
              { server: 'https://192.168.1.50:18092/gw', serverId: 'srv2', desktopId: 'host-2', name: 'studio-mac' },
            ],
            scanCode: async () => 'axn-term://pair#demo',
            pair: async () => {},
          },
        } as ShellPlatform}
        settings={{}}
      />
    </Phone>
  ),
};

/** Same pairing section with nothing found on the Wi-Fi — the QR button
 *  becomes the primary action. */
export const RemotePairingEmpty: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteView
        platform={{
          ...localPlatform,
          mobilePairing: {
            discover: async () => [],
            scanCode: async () => null,
            pair: async () => {},
          },
        } as ShellPlatform}
        settings={{}}
      />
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

// ---- Rail: the per-remote marks (attention count / ✕ down) ------------

const AUTH_URL = 'https://192.168.1.41:17684/remote';

function consoleFor(over: Partial<RemoteConsoleSnapshot>) {
  const snap: RemoteConsoleSnapshot = {
    role: 'viewer',
    state: 'ready',
    authorityUrl: AUTH_URL,
    hostName: 'fedora',
    ptys: [],
    claims: {},
    viewers: { v1: { name: 'phone' } },
    ...over,
  };
  return { get: () => snap, subscribe: () => () => {} };
}

/** Rail platform: a viewer attached to fedora's mirror + the paired
 *  roster so the remote box lists Local + the hosts. `channels` feeds
 *  remoteChannels.get — session-channel health for non-mirror hosts. */
function railPlatform(
  snap: RemoteConsoleSnapshot,
  channels?: Map<string, { open: string[]; connecting: string[]; lost: string[] }>,
): ShellPlatform {
  return {
    localShell: true,
    remoteConsole: consoleFor(snap),
    remoteChannels: {
      get: (hostId: string) => channels?.get(hostId),
      subscribe: () => () => {},
    },
    remoteAuth: {
      get: () => signedInSnap,
      subscribe: () => () => {},
      signIn: async () => {},
      signOut: async () => {},
      getAccessToken: async () => 'demo-jwt',
    },
  } as unknown as ShellPlatform;
}

const RAIL_SETTINGS: Partial<AppSettings> = {
  remoteDevices: [
    {
      hostId: 'axn-fedora01',
      deviceId: 'dev_phone01',
      url: 'https://192.168.1.41:17684',
      name: 'fedora',
      spki: 'demo-pin',
    },
    {
      hostId: 'axn-studio02',
      deviceId: 'dev_phone02',
      url: 'https://192.168.1.50:17684',
      name: 'studio-mac',
      spki: 'demo-pin',
    },
  ],
};

function Rail({ platform, settings }: { platform: ShellPlatform; settings: Partial<AppSettings> }) {
  registerShellPlatform(platform);
  const store = { load: async () => dump(settings), save: async () => {} };
  return (
    <ShellPlatformProvider platform={platform}>
      <SettingsProvider configStore={store}>
        <div className="flex h-full items-start justify-center pt-8">
          <div className="flex flex-col items-center gap-1 rounded-lg bg-[var(--chrome)] p-1 shadow">
            {remoteLinkPlugin.renderRail?.({
              viewActive: false,
              toggleView: noop,
              openSession: () => 's-1',
            } as never)}
          </div>
        </div>
      </SettingsProvider>
    </ShellPlatformProvider>
  );
}

/** Attention synced from the remote: fedora's authority raised 3 flags,
 *  none critical — the host entry carries a yellow count. */
export const RailAttention: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <Rail
        platform={railPlatform({
          role: 'viewer',
          state: 'ready',
          authorityUrl: AUTH_URL,
          hostName: 'fedora',
          ptys: [],
          claims: {},
          viewers: { v1: { name: 'phone' } },
          attention: { count: 3, hasCritical: false },
        })}
        settings={RAIL_SETTINGS}
      />
    </Phone>
  ),
};

/** Same digest with a critical flag — the dot goes red. */
export const RailAttentionCritical: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <Rail
        platform={railPlatform({
          role: 'viewer',
          state: 'ready',
          authorityUrl: AUTH_URL,
          hostName: 'fedora',
          ptys: [],
          claims: {},
          viewers: { v1: { name: 'phone' } },
          attention: { count: 2, hasCritical: true },
        })}
        settings={RAIL_SETTINGS}
      />
    </Phone>
  ),
};

/** The mirrored host's conn died — its entry shows ✕, not a count. */
export const RailMirrorDown: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <Rail
        platform={railPlatform({
          role: 'viewer',
          state: 'closed',
          errorKind: 'unreachable',
          authorityUrl: AUTH_URL,
          hostName: 'fedora',
          ptys: [],
          claims: {},
          viewers: {},
        })}
        settings={RAIL_SETTINGS}
      />
    </Phone>
  ),
};

/** A non-mirror paired host whose every session channel is lost gets ✕
 *  too — while the healthy mirror keeps its attention dot. */
export const RailRemoteDown: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <Rail
        platform={railPlatform(
          {
            role: 'viewer',
            state: 'ready',
            authorityUrl: AUTH_URL,
            hostName: 'fedora',
            ptys: [],
            claims: {},
            viewers: { v1: { name: 'phone' } },
            attention: { count: 1, hasCritical: false },
          },
          new Map([['axn-studio02', { open: [], connecting: [], lost: ['s-9'] }]]),
        )}
        settings={RAIL_SETTINGS}
      />
    </Phone>
  ),
};
