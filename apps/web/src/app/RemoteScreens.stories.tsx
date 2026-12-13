import type { Meta, StoryObj } from '@storybook/react-vite';
import type { KnownServer } from '@axn-term/session-backend';
import { LoginScreen } from './LoginScreen';
import { RemoteStatusView } from '@axn-term/shell-ui';
import { ConnectScreen, UnreachableScreen } from '../mobile/ConnectScreen';

/**
 * The viewer's full-screen states (browser and mobile app): sign-in, the
 * device-code wait, "no desktop yet", refused/offline/unreachable, and the
 * app's connect and unreachable screens. Phone-sized frame.
 */

function Phone({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative h-[720px] w-[390px] overflow-hidden rounded-lg border border-[var(--border)] [transform:translateZ(0)]">
      {children}
    </div>
  );
}

const meta = { title: 'web/RemoteScreens', component: Phone } satisfies Meta<typeof Phone>;
export default meta;
type Story = StoryObj<typeof meta>;
const noop = () => {};

const server: KnownServer = {
  id: 'srv',
  name: 'fedora.local',
  url: 'https://192.168.1.41:18092',
  endpoints: [
    { label: 'lan', gateway: 'https://fedora.local:18092/gw', issuer: 'https://fedora.local:18092/auth/realms/axn-term' },
    { label: 'lan-ip', gateway: 'https://192.168.1.41:18092/gw', issuer: 'https://192.168.1.41:18092/auth/realms/axn-term' },
    { label: 'tailnet', gateway: 'https://fedora.taila3c9a7.ts.net/gw', issuer: 'https://fedora.taila3c9a7.ts.net/auth/realms/axn-term' },
  ],
  clients: {},
  features: { remote: true, cloud: false },
};

export const Login: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <LoginScreen onLogin={noop} loginLabel="Sign in" serverName="fedora.local" onChangeServer={noop} />
    </Phone>
  ),
};

export const LoginPendingCode: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <LoginScreen
        onLogin={noop}
        pending={{ userCode: 'WXYZ-ABCD', verificationUri: 'https://192.168.1.41:18092/auth/realms/axn-term/device', open: noop }}
        onCancel={noop}
        serverName="fedora.local"
        onChangeServer={noop}
      />
    </Phone>
  ),
};

export const LoginFailed: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <LoginScreen
        onLogin={noop}
        loginLabel="Sign in"
        authError="Sign-in failed: cannot reach the sign-in server (Failed to fetch)"
        serverName="fedora.local"
        onChangeServer={noop}
      />
    </Phone>
  ),
};

export const NoDesktopYet: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteStatusView state="waiting" hostLabel="fedora.local" />
    </Phone>
  ),
};

export const DesktopRefused: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteStatusView
        state="unreachable"
        hostLabel="fedora.local"
        detail="The server is reachable, but the remote channel failed — the host may have refused this device."
      />
    </Phone>
  ),
};

export const DesktopOffline: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteStatusView state="connecting" hostLabel="fedora.local" />
    </Phone>
  ),
};

export const HubUnreachable: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteStatusView state="unreachable" hostLabel="fedora.local" />
    </Phone>
  ),
};

/** The host was forgotten — this session can never attach again. */
export const HostUnpaired: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <RemoteStatusView state="unpaired" hostLabel="fedora.local" />
    </Phone>
  ),
};

/** The overlay's real home: it sits inside ONE remote's session view —
 *  a second session tab and the local shell stay usable underneath. */
export const OverlayInsideSession: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <div className="flex h-full flex-col">
        <div className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--chrome)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          <span className="rounded bg-[var(--accent)]/15 px-2 py-0.5 font-medium text-[var(--accent)]">fedora · zsh</span>
          <span className="rounded px-2 py-0.5">local · bash</span>
        </div>
        <div className="relative flex-1 bg-[var(--bg)] p-3 font-mono text-[11px] text-[var(--text-tertiary)]">
          <p>$ building…</p>
          <p>$ tests passed (142)</p>
          <RemoteStatusView state="unreachable" hostLabel="fedora" />
        </div>
      </div>
    </Phone>
  ),
};

/** Android first-run: two equal ways in — local shell or pairing. */
export const AppPickMode: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <ConnectScreen onPaired={noop} onLocal={noop} native discover={async () => []} />
    </Phone>
  ),
};

/** The connect path reached from the picker — back link top-left. */
export const AppConnect: Story = {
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

export const AppConnectNothingFound: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <ConnectScreen onPaired={noop} onLocal={noop} native initialMode="connect" discover={async () => []} />
    </Phone>
  ),
};

export const AppUnreachable: Story = {
  args: { children: null },
  render: () => (
    <Phone>
      <UnreachableScreen server={server} retrying={false} onRetry={noop} onChangeServer={noop} />
    </Phone>
  ),
};
