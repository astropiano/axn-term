import { useCallback, useEffect, useMemo, useReducer, useState, useSyncExternalStore, type ReactNode } from 'react';
import { renderSVG } from 'uqr';

import { shellPlatform, type HostDevice, type HostHistoryEntry, type HostStatus, type PairIssue, type ShellPlatform } from '../../platform';
import { useShellPlatform } from '../../services';
import { useSettings } from '../../SettingsProvider';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRight, Circle, CircleCheck, CircleX, LoaderCircle, Monitor, MonitorSmartphone, QrCode, RefreshCw, Server } from 'lucide-react';
import { RailItem } from '../RailItem';
import { StatusChip } from '../StatusChip';
import { PublishPanelStatus } from '../PanelStatusSection';
import { RemoteIcon } from './remoteIcon';
import type { AnnouncedDesktop, RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { SessionViewPlugin } from './plugin';
import { pairedDevices, type AppSettings, type RemoteDeviceRef } from '../../themes';
import { ptyIdOf, type ShellSession } from '../../types';

/**
 * Remote console: rail entry + full view over the shared viewport claims.
 * Shows who is connected to the remote session, which sessions each client
 * views, and which device pins the smallest width (the effective PTY size).
 * On the desktop the state comes from the RemoteAuthority (role
 * 'authority' — this machine is the host); on web/phone from the mirrored
 * replica (role 'viewer'). Pinned to the top of the rail.
 */

const IDLE_SNAPSHOT: RemoteConsoleSnapshot = {
  role: 'authority', state: 'idle', ptys: [], claims: {},
};

/** A session is constrained while a smaller claimant shrinks it by ≥4 cols —
 *  never on the smallest device itself (its claim is the min), and 2–3 cols
 *  of slack isn't worth the chrome. */
export function constrainedByViewer(
  snap: RemoteConsoleSnapshot,
  ptyId: string,
): { names: string[]; cols: number; rows: number } | null {
  const self = snap.selfViewerId;
  const claims = snap.claims?.[ptyId];
  if (!self || !claims) return null;
  const mine = claims[self];
  if (!mine) return null;
  const others = Object.entries(claims).filter(([id]) => id !== self);
  if (!others.length) return null;
  const minCols = Math.min(...others.map(([, g]) => g.cols));
  if (mine.cols - minCols < 4) return null;
  const drivers = others.filter(([, g]) => g.cols - minCols < 4);
  return {
    names: drivers.map(([id]) => snap.viewers?.[id]?.name ?? id.slice(0, 8)),
    cols: minCols,
    rows: Math.min(...drivers.map(([, g]) => g.rows)),
  };
}

/** Session-card field: the effective size while a smaller screen shares the
 *  session — icon + `cols×rows`, tooltip names the constraining viewers. */
function RemoteConstraintChip({ session }: { session: ShellSession }) {
  const { t } = useLingui();
  const console_ = shellPlatform()?.remoteConsole;
  const snap = useSyncExternalStore(
    console_?.subscribe ?? (() => () => {}),
    console_?.get ?? (() => undefined),
  );
  const info = snap ? constrainedByViewer(snap, ptyIdOf(session)) : null;
  if (!info) return null;
  const names = info.names.join(', ');
  return (
    <StatusChip
      tone="warn"
      icon={<MonitorSmartphone className="h-2.5 w-2.5" aria-hidden />}
      tip={t`Shared with ${names} — the smallest screen sets the size`}
    >
      {info.cols}×{info.rows}
    </StatusChip>
  );
}
/** Stable fallbacks — useSyncExternalStore compares getSnapshot results, so
 *  a fresh-object fallback re-renders forever (crashed the app on web,
 *  where remoteAuth is absent). */
const NO_SUBSCRIBE = () => () => {};

/** Host part shared by an http(s) device URL and a ws(s) hub URL. */
function urlHost(u: string): string | undefined {
  try {
    return new URL(u.replace(/^ws/, 'http')).host;
  } catch {
    return undefined;
  }
}
const SIGNED_OUT_AUTH: RemoteAuthSnap = { state: 'signedOut' };

/** Connected clients — the /viewers roster when present (clients that
 *  announced themselves), falling back to ids seen holding a claim. */
function viewerIds(snap: RemoteConsoleSnapshot): string[] {
  const roster = Object.keys(snap.viewers ?? {});
  if (roster.length) return roster;
  const ids = new Set<string>();
  for (const m of Object.values(snap.claims)) for (const id of Object.keys(m)) ids.add(id);
  return [...ids];
}

function viewerLabel(id: string, snap: RemoteConsoleSnapshot, t: (literals: TemplateStringsArray, ...p: unknown[]) => string): string {
  if (id === snap.selfViewerId) return t`This device`;
  return snap.viewers?.[id]?.name ?? `device ${id.slice(0, 8)}`;
}

type RemoteAuthSnap = {
  state: 'signedOut' | 'pending' | 'signedIn' | 'error';
  user?: string;
  userCode?: string;
  verificationUri?: string;
  error?: string;
};
type RemoteAuthActions = {
  signIn(opts?: { openBrowser?: boolean }): Promise<void>;
  signOut(): Promise<void>;
};

const authBtnCls =
  'rounded border border-[var(--border)] px-2 py-1 text-[13px] hover:bg-[var(--surface-hover)] disabled:opacity-50';

/** Sign-in/out controls — one actionable button per auth state, so a
 *  failed browser hop (expired code, untrusted cert, closed tab) can
 *  never strand the user in a state with no way forward or back. */
export function RemoteAuthRow({
  auth,
  remoteAuth,
  canSignIn,
}: {
  auth: RemoteAuthSnap;
  remoteAuth: RemoteAuthActions;
  canSignIn: boolean;
}) {
  const { settings, updateSettings } = useSettings();
  const onSignOut = async () => {
    await remoteAuth.signOut().catch(() => {});
    // With pairings, signOut wiped every keychain token — the roster can
    // never mint again, so its cards (and the publish axis when it was a
    // paired host) must go with them.
    if (pairedDevices(settings).length === 0) return;
    updateSettings({
      remoteDevice: undefined,
      remoteDevices: undefined,
      ...(settings.remoteAuthIssuer
        ? {}
        : { remoteServer: undefined, remoteAuthorityUrl: undefined }),
    });
  };
  if (auth.state === 'signedIn') {
    return (
      <div className="flex items-center gap-2">
        <span className="text-[13px] text-[var(--text-secondary)]">
          <Trans>Signed in as {auth.user ?? ''}</Trans>
        </span>
        <button
          type="button"
          className={authBtnCls}
          onClick={() => void onSignOut()}
        >
          <Trans>Sign out</Trans>
        </button>
      </div>
    );
  }
  if (auth.state === 'pending') {
    return (
      <div className="flex flex-col gap-1">
        <span className="text-[13px] text-[var(--text-secondary)]">
          <Trans>Confirm this code in the browser to finish signing in:</Trans>
        </span>
        <code className="self-start select-all rounded border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 font-mono text-base tracking-widest text-[var(--text-primary)]">
          {auth.userCode ?? ''}
        </code>
        {auth.verificationUri ? (
          <span className="select-all break-all text-[11px] text-[var(--text-secondary)]">
            {auth.verificationUri}
          </span>
        ) : null}
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={authBtnCls}
            disabled={!canSignIn}
            onClick={() => void remoteAuth.signIn()}
          >
            <Trans>Sign in…</Trans>
          </button>
          <button
            type="button"
            className={authBtnCls}
            onClick={() => void onSignOut()}
          >
            <Trans>Cancel</Trans>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        className={authBtnCls}
        disabled={!canSignIn}
        onClick={() => void remoteAuth.signIn()}
      >
        <Trans>Sign in…</Trans>
      </button>
      {auth.state === 'error' ? (
        <span className="text-[13px] text-[var(--error,#e05)]">{auth.error}</span>
      ) : canSignIn ? (
        <span className="text-[13px] text-[var(--text-secondary)]"><Trans>Not signed in</Trans></span>
      ) : null}
    </div>
  );
}

function stateLabel(snap: RemoteConsoleSnapshot): string {
  // A retry in flight is 'connecting', not a failure — the authority's
  // token/backoff gap otherwise flashes 'Failed' before going green.
  if (snap.retrying) return 'Connecting…';
  if (snap.role === 'authority') {
    if (snap.state === 'ready' || snap.state === 'connected') return 'Publishing';
    if (snap.state === 'connecting' || snap.state === 'reconnecting') return 'Connecting…';
    if (snap.state === 'failed') return 'Failed';
    return 'Idle';
  }
  if (snap.state === 'ready' || snap.state === 'connected') return 'Connected';
  if (snap.state === 'connecting' || snap.state === 'reconnecting') return 'Connecting…';
  if (snap.state === 'closed') return 'Disconnected';
  return snap.state;
}

function RemoteRailItem({
  active,
  onToggle,
}: {
  active: boolean;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  const { settings } = useSettings();
  const platform = shellPlatform();
  const console_ = platform?.remoteConsole;
  // The remote-context switcher — null = local (docs/remote.md).
  const selRemoteRaw = useSyncExternalStore(
    platform?.selectedRemote?.subscribe ?? (() => () => {}),
    platform?.selectedRemote?.get ?? (() => null),
  );
  const selectRemote = (hostId: string | null) => platform?.selectedRemote?.select(hostId);
  // Icon shows when remote is enabled (explicit toggle, or a configured
  // URL), whenever a remote console already exists (web viewer), or the
  // platform offers mobile pairing — on the phone the Remote view IS the
  // pairing screen, so hiding the icon strands an unpaired device.
  const enabled =
    settings.remoteEnabled ?? Boolean(settings.remoteAuthorityUrl);
  const show =
    console_ != null || enabled === true || shellPlatform()?.mobilePairing != null;
  const snap = useSyncExternalStore(
    console_?.subscribe ?? (() => () => {}),
    console_?.get ?? (() => IDLE_SNAPSHOT),
  );
  // Session-channel health per paired host — only a re-render tick; the
  // per-host states are read inside the host-entry map.
  const remoteChannels = shellPlatform()?.remoteChannels;
  const [, bumpChannels] = useReducer((c: number) => c + 1, 0);
  useEffect(() => remoteChannels?.subscribe(bumpChannels), [remoteChannels]);
  if (!show) return null;
  const count = viewerIds(snap).length;
  const live = snap.state === 'ready' || snap.state === 'connected';
  const connecting =
    !live &&
    (snap.retrying ||
      snap.state === 'connecting' ||
      snap.state === 'reconnecting');
  const iconState = snap.state === 'failed'
    ? 'error'
    : live
      ? 'connected'
      : connecting
        ? 'connecting'
        : 'idle';
  const devices = pairedDevices(settings).filter((d) => !d.self);
  // A persisted selection naming a forgotten host resolves to Local —
  // without this the rail would show no accent at all.
  const selRemote =
    selRemoteRaw && devices.some((d) => d.hostId === selRemoteRaw)
      ? selRemoteRaw
      : null;
  const globe = (
    <RailItem
      title={remoteLinkPlugin.title}
      status={stateLabel(snap)}
      onClick={onToggle}
      active={active}
      badge={count > 0 ? count : undefined}
      badgeTone={live ? 'success' : 'neutral'}
    >
      <RemoteIcon state={iconState} />
    </RailItem>
  );
  return (
    <>
      {devices.length > 0 ? (
        // Paired hosts exist → the rail remote element is a boxed context
        // switcher: each entry selects which remote's UI you're mirroring
        // — Local = this machine's model, a host = that host's shared
        // model (attach-on-select, docs/remote.md). Spawning is the
        // explicit "Open remote session" button on the host card inside.
        <div className="flex flex-col items-center gap-0.5 rounded-[var(--radius-lg,10px)] border border-[var(--hairline)] bg-[var(--chrome)] py-1">
          {globe}
          <RailHostEntry
            icon={<Monitor className="h-[18px] w-[18px]" aria-hidden />}
            label={t`Local`}
            // Platforms without the context seam (desktop today) render
            // the entries disabled — a tap that does nothing is worse.
            onOpen={
              platform?.selectedRemote ? () => selectRemote(null) : undefined
            }
            selected={selRemote == null}
          />
          {devices.map((d) => {
            // The attached mirror remote: its conn state + attention digest
            // live in the console snapshot. Other paired hosts: only the
            // session-channel health is known — ✕ when every conn is lost.
            const isMirror =
              snap.role === 'viewer' &&
              urlHost(snap.authorityUrl ?? '') === urlHost(d.url ?? '');
            const channels = remoteChannels?.get(d.hostId);
            const down = isMirror
              ? snap.state === 'closed' || snap.errorKind === 'unreachable'
              : !!channels &&
                channels.lost.length > 0 &&
                channels.open.length === 0 &&
                channels.connecting.length === 0;
            const att = isMirror ? snap.attention : undefined;
            return (
              <RailHostEntry
                key={d.hostId}
                icon={<Server className="h-[18px] w-[18px]" aria-hidden />}
                label={d.name || d.hostId}
                onOpen={
                  platform?.selectedRemote
                    ? () => selectRemote(d.hostId)
                    : undefined
                }
                selected={selRemote === d.hostId}
                dot={
                  down
                    ? 'down'
                    : att && att.count > 0
                      ? { count: att.count, critical: att.hasCritical }
                      : undefined
                }
              />
            );
          })}
        </div>
      ) : (
        globe
      )}
      <PublishPanelStatus
        source={remoteLinkPlugin.id}
        group={{
          title: remoteLinkPlugin.title,
          icon: 'Globe',
          meters: [
            {
              label: t`Connection`,
              value: stateLabel(snap),
              detail: snap.role === 'authority' ? 'host' : `viewing ${snap.hostName ?? 'host'}`,
              level: snap.state === 'failed' && !snap.retrying ? 2 : 0,
              color: 'var(--red)',
            },
            { label: t`Clients`, value: String(count) },
          ],
        }}
      />
    </>
  );
}

/** The remote plugin's modal frame — overlay + elevated card + Escape,
 *  same pattern as the app's other modals. */
function RemoteModal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={title}
        className="flex max-h-[85vh] w-[30rem] max-w-[92vw] flex-col overflow-hidden rounded-[var(--radius-xl)] bg-[var(--elevated)] p-5 shadow-[var(--shadow-pop)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">{title}</h2>
          <button type="button" className={authBtnCls} onClick={onClose}>
            <Trans>Close</Trans>
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

/** One remote context inside the rail's remote box — icon over a
 *  truncated name; selects that host (or Local) as the working remote. */
function RailHostEntry({
  icon,
  label,
  onOpen,
  selected,
  dot,
}: {
  icon: ReactNode;
  label: string;
  onOpen?: () => void;
  /** The selected session runs on this host — accent it like a RailItem's
   *  active state so the rail always says where you are. */
  selected?: boolean;
  /** Per-remote health: attention items (red when any is critical, else
   *  yellow) or 'down' — a broken channel to this host marks it with ✕. */
  dot?: { count: number; critical: boolean } | 'down';
}) {
  const { t } = useLingui();
  return (
    <button
      type="button"
      disabled={!onOpen}
      onClick={onOpen}
      data-tip={label}
      aria-pressed={selected || undefined}
      className={`flex w-11 flex-col items-center gap-px rounded py-1 disabled:opacity-60 ${
        selected
          ? 'bg-[var(--fill-accent)] text-[var(--accent)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--fill-hover,var(--surface-hover))] hover:text-[var(--text-primary)]'
      }`}
    >
      <span className="relative flex">
        {icon}
        {dot === 'down' ? (
          <CircleX
            aria-label={t`Connection to this host is broken`}
            className="absolute -right-1.5 -top-1.5 h-3.5 w-3.5 rounded-full bg-[var(--chrome)] text-[var(--error,#e5534b)]"
          />
        ) : dot ? (
          <span
            aria-hidden
            className={`absolute -right-2 -top-1.5 flex min-w-3.5 items-center justify-center rounded-full px-0.5 text-center text-[9px] font-semibold leading-[14px] tabular-nums ${
              dot.critical
                ? 'bg-[var(--attention)] text-white'
                : 'bg-[var(--orange)] text-[var(--text-inverted)]'
            }`}
          >
            {dot.count}
          </span>
        ) : null}
      </span>
      <span className="max-w-full truncate px-0.5 text-[11px] leading-tight">{label}</span>
    </button>
  );
}

type StepState = 'done' | 'busy' | 'failed' | 'todo';

/** Status mark for a setup step — drawn icons, colored by meaning only. */
function StepIcon({ state }: { state: StepState }) {
  const cls = 'h-4 w-4 shrink-0';
  if (state === 'done') return <CircleCheck aria-hidden className={`${cls} text-[var(--accent)]`} />;
  if (state === 'failed') return <CircleX aria-hidden className={`${cls} text-[var(--error,#e5534b)]`} />;
  if (state === 'busy')
    return <LoaderCircle aria-hidden className={`${cls} animate-spin text-[var(--text-secondary)]`} />;
  return <Circle aria-hidden className={`${cls} text-[var(--text-secondary)] opacity-60`} />;
}

/**
 * One setup step: status mark and a hairline to the next step on the left,
 * title and controls stacked on the right — stacked so long labels and
 * narrow panels never clip the controls.
 */
function Step({
  state,
  title,
  last,
  children,
}: {
  state: StepState;
  title: string;
  last?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useLingui();
  const stateText =
    state === 'done' ? t`done` : state === 'busy' ? t`in progress` : state === 'failed' ? t`needs attention` : t`to do`;
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center pt-px">
        <StepIcon state={state} />
        {last ? null : <span aria-hidden className="mt-1 w-px flex-1 bg-[var(--border)]" />}
      </div>
      <div className={`flex min-w-0 flex-1 flex-col gap-1.5 ${last ? '' : 'pb-4'}`}>
        <span className="text-xs font-medium text-[var(--text-primary)]">
          {title}
          <span className="sr-only"> — {stateText}</span>
        </span>
        {children}
      </div>
    </li>
  );
}

/**
 * One address in, everything else from the server's discovery document.
 * Shows which server/network is in use so a LAN → tailnet switch is
 * visible rather than magic.
 */
function ServerConnectRow({
  connect,
  inputCls,
}: {
  connect: (input: string, current?: AppSettings) => Promise<Partial<AppSettings>>;
  inputCls: string;
}) {
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const server = settings.remoteServer;
  const [draft, setDraft] = useState(server?.url ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (server?.url) setDraft(server.url);
  }, [server?.url]);

  const submit = () => {
    setBusy(true);
    setError(null);
    connect(draft, settings)
      .then((patch) => updateSettings(patch))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const endpoint = server?.endpoints.find((e) => e.gateway === server.lastGateway);

  return (
    <>
      <form
        className="flex min-w-0 items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim() && !busy) submit();
        }}
      >
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          placeholder="server or axn-term://pair#…"
          spellCheck={false}
          autoCapitalize="none"
          className={`${inputCls} min-w-0`}
          aria-label={t`Server address or pairing link`}
        />
        <button type="submit" className={`${authBtnCls} shrink-0`} disabled={!draft.trim() || busy}>
          {busy ? <Trans>Connecting…</Trans> : <Trans>Connect</Trans>}
        </button>
      </form>
      {error ? (
        <p role="alert" className="text-xs text-[var(--error,#e5534b)]">{error}</p>
      ) : server ? (
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-xs text-[var(--text-secondary)]">
          <span className="min-w-0 break-words">
            {endpoint ? t`${server.name} · via ${endpoint.label}` : server.name}
          </span>
          <button
            type="button"
            className="underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)] hover:decoration-solid"
            onClick={() =>
              updateSettings({
                remoteServer: undefined,
                remoteAuthorityUrl: undefined,
                remoteAuthIssuer: undefined,
                remoteAuthClientId: undefined,
                remoteDevice: undefined,
              })
            }
          >
            <Trans>Forget</Trans>
          </button>
        </p>
      ) : null}
    </>
  );
}

/**
 * Server → account → publishing as one list of steps, each with its state
 * and the control that moves it forward; the publishing step carries the
 * server's own reason when it refused this desktop.
 */
function SetupSteps({
  auth,
  remoteAuth,
  inputCls,
}: {
  auth: RemoteAuthSnap;
  remoteAuth?: RemoteAuthActions;
  inputCls: string;
}) {
  const { t } = useLingui();
  const { settings } = useSettings();
  const platform = useShellPlatform();
  const statusStore = platform.remoteAuthorityStatus;
  // Call through the store — its methods must not be detached from it.
  const subscribePublish = useCallback(
    (cb: () => void) => statusStore?.subscribe(cb) ?? (() => {}),
    [statusStore],
  );
  const getPublish = useCallback(() => statusStore?.get() ?? IDLE_PUBLISH, [statusStore]);
  const publish = useSyncExternalStore(subscribePublish, getPublish);
  const server = settings.remoteServer;
  const hub = settings.remoteAuthorityUrl;
  const signedIn = auth.state === 'signedIn';
  const [lastDenied, setLastDenied] = useState<string | null>(null);

  // Ask the server about this account while signed in but not publishing:
  // a refused hello carries its reason there (issuer, expiry, client…).
  const statusFn = platform.remoteServer?.status;
  useEffect(() => {
    if (!statusFn || !hub || !signedIn || publish.state === 'connected') {
      setLastDenied(null);
      return;
    }
    let alive = true;
    const poll = () =>
      statusFn(hub)
        .then((s) => {
          const last = s.attempts.find((a) => a.role.toLowerCase() === 'authority');
          if (alive) setLastDenied(last && !last.accepted ? (last.reason ?? null) : null);
        })
        .catch((e: unknown) => {
          if (alive) setLastDenied(e instanceof Error ? e.message : String(e));
        });
    poll();
    const timer = window.setInterval(poll, 10_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [statusFn, hub, signedIn, publish.state]);

  // Is the configured hub address real? The status endpoint doubles as the
  // probe: any HTTP answer (401 while signed out counts) means it answers;
  // a transport failure means the saved address is stale/garbage — gate the
  // sign-in on that so credentials can't be run against nonsense.
  const [hubReachable, setHubReachable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!statusFn || !hub) {
      setHubReachable(null);
      return;
    }
    let alive = true;
    const probe = () =>
      statusFn(hub)
        .then(() => {
          if (alive) setHubReachable(true);
        })
        .catch((e: unknown) => {
          if (alive) setHubReachable(typeof (e as { status?: number }).status === 'number');
        });
    probe();
    const timer = window.setInterval(probe, 10_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [statusFn, hub]);

  const connect = platform.remoteServer?.connect;
  const serverState: StepState =
    !(server || hub) ? 'todo' : hubReachable === false ? 'failed' : 'done';
  const authState: StepState =
    auth.state === 'signedIn' ? 'done' : auth.state === 'pending' ? 'busy' : auth.state === 'error' ? 'failed' : 'todo';
  const publishState: StepState =
    publish.state === 'connected'
      ? 'done'
      : publish.state === 'connecting'
        ? 'busy'
        : publish.state === 'failed' || lastDenied
          ? 'failed'
          : 'todo';
  const publishDetail =
    publish.state === 'connected'
      ? t`phones and browsers signed in as the same account can attach`
      : publish.state === 'connecting'
        ? t`connecting…`
        : (publish.error ?? (publish.state === 'failed' ? t`failed` : t`not yet`));

  return (
    <ol className="flex flex-col">
      <Step state={serverState} title={t`Server`}>
        {connect ? (
          <ServerConnectRow connect={connect} inputCls={inputCls} />
        ) : (
          <p className="break-all text-xs text-[var(--text-secondary)]">
            {hub ?? t`not connected`}
          </p>
        )}
        {hubReachable === false ? (
          <p role="alert" className="text-xs text-[var(--error,#e5534b)]">
            <Trans>The saved server is not answering — connect again</Trans>
          </p>
        ) : null}
      </Step>
      {remoteAuth ? (
        <Step state={authState} title={t`Signed in`}>
          <RemoteAuthRow
            auth={auth}
            remoteAuth={remoteAuth}
            canSignIn={Boolean(settings.remoteAuthIssuer) && hubReachable !== false}
          />
        </Step>
      ) : null}
      <Step state={publishState} title={t`Publishing`} last>
        {/* The server's reason replaces the client's generic error. */}
        {lastDenied ? null : <p className="break-words text-xs text-[var(--text-secondary)]">{publishDetail}</p>}
        {lastDenied ? (
          <p role="alert" className="break-words text-xs text-[var(--error,#e5534b)]">
            <Trans>The server refused this desktop: {lastDenied}</Trans>
          </p>
        ) : null}
      </Step>
    </ol>
  );
}

const IDLE_PUBLISH: { state: 'idle' | 'connecting' | 'connected' | 'failed'; error?: string } = { state: 'idle' };

/** A paired device counts as connected while its token keeps rotating —
 * access tokens live 15 min, so two TTLs of silence means it's gone. */
const DEVICE_ACTIVE_MS = 35 * 60 * 1000;

const isDeviceActive = (d: HostDevice, now: number) =>
  now - Date.parse(d.lastSeenAt) < DEVICE_ACTIVE_MS;

/** Compact relative stamp for the connections list — "3h ago" / "in 3h". */
const relTime = (iso: string) => {
  const diff = Date.now() - Date.parse(iso);
  const s = Math.abs(diff) / 1000;
  const v =
    s < 60
      ? `${Math.round(s)}s`
      : s < 3600
        ? `${Math.round(s / 60)}m`
        : s < 86400
          ? `${Math.round(s / 3600)}h`
          : `${Math.round(s / 86400)}d`;
  return diff >= 0 ? `${v} ago` : `in ${v}`;
};

/** Full-window QR zoom — click any pairing code to blow it up to a
 *  scan-friendly size on small displays. Escape/backdrop close. */
function QrZoomModal({ svg, onClose }: { svg: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
      onClick={onClose}
    >
      <div className="flex flex-col items-center gap-3 rounded-[var(--radius-xl)] bg-white p-6 shadow-[var(--shadow-pop)]">
        <div
          className="[&_svg]:block [&_svg]:h-[min(75vmin,560px)] [&_svg]:w-[min(75vmin,560px)]"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <span className="text-xs text-black/60">
          <Trans>Point the phone camera at this code — click anywhere to close</Trans>
        </span>
      </div>
    </div>
  );
}

/**
 * QR + wording for the phone. The code carries only the server address
 * and id — never a token — so it is safe to show on screen.
 */
function PhonePairing({ link }: { link: string | null }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const svg = useMemo(() => {
    if (!link) return null;
    try {
      return renderSVG(link, { border: 2, whiteColor: '#ffffff', blackColor: '#000000' });
    } catch {
      return null;
    }
  }, [link]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!link) return null;
  const copy = () =>
    void navigator.clipboard?.writeText(link).then(
      () => setCopied(true),
      () => {},
    );
  return (
    <div className="mt-6">
      <div className="mb-3 text-xs font-medium text-[var(--text-secondary)]">
        <Trans>Connect a phone</Trans>
      </div>
      <div className="flex flex-wrap items-start gap-4">
        {svg ? (
          <button
            type="button"
            aria-label={t`Pairing code for the axn-term app — click to enlarge`}
            data-tip={t`Click to enlarge for scanning`}
            onClick={() => setZoomed(true)}
            className="h-32 w-32 shrink-0 cursor-zoom-in overflow-hidden rounded bg-white p-1 [&_svg]:block [&_svg]:h-full [&_svg]:w-full"
            // uqr returns a self-contained <svg>; the link is the only input.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : null}
        {zoomed && svg ? <QrZoomModal svg={svg} onClose={() => setZoomed(false)} /> : null}
        <div className="flex min-w-[12rem] flex-1 flex-col gap-2 text-xs leading-relaxed text-[var(--text-secondary)]">
          <p>
            <Trans>
              On the same Wi-Fi, the axn-term app finds this desktop by itself. Anywhere else,
              scan this code in the app.
            </Trans>
          </p>
          <p>
            <Trans>
              Away from home? Put the phone and this computer on the same Tailscale network —
              the app switches between Wi-Fi and Tailscale and stays the same device.
            </Trans>
          </p>
          <div className="flex min-w-0 items-center gap-2">
            <code data-tip={link} className="min-w-0 flex-1 truncate text-[11px] opacity-70">
              {link}
            </code>
            <button type="button" className={`${authBtnCls} shrink-0`} onClick={copy}>
              {copied ? <Trans>Copied</Trans> : <Trans>Copy link</Trans>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * "Share this device": this machine as a host — start/stop the local
 * sidecar, mint one-time pairing links (QR/copy), and manage the paired
 * device roster. Renders for both roles — a device can host and be a
 * viewer elsewhere at the same time.
 */
function ShareDeviceSection() {
  const { t } = useLingui();
  const platform = useShellPlatform();
  const host = platform.host;
  const { settings, updateSettings } = useSettings();
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [issue, setIssue] = useState<PairIssue | null>(null);
  const [devices, setDevices] = useState<HostDevice[]>([]);
  const [history, setHistory] = useState<HostHistoryEntry[]>([]);
  const [connTab, setConnTab] = useState<'active' | 'all' | 'history'>('active');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [qrZoomed, setQrZoomed] = useState(false);

  const refresh = useCallback(() => {
    if (!host) return;
    host.status().then(setStatus).catch(() => setStatus(null));
    host.listDevices().then(setDevices).catch(() => setDevices([]));
    host.listDeviceHistory().then(setHistory).catch(() => setHistory([]));
  }, [host]);
  useEffect(refresh, [refresh]);
  // The active/stale split rides the clock — re-render on a slow tick so
  // a device that went quiet visibly drops out of "Active".
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Live countdown while an unspent link is on screen.
  useEffect(() => {
    if (!issue) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [issue]);

  const qr = useMemo(() => {
    if (!issue?.link) return null;
    try {
      return renderSVG(issue.link, { border: 2, whiteColor: '#ffffff', blackColor: '#000000' });
    } catch {
      return null;
    }
  }, [issue]);

  // The second sharing mode: publish through a connected server's hub
  // (RemoteAuthority) instead of hosting directly via the sidecar.
  const publishStatus = platform.remoteAuthorityStatus;
  const publish = useSyncExternalStore(
    useCallback((cb: () => void) => publishStatus?.subscribe(cb) ?? (() => {}), [publishStatus]),
    useCallback(() => publishStatus?.get() ?? IDLE_PUBLISH, [publishStatus]),
  );
  const remoteAuth = platform.remoteAuth;
  const auth = useSyncExternalStore(
    remoteAuth?.subscribe ?? NO_SUBSCRIBE,
    remoteAuth?.get ?? (() => SIGNED_OUT_AUTH),
  );
  const connect = platform.remoteServer?.connect;
  const hubConfigured = Boolean(settings.remoteAuthorityUrl);
  // The publish axis can be this device's own sidecar — "publish while
  // hosting" writes it via the self-pairing. Calling the machine a
  // server reads like an external host got connected.
  const selfHostId = pairedDevices(settings).find((d) => d.self)?.hostId;
  const selfDeviceId = pairedDevices(settings).find((d) => d.self)?.deviceId;
  const activeDevices = devices.filter((d) => isDeviceActive(d, now));
  const shownDevices = connTab === 'active' ? activeDevices : devices;
  const serverLabel =
    settings.remoteServer?.id === selfHostId
      ? t`this device`
      : (settings.remoteServer?.name ?? settings.remoteAuthorityUrl);
  const publishOn = settings.remoteEnabled !== false && hubConfigured;
  const publishState = publishOn ? publish.state : 'idle';
  const needSignIn = publishOn && Boolean(settings.remoteAuthIssuer) && auth.state !== 'signedIn';

  if (!host) return null;

  const running = status?.state === 'running';
  const remaining = issue ? Math.max(0, Math.ceil((Date.parse(issue.expiresAt) - now) / 1000)) : 0;

  const toggle = () => {
    setBusy(true);
    setError(null);
    (running ? host.stop() : host.start())
      .then((s) => {
        setStatus(s);
        // Stopping hosting also clears auto-start — re-enabling it on the
        // next launch would resurrect what the user just switched off.
        if (running) updateSettings({ hostAutoStart: undefined });
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const mint = () => {
    setBusy(true);
    setError(null);
    host.issuePairLink()
      .then(setIssue)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const copy = () => {
    if (!issue) return;
    void navigator.clipboard.writeText(issue.link).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };
  const revoke = (id: string) =>
    host.revokeDevice(id).then(refresh).catch(() => refresh());

  const issueBlock = issue && remaining > 0 && (
    <div className="flex flex-wrap items-center gap-3">
      {qr && (
        // uqr returns a self-contained <svg>; the link is the only input.
        // Big enough to scan — the panel is the place people point phones at.
        <button
          type="button"
          aria-label={t`Pairing code — click to enlarge`}
          data-tip={t`Click to enlarge for scanning`}
          onClick={() => setQrZoomed(true)}
          className="inline-block cursor-zoom-in overflow-hidden rounded bg-white p-2 [&_svg]:block [&_svg]:h-48 [&_svg]:w-48"
          dangerouslySetInnerHTML={{ __html: qr }}
        />
      )}
      {qrZoomed && qr ? <QrZoomModal svg={qr} onClose={() => setQrZoomed(false)} /> : null}
      <div className="flex min-w-0 flex-col gap-1">
        <span className="select-all break-all text-[11px]">{issue.link}</span>
        <span className="text-[11px]">
          <Trans>Expires in {remaining}s — one-time use</Trans>
        </span>
        <button type="button" className={`${authBtnCls} self-start`} onClick={copy}>
          {copied ? <Trans>Copied</Trans> : <Trans>Copy link</Trans>}
        </button>
      </div>
    </div>
  );

  const shareBody = (
    <div className="flex flex-col gap-1.5 text-[13px] text-[var(--text-secondary)]">
        {/* ── Direct — the sidecar hosts on this machine ── */}
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {running
              ? t`Hosting — others can pair and open a shell here`
              : t`Direct — devices on your network pair straight to this machine`}
          </span>
          <button type="button" className={authBtnCls} disabled={busy} onClick={toggle}>
            {running ? <Trans>Stop hosting</Trans> : <Trans>Start hosting</Trans>}
          </button>
          <label className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={Boolean(settings.hostAutoStart)}
              onChange={(e) => updateSettings({ hostAutoStart: e.target.checked || undefined })}
            />
            <Trans>Start hosting automatically</Trans>
          </label>
          {running && (
            <button type="button" className={authBtnCls} disabled={busy} onClick={mint}>
              <Trans>New share link</Trans>
            </button>
          )}
        </div>
        {running && status?.url && (
          <div className="select-all break-all text-[11px] text-[var(--text-secondary)]">{status.url}</div>
        )}
        {error && <p role="alert" className="text-xs text-[var(--error,#e5534b)]">{error}</p>}

        {issueBlock}

        {devices.length > 0 || history.length > 0 ? (
          <div className="mt-1 flex flex-col gap-1">
            <div className="flex items-center gap-1 text-[11px] font-medium">
              {(
                [
                  ['active', t`Active`],
                  ['all', t`All`],
                  ['history', t`History`],
                ] as const
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setConnTab(tab)}
                  className={`rounded px-2 py-0.5 ${
                    connTab === tab
                      ? 'bg-[var(--fill-accent)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {label} {tab === 'active' ? `(${activeDevices.length})` : tab === 'all' ? `(${devices.length})` : `(${history.length})`}
                </button>
              ))}
            </div>
            {connTab !== 'history' ? (
              shownDevices.length === 0 ? (
                <span className="text-[11px] opacity-60">
                  {connTab === 'active'
                    ? t`No device connected right now — paired devices appear under "All"`
                    : t`No paired devices`}
                </span>
              ) : (
                shownDevices.map((d) => (
                  <div key={d.id} className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        isDeviceActive(d, now) ? 'bg-[var(--ok,#4ec98f)]' : 'bg-[var(--text-tertiary)] opacity-40'
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {d.name}
                      {d.id === selfDeviceId ? (
                        <span className="text-[var(--accent)]"> · {t`this device`}</span>
                      ) : null}
                      <span className="opacity-60">
                        {' '}
                        · {t`last seen ${relTime(d.lastSeenAt)}`}
                        {!isDeviceActive(d, now) && d.expiresAt
                          ? ` · ${t`expires ${relTime(d.expiresAt)}`}`
                          : ''}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={authBtnCls}
                      onClick={() => void revoke(d.id)}
                    >
                      <Trans>Revoke</Trans>
                    </button>
                  </div>
                ))
              )
            ) : history.length === 0 ? (
              <span className="text-[11px] opacity-60"><Trans>No past connections</Trans></span>
            ) : (
              history.map((h) => (
                <div key={`${h.id}-${h.removedAt}`} className="flex items-center gap-2 opacity-70">
                  <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-tertiary)] opacity-40" />
                  <span className="min-w-0 flex-1 truncate">
                    {h.name}
                    <span className="opacity-60">
                      {' '}
                      · {t`last seen ${relTime(h.lastSeenAt)}`} · {h.reason === 'revoked' ? t`revoked` : t`expired`}{' '}
                      {relTime(h.removedAt)}
                    </span>
                  </span>
                </div>
              ))
            )}
          </div>
        ) : null}

        {/* ── Through a server — publish to the connected hub ── */}
        <div className="mt-2 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              {serverLabel
                ? t`Through a server — ${serverLabel} relays your sessions`
                : t`Through a server — a remote hub relays your sessions`}
            </span>
            {hubConfigured && (
              <>
                <StatusChip
                  tone={
                    publishState === 'connected'
                      ? 'done'
                      : publishState === 'connecting'
                        ? 'progress'
                        : publishState === 'failed'
                          ? 'warn'
                          : 'neutral'
                  }
                >
                  {publishState === 'connected'
                    ? t`publishing`
                    : publishState === 'connecting'
                      ? t`connecting…`
                      : publishState === 'failed'
                        ? t`publish failed`
                        : t`off`}
                </StatusChip>
                <button
                  type="button"
                  className={authBtnCls}
                  disabled={busy}
                  onClick={() => updateSettings({ remoteEnabled: !publishOn })}
                >
                  {publishOn ? <Trans>Stop publishing</Trans> : <Trans>Publish</Trans>}
                </button>
              </>
            )}
          </div>
          {needSignIn && remoteAuth && (
            <RemoteAuthRow auth={auth} remoteAuth={remoteAuth} canSignIn={Boolean(settings.remoteAuthIssuer)} />
          )}
          {publishState === 'failed' && publish.error && (
            <p role="alert" className="text-xs text-[var(--error,#e5534b)]">{publish.error}</p>
          )}
          {!hubConfigured && connect && (
            <details>
              <summary className="cursor-pointer select-none text-xs text-[var(--text-secondary)]">
                <Trans>Choose a server</Trans>
              </summary>
              <div className="mt-1.5">
                <ServerConnectRow connect={connect} inputCls="flex-1 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none" />
              </div>
            </details>
          )}
          {!hubConfigured && !connect && (
            <p className="text-xs"><Trans>No server connected — connect one under Hosts below</Trans></p>
          )}
        </div>
      </div>
  );

  return (
    <div className="flex flex-col gap-2">
      {/* Status — one chip per share mode; the controls live inline below. */}
      <div
        className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--text-secondary)]"
        data-publish={publishState}
        data-host={running ? 'running' : 'off'}
      >
        <StatusChip tone={running ? 'done' : 'neutral'}>
          {running ? t`hosting` : t`direct off`}
        </StatusChip>
        <StatusChip
          tone={
            publishState === 'connected'
              ? 'done'
              : publishState === 'connecting'
                ? 'progress'
                : publishState === 'failed'
                  ? 'warn'
                  : 'neutral'
          }
        >
          {publishState === 'connected'
            ? t`publishing`
            : publishState === 'connecting'
              ? t`connecting…`
              : publishState === 'failed'
                ? t`publish failed`
                : t`server share off`}
        </StatusChip>
      </div>
      {shareBody}
    </div>
  );
}

/**
 * A paired embedded host — name, identity, live connection state. The
 * pairing IS the sign-in, so "connected" means: refresh token held,
 * access token minting, authority channel up.
 */
function PairedHostCard({
  device,
  auth,
  isAuthority,
  onOpenRemoteSession,
}: {
  device: RemoteDeviceRef;
  auth: RemoteAuthSnap;
  /** The publish-authority host — only it shows the publishing state line. */
  isAuthority?: boolean;
  onOpenRemoteSession?: () => void;
}) {
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const platform = useShellPlatform();
  const forget = () => {
    if (platform.remoteAuth?.forgetDevice) {
      const rest = pairedDevices(settings).filter((d) => d.hostId !== device.hostId);
      // The authority host is the roster's first entry when no OIDC
      // issuer is set — forgetting it must not leave the publish axis
      // pointing at a pairing that no longer exists.
      const wasAuthority =
        !settings.remoteAuthIssuer && pairedDevices(settings)[0]?.hostId === device.hostId;
      // Settings first: the mobile forgetDevice wipes the stored pairing
      // and reloads the page — a later updateSettings would never run and
      // the forgotten host would resurrect from settings.
      updateSettings({
        remoteDevices: rest.length ? rest : undefined,
        remoteDevice: undefined,
        ...(wasAuthority
          ? { remoteServer: undefined, remoteAuthorityUrl: undefined }
          : {}),
      });
      // Multi-host: drop just this pairing — its keychain refresh token
      // plus the roster entry; the other hosts (and the publish axis)
      // stay.
      void platform.remoteAuth.forgetDevice(device.hostId);
    } else if (platform.signOut) {
      // Web/mobile: the pairing lives outside the settings blob —
      // sign-out clears the session and lands on Change server.
      void platform.signOut();
    } else {
      updateSettings({
        remoteServer: undefined,
        remoteAuthorityUrl: undefined,
        remoteAuthIssuer: undefined,
        remoteAuthClientId: undefined,
        remoteDevice: undefined,
        remoteDevices: undefined,
      });
    }
  };
  const statusStore = platform.remoteAuthorityStatus;
  const subscribe = useCallback(
    (cb: () => void) => statusStore?.subscribe(cb) ?? (() => {}),
    [statusStore],
  );
  const get = useCallback(() => statusStore?.get() ?? IDLE_PUBLISH, [statusStore]);
  const publish = useSyncExternalStore(subscribe, get);
  // Per-host control-channel probe: the global auth snapshot is the
  // authority's session — each card mints an access token against its own
  // host. Re-checked periodically — pairing outlives reachability.
  const [hostAuth, setHostAuth] = useState<'checking' | 'connected' | 'error' | null>(null);
  useEffect(() => {
    const getToken = platform.remoteAuth?.getAccessToken;
    if (!getToken) return; // platforms without per-host mint keep the global prop
    let alive = true;
    setHostAuth('checking');
    const probe = () => {
      getToken(device.hostId)
        .then((tok) => alive && setHostAuth(tok ? 'connected' : 'error'))
        .catch(() => alive && setHostAuth('error'));
    };
    probe();
    const iv = setInterval(probe, 15_000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [platform, device.hostId]);

  // Session-channel health — live/lost /ws sockets on this host, distinct
  // from the control probe above.
  const channels = platform.remoteChannels;
  const conn = useSyncExternalStore(
    useCallback(
      (cb: () => void) => channels?.subscribe(cb) ?? (() => {}),
      [channels],
    ),
    useCallback(() => channels?.get(device.hostId), [channels, device.hostId]),
  );
  return (
    <div className="flex flex-col gap-1.5 rounded border border-[var(--border)] p-2.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="font-medium text-[var(--text-primary)]">{device.name || device.url}</span>
        <span className="text-xs text-[var(--text-secondary)]">{device.hostId}</span>
        <span className="ml-auto flex items-center gap-2">
          <StatusChip
            tone={
              hostAuth === 'connected' || (hostAuth === null && auth.state === 'signedIn')
                ? 'done'
                : hostAuth === 'error' || (hostAuth === null && auth.state === 'error')
                  ? 'warn'
                  : 'neutral'
            }
          >
            {hostAuth
              ? hostAuth === 'connected'
                ? t`connected`
                : hostAuth === 'error'
                  ? t`unreachable`
                  : t`checking…`
              : auth.state === 'signedIn'
                ? t`connected`
                : auth.state === 'error'
                  ? (auth.error ?? auth.state)
                  : auth.state}
          </StatusChip>
          <button
            type="button"
            className="underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)] hover:decoration-solid"
            onClick={forget}
          >
            <Trans>Forget</Trans>
          </button>
        </span>
      </div>
      <div className="select-all break-all text-xs text-[var(--text-secondary)]">{device.url}</div>
      <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
        <span>
          {t`this device is ${device.deviceId} · tokens renew automatically`}
        </span>
        {isAuthority && publish.state !== 'idle' && (
          <StatusChip
            tone={
              publish.state === 'connected'
                ? 'done'
                : publish.state === 'connecting'
                  ? 'progress'
                  : 'warn'
            }
          >
            {publish.state === 'connected'
              ? t`publishing`
              : publish.state === 'connecting'
                ? t`connecting…`
                : t`publish failed`}
          </StatusChip>
        )}
        {conn && (conn.open.length + conn.connecting.length + conn.lost.length) > 0 && (
          <StatusChip
            tone={conn.lost.length ? 'warn' : conn.connecting.length ? 'progress' : 'done'}
          >
            {[
              conn.open.length ? t`${conn.open.length} live` : null,
              conn.connecting.length ? t`opening…` : null,
              conn.lost.length ? t`${conn.lost.length} lost` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </StatusChip>
        )}
      </div>
      {onOpenRemoteSession && (
        <div>
          <button
            type="button"
            data-remote-open={device.hostId}
            className="rounded border border-[var(--border)] px-2 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            onClick={onOpenRemoteSession}
          >
            <Trans>Open remote session</Trans>
          </button>
        </div>
      )}
    </div>
  );
}

/** Mobile-only: pair this device to a host — the Wi-Fi discovery list,
 *  camera QR scan, and pair-link/address field. Absent entirely when the
 *  platform offers no `mobilePairing` (desktop, browser). */
function MobilePairingSection() {
  const { t } = useLingui();
  const pairing = shellPlatform()?.mobilePairing;
  return pairing ? <MobilePairingInner pairing={pairing} t={t} /> : null;
}

function MobilePairingInner({
  pairing,
  t,
}: {
  pairing: NonNullable<ShellPlatform['mobilePairing']>;
  t: ReturnType<typeof useLingui>['t'];
}) {
  const { settings } = useSettings();
  const [desktops, setDesktops] = useState<AnnouncedDesktop[]>([]);
  const [scanning, setScanning] = useState(false);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyName = desktops.find((d) => (d.desktopId ?? d.server) === busy)?.name;
  // A host this device already paired with is not a pairing offer — hide
  // it from the discovery list (matched by identity or any known address).
  const discovered = useMemo(() => {
    const paired = pairedDevices(settings);
    if (!paired.length) return desktops;
    const hostIds = new Set(paired.map((d) => d.hostId).filter(Boolean));
    const hosts = new Set(
      paired.flatMap((d) => [d.url, ...(d.endpoints ?? [])]).map(urlHost).filter(Boolean),
    );
    return desktops.filter(
      (d) =>
        !(d.desktopId && hostIds.has(d.desktopId)) &&
        !(d.serverId && hostIds.has(d.serverId)) &&
        !hosts.has(urlHost(d.server)),
    );
  }, [desktops, settings]);

  const scanWifi = useCallback(() => {
    if (!pairing.discover) return;
    setScanning(true);
    pairing.discover()
      .then(setDesktops)
      .catch(() => setDesktops([]))
      .finally(() => setScanning(false));
  }, [pairing]);
  useEffect(scanWifi, [scanWifi]);

  const pair = (input: string, label: string) => {
    setBusy(label);
    setError(null);
    pairing
      .pair(input)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  };
  const scanCode = () => {
    if (!pairing.scanCode) return;
    setError(null);
    pairing.scanCode()
      .then((code) => {
        if (code) pair(code, 'qr');
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3" aria-busy={busy !== null}>
      {busy !== null && (
        <div className="flex items-center gap-2 rounded border border-[var(--hairline)] bg-[var(--fill-1)] px-2.5 py-2" role="status">
          <LoaderCircle aria-hidden className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
          <span className="text-[13px] font-medium text-[var(--text-primary)]">
            {busyName ? t`Connecting to ${busyName}…` : t`Connecting…`}
          </span>
        </div>
      )}
      <span className={`text-[13px] text-[var(--text-secondary)] ${busy ? 'opacity-50' : ''}`}>
        <Trans>Turn on Remote in axn-term on your computer, then pick it here.</Trans>
      </span>
      {pairing.discover && (
        <div className={`flex flex-col gap-1.5 ${busy ? 'opacity-50' : ''}`}>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              <Trans>On this Wi-Fi</Trans>
            </span>
            <button
              type="button"
              onClick={scanWifi}
              disabled={scanning}
              className="flex items-center gap-1 text-[11px] text-[var(--accent)] disabled:opacity-60"
            >
              <RefreshCw aria-hidden className={`h-3 w-3 ${scanning ? 'motion-safe:animate-spin' : ''}`} />
              {scanning ? t`Looking…` : t`Look again`}
            </button>
          </div>
          {discovered.length ? (
            <ul className="flex flex-col gap-1.5">
              {discovered.map((d) => (
                <li key={d.desktopId ?? d.server}>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => pair(d.server, d.desktopId ?? d.server)}
                    className="flex w-full items-center gap-2.5 rounded border border-[var(--border)] px-2.5 py-2 text-left hover:bg-[var(--surface-hover)] disabled:opacity-60"
                  >
                    <Monitor aria-hidden strokeWidth={1.5} className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[13px] font-medium">{d.name ?? 'Desktop'}</span>
                      <span className="truncate text-[11px] text-[var(--text-secondary)]">
                        {new URL(d.server).host}
                      </span>
                    </span>
                    {busy === (d.desktopId ?? d.server) ? (
                      <span className="text-[11px] text-[var(--text-secondary)]"><Trans>Connecting…</Trans></span>
                    ) : (
                      <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                    )}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-[var(--text-secondary)]">
              {scanning ? (
                <Trans>Looking for desktops…</Trans>
              ) : desktops.length ? (
                <Trans>Every desktop found here is already paired.</Trans>
              ) : (
                <Trans>No desktop found on this Wi-Fi. Check that Remote is on and both devices use the same network.</Trans>
              )}
            </p>
          )}
        </div>
      )}
      {pairing.scanCode && (
        <button
          type="button"
          onClick={scanCode}
          disabled={busy !== null}
          className={`flex items-center justify-center gap-2 rounded px-3 py-2 text-[13px] font-medium disabled:opacity-60 ${
            discovered.length
              ? 'border border-[var(--border)] hover:bg-[var(--surface-hover)]'
              : 'bg-[var(--accent)] text-[var(--text-inverted)] hover:opacity-90'
          }`}
        >
          <QrCode aria-hidden className="h-4 w-4" />
          {busy === 'qr' ? t`Connecting…` : t`Scan QR code`}
        </button>
      )}
      <form
        className={`flex gap-2 ${busy ? 'opacity-50' : ''}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (address.trim() && !busy) pair(address, 'address');
        }}
      >
        <input
          type="text"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          value={address}
          onChange={(e) => setAddress(e.currentTarget.value)}
          placeholder="https://term.example.com or axn-term://pair#…"
          aria-label={t`Server address or pairing link`}
          className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
        />
        <button
          type="submit"
          disabled={!address.trim() || busy !== null}
          className={authBtnCls}
        >
          {busy === 'address' ? '…' : <Trans>Connect</Trans>}
        </button>
      </form>
      {error ? (
        <p role="alert" className="text-xs text-[var(--error,#e5534b)]">{error}</p>
      ) : null}
    </div>
  );
}

function RemoteConsoleView({
  openSession,
}: {
  openSession?: (opts?: { remote?: boolean | string; name?: string }) => string | undefined;
}) {
  const console_ = shellPlatform()?.remoteConsole;
  const snap = useSyncExternalStore(
    console_?.subscribe ?? (() => () => {}),
    console_?.get ?? (() => IDLE_SNAPSHOT),
  );
  const paused = snap.paused === true;
  const viewers = viewerIds(snap);
  const live = snap.state === 'ready' || snap.state === 'connected';
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const platform = useShellPlatform();
  const remoteAuth = platform.remoteAuth;
  const auth = useSyncExternalStore(
    remoteAuth?.subscribe ?? NO_SUBSCRIBE,
    remoteAuth?.get ?? (() => SIGNED_OUT_AUTH),
  );

  const inputCls =
    'min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none';
  const rowCls = 'flex items-center gap-2';
  const labelCls = 'w-28 shrink-0 text-[13px] text-[var(--text-secondary)]';

  const remoteServer = platform.remoteServer;
  const connect = platform.remoteServer?.connect;
  const devices = pairedDevices(settings).filter((d) => !d.self);
  const [setupOpen, setSetupOpen] = useState(false);
  const configSection = (
    <div>
      <SetupSteps auth={auth} remoteAuth={remoteAuth} inputCls={inputCls} />
      <div className="mt-4 flex flex-col gap-1.5">
        <details
          className="mt-1"
          // Hand-configured setups (no discovery server) keep their fields
          // in view; with a server they are derived and tucked away.
          open={!remoteServer || (!settings.remoteServer && Boolean(settings.remoteAuthorityUrl))}
        >
          <summary className="cursor-pointer select-none text-xs text-[var(--text-secondary)]">
            <Trans>Advanced</Trans>
          </summary>
          <div className="mt-1.5 flex flex-col gap-1.5">
            <div className={rowCls}>
              <span className={labelCls}><Trans>Hub URL</Trans></span>
              <input
                type="text"
                value={settings.remoteAuthorityUrl ?? ''}
                onChange={(e) =>
                  updateSettings({ remoteAuthorityUrl: e.currentTarget.value || undefined })
                }
                placeholder="ws://<gateway>:<port>/remote"
                className={inputCls}
              />
            </div>
            <div className={rowCls}>
              <span className={labelCls}><Trans>User token</Trans></span>
              <input
                type="text"
                value={settings.remoteAuthorityToken ?? ''}
                onChange={(e) =>
                  updateSettings({ remoteAuthorityToken: e.currentTarget.value || undefined })
                }
                placeholder="optional"
                className={inputCls}
              />
            </div>
            <div className={rowCls}>
              <span className={labelCls}><Trans>OIDC issuer</Trans></span>
              <input
                type="text"
                value={settings.remoteAuthIssuer ?? ''}
                onChange={(e) =>
                  updateSettings({ remoteAuthIssuer: e.currentTarget.value || undefined })
                }
                placeholder="https://<host>:<port>/realms/axn-term"
                className={inputCls}
              />
            </div>
            <div className={rowCls}>
              <span className={labelCls}><Trans>OIDC client</Trans></span>
              <input
                type="text"
                value={settings.remoteAuthClientId ?? ''}
                onChange={(e) =>
                  updateSettings({ remoteAuthClientId: e.currentTarget.value || undefined })
                }
                placeholder="axn-term-desktop (default)"
                className={inputCls}
              />
            </div>
          </div>
        </details>
      </div>
      {remoteServer && settings.remoteServer ? (
        <PhonePairing link={remoteServer.pairingLink(settings.remoteServer)} />
      ) : null}
    </div>
  );

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[var(--bg)] p-4 text-[var(--text-primary)]">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">
            {devices.length === 1
              ? t`Remote — paired with ${devices[0].name ?? devices[0].url}`
              : devices.length > 1
                ? t`Remote — ${devices.length} paired hosts`
                : snap.role === 'authority' && live
                  ? t`Remote — this machine is the host`
                  : snap.role === 'viewer'
                    ? t`Remote — viewing`
                    : t`Remote`}
          </div>
          <div className="text-[13px] text-[var(--text-secondary)]">
            {snap.hostName && <span>{snap.hostDevice ? `${snap.hostDevice} · ` : ''}{snap.hostName} · </span>}
            {stateLabel(snap)}
            {snap.error && <span className="text-[var(--error,#e5534b)]"> — {snap.error}</span>}
          </div>
        </div>
        {snap.role === 'viewer' && console_?.setViewportPaused && (
          <button
            type="button"
            onClick={() => console_?.setViewportPaused?.(!paused)}
            className="rounded border border-[var(--border)] px-2 py-1 text-[13px] hover:bg-[var(--surface-hover)]"
          >
            {paused ? <Trans>Resume viewport</Trans> : <Trans>Pause viewport</Trans>}
          </button>
        )}
      </div>

      {/* Mirrored sessions this account owns — pick one when several
          desktops publish (viewer only). */}
      {snap.role === 'viewer' && snap.sessions && snap.sessions.length > 1 && (
        <>
          <div className="mb-3 text-[13px] font-medium text-[var(--text-secondary)]">
            <Trans>Sessions ({snap.sessions.length})</Trans>
          </div>
          <div className="mb-5 flex flex-wrap gap-1.5">
            {snap.sessions.map(({ id, online }) => (
              <button
                key={id}
                type="button"
                disabled={!online}
                data-tip={online ? undefined : t`Offline — the desktop went away`}
                onClick={() => console_?.chooseSession?.(id)}
                className={`rounded border px-2 py-0.5 text-[13px] ${
                  id === snap.sessionId
                    ? 'border-[var(--accent)]/40 bg-[var(--accent)]/10 text-[var(--accent)]'
                    : 'border-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                } ${online ? '' : 'cursor-not-allowed opacity-40'}`}
              >
                {id.includes('/') ? id.slice(id.indexOf('/') + 1) : id}
                {!online ? ` · ${t`offline`}` : ''}
              </button>
            ))}
          </div>
        </>
      )}

      {/* ── This device ── host controls on desktop; role line on
          web/phone (viewer or local shell) ─── */}
      <div className="mb-2 text-[13px] font-medium text-[var(--text-secondary)]">
        <Trans>This device</Trans>
      </div>
      {platform.host ? (
        <ShareDeviceSection />
      ) : (
        <div className="mb-2 text-[13px] text-[var(--text-secondary)]">
          {snap.role === 'viewer' ? (
            <Trans>Viewer{snap.selfViewerId ? ` · ${snap.selfViewerId}` : ''}</Trans>
          ) : platform.localShell ? (
            <Trans>Local shell</Trans>
          ) : (
            <Trans>Client — this device connects out only</Trans>
          )}
        </div>
      )}

      {/* ── Hosts ── this machine's outbound connections ─────────── */}
      <div className="mb-2 mt-5 flex items-center justify-between text-[13px] font-medium text-[var(--text-secondary)]">
        <Trans>Hosts</Trans>
        {connect && (
          <button type="button" className={authBtnCls} onClick={() => setSetupOpen(true)}>
            {devices.length > 0 ? <Trans>Add host…</Trans> : <Trans>Set up remote…</Trans>}
          </button>
        )}
      </div>
      {devices.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {devices.map((device, i) => (
            <PairedHostCard
              key={device.hostId}
              device={device}
              auth={auth}
              isAuthority={i === 0}
              onOpenRemoteSession={
                // openSession routes by host: the attached mirror goes
                // through the shared model (/vm/openSession), hosted
                // servers get a routed remote-stamped session.
                openSession
                  ? () => openSession({ remote: device.hostId, name: device.name })
                  : undefined
              }
            />
          ))}
        </div>
      ) : snap.role === 'viewer' ? (
        // Client view: where this device is attached to + account sign-out.
        // The host config form is meaningless here (it configures publishing).
        <div className="flex flex-col gap-1.5 text-[13px] text-[var(--text-secondary)]">
          {snap.authorityUrl && (
            <div className="select-all break-all">{snap.authorityUrl}</div>
          )}
          {snap.hostName && (
            <div>
              {snap.hostDevice ? `${snap.hostDevice} · ` : ''}{snap.hostName}
            </div>
          )}
          {snap.sessionId && (
            <div>
              <Trans>Session: {snap.sessionId.includes('/') ? snap.sessionId.slice(snap.sessionId.indexOf('/') + 1) : snap.sessionId}</Trans>
            </div>
          )}
          {platform.signOut && (
            <div className="mt-1">
              <button
                type="button"
                className={authBtnCls}
                onClick={() => platform.signOut?.()}
              >
                <Trans>Sign out</Trans>
              </button>
            </div>
          )}
        </div>
      ) : connect ? (
        <p className="text-[13px] text-[var(--text-secondary)]">
          <Trans>No remote hosts — pair one or connect a server.</Trans>
        </p>
      ) : (
        // No `connect` (web/hand-configured) — the setup stays inline.
        configSection
      )}
      {platform.mobilePairing && (
        <div className="mt-3">
          <MobilePairingSection />
        </div>
      )}
      {setupOpen && connect && (
        <RemoteModal title={t`Remote setup`} onClose={() => setSetupOpen(false)}>
          {configSection}
        </RemoteModal>
      )}

      {/* ── Devices ── live viewers on this account's sessions ────── */}
      <div className="mb-3 mt-5 text-[13px] font-medium text-[var(--text-secondary)]">
        <Trans>Devices: {viewers.length}</Trans>
      </div>
      <div className="mb-5 flex flex-wrap gap-1.5">
        {console_ && snap.role === 'authority' && live && (
          <span className="rounded border border-[var(--accent)]/40 bg-[var(--accent)]/10 px-2 py-0.5 text-[13px] text-[var(--accent)]">
            <Trans>This machine is the host</Trans>
          </span>
        )}
        {viewers.map((id) => (
          <span
            key={id}
            className={`rounded border px-2 py-0.5 text-[13px] ${
              id === snap.selfViewerId
                ? 'border-[var(--accent)]/40 bg-[var(--accent)]/10 text-[var(--accent)]'
                : 'border-[var(--border)] text-[var(--text-secondary)]'
            }`}
          >
            {viewerLabel(id, snap, t)}
          </span>
        ))}
        {viewers.length === 0 && snap.role === 'viewer' && (
          <span className="text-[13px] text-[var(--text-secondary)]">
            {live ? <Trans>only this device, not viewing a session</Trans> : <Trans>no clients</Trans>}
          </span>
        )}
      </div>
    </div>
  );
}

export const remoteLinkPlugin: SessionViewPlugin = {
  id: 'remote-link',
  title: 'Remote',
  version: '0.2.0',
  defaultEnabled: true,
  pinned: true,
  renderRail: ({ viewActive, toggleView }) => (
    <RemoteRailItem active={viewActive} onToggle={toggleView} />
  ),
  renderView: (ctx) => <RemoteConsoleView openSession={ctx.openSession} />,
  sessionFields: [
    {
      id: 'viewers',
      label: 'Remote viewers',
      kind: 'inline',
      zone: 'title',
      value: (ctx) => <RemoteConstraintChip session={ctx.session} />,
      tip: (ctx) => {
        const snap = shellPlatform()?.remoteConsole?.get();
        const info = snap ? constrainedByViewer(snap, ptyIdOf(ctx.session)) : null;
        return info
          ? `⇲ ${info.cols}×${info.rows} — shared with ${info.names.join(', ')}`
          : null;
      },
    },
  ],
};
