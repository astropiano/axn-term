import { useCallback, useEffect, useId, useMemo, useReducer, useState, useSyncExternalStore, type ReactNode } from 'react';
import { renderSVG } from 'uqr';

import { shellPlatform, type HostDevice, type HostHistoryEntry, type HostStatus, type PairIssue, type ShellPlatform } from '../../platform';
import { useShellPlatform } from '../../services';
import { useSettings } from '../../SettingsProvider';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronRight, Circle, CircleCheck, CircleX, Cloud, Globe, LoaderCircle, Minus, Monitor, MonitorSmartphone, Plus, QrCode, RefreshCw, Server, Smartphone, Wifi } from 'lucide-react';
import { secondaryButtonClass } from '../chromeStyles';
import { PanelHeader, PanelHeaderSpacer } from '../PanelHeader';
import { RailItem } from '../RailItem';
import { StatusChip } from '../StatusChip';
import { PublishPanelStatus } from '../PanelStatusSection';
import { RemoteIcon } from './remoteIcon';
import {
  Card,
  CardNote,
  CopyButton,
  ErrorText,
  Fact,
  ghostBtn,
  Lead,
  Mono,
  primaryBtn,
  quietBtn,
  Row,
  secondaryBtn,
  Section,
  StateText,
  Switch,
  textField,
  type Tone,
} from '../pageParts';
import type { AnnouncedDesktop, RemoteConsoleSnapshot } from '@axn-term/session-backend';
import type { SessionViewPlugin } from './plugin';
import { pairedDevices, type AppSettings, type RemoteDeviceRef } from '../../themes';
import { ptyIdOf, type ShellSession } from '../../types';
import { Fold, surfaceRef } from '../../motion';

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
      remoteDevices: undefined,
      ...(settings.remoteAuthIssuer
        ? {}
        : { remoteServer: undefined, remoteAuthorityUrl: undefined }),
    });
  };
  if (auth.state === 'signedIn') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-[var(--text-secondary)]">
          <Trans>Signed in as {auth.user ?? ''}</Trans>
        </span>
        <button
          type="button"
          className={secondaryBtn}
          onClick={() => void onSignOut()}
        >
          <Trans>Sign out</Trans>
        </button>
      </div>
    );
  }
  if (auth.state === 'pending') {
    return (
      <div className="flex flex-col gap-2">
        <span className="text-xs text-[var(--text-secondary)]">
          <Trans>Confirm this code in the browser to finish signing in:</Trans>
        </span>
        <code className="self-start select-all rounded-[var(--radius-md)] bg-[var(--fill-1)] px-3 py-1.5 font-mono text-base tracking-widest text-[var(--text-primary)]">
          {auth.userCode ?? ''}
        </code>
        {auth.verificationUri ? (
          <span className="select-all break-all text-[11px] text-[var(--text-secondary)]">
            {auth.verificationUri}
          </span>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={secondaryBtn}
            disabled={!canSignIn}
            onClick={() => void remoteAuth.signIn()}
          >
            <Trans>Sign in…</Trans>
          </button>
          <button
            type="button"
            className={secondaryBtn}
            onClick={() => void onSignOut()}
          >
            <Trans>Cancel</Trans>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={secondaryBtn}
        disabled={!canSignIn}
        onClick={() => void remoteAuth.signIn()}
      >
        <Trans>Sign in…</Trans>
      </button>
      {auth.state === 'error' ? (
        <span className="text-xs text-[var(--red)]">{auth.error}</span>
      ) : canSignIn ? (
        <span className="text-xs text-[var(--text-secondary)]"><Trans>Not signed in</Trans></span>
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
        // explicit "Open session" button on the host card inside.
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
          {devices.slice(0, settings.remoteMaxRemotes ?? 3).map((d) => {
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
      ref={surfaceRef('dialog')}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={title}
        className="flex max-h-[85vh] w-[30rem] max-w-[92vw] flex-col overflow-hidden rounded-[var(--radius-xl)] bg-[var(--elevated)] p-5 shadow-[var(--shadow-pop)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">{title}</h2>
          <button type="button" className={secondaryBtn} onClick={onClose}>
            <Trans>Close</Trans>
          </button>
        </div>
        <div className="-mx-1 min-h-0 overflow-y-auto px-1 pb-1">{children}</div>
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
            className="absolute -right-1.5 -top-1.5 h-3.5 w-3.5 rounded-full bg-[var(--chrome)] text-[var(--red)]"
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
  if (state === 'failed') return <CircleX aria-hidden className={`${cls} text-[var(--red)]`} />;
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
      <div className={`flex min-w-0 flex-1 flex-col gap-1.5 ${last ? '' : 'pb-5'}`}>
        <span className="text-[13px] font-semibold leading-4 text-[var(--text-primary)]">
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
}: {
  connect: (input: string, current?: AppSettings) => Promise<Partial<AppSettings>>;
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
          className={textField}
          aria-label={t`Server address or pairing link`}
        />
        <button type="submit" className={secondaryBtn} disabled={!draft.trim() || busy}>
          {busy ? <Trans>Connecting…</Trans> : <Trans>Connect</Trans>}
        </button>
      </form>
      {error ? (
        <p role="alert" className="break-words text-xs text-[var(--red)]">{error}</p>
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
}: {
  auth: RemoteAuthSnap;
  remoteAuth?: RemoteAuthActions;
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
          <ServerConnectRow connect={connect} />
        ) : (
          <p className="break-all text-xs text-[var(--text-secondary)]">
            {hub ?? t`not connected`}
          </p>
        )}
        {hubReachable === false ? (
          <p role="alert" className="break-words text-xs text-[var(--red)]">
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
          <p role="alert" className="break-words text-xs text-[var(--red)]">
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
      ref={surfaceRef('dialog')}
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
  const [zoomed, setZoomed] = useState(false);
  const svg = useMemo(() => {
    if (!link) return null;
    try {
      return renderSVG(link, { border: 2, whiteColor: '#ffffff', blackColor: '#000000' });
    } catch {
      return null;
    }
  }, [link]);
  if (!link) return null;
  return (
    <div className="mt-6">
      <div className="mb-3 text-[13px] font-semibold text-[var(--text-primary)]">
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
            <CopyButton text={link} label={t`Copy link`} name={t`Copy link`} />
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
function ShareDeviceSection({
  deviceName,
  viewerCount,
  viewing,
  onServerSetup,
}: {
  deviceName?: string;
  /** Devices viewing this one's sessions right now, for the headline. */
  viewerCount: number;
  /** The live-viewer section — sits between the ways in and the roster. */
  viewing: ReactNode;
  /** Opens the server setup; absent on platforms that can't connect. */
  onServerSetup?: () => void;
}) {
  const { t } = useLingui();
  const platform = useShellPlatform();
  const host = platform.host;
  const { settings, updateSettings } = useSettings();
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [issue, setIssue] = useState<PairIssue | null>(null);
  const [devices, setDevices] = useState<HostDevice[]>([]);
  const [history, setHistory] = useState<HostHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busy, setBusy] = useState(false);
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
  const hubConfigured = Boolean(settings.remoteAuthorityUrl);
  // The publish axis can be this device's own sidecar — "publish while
  // hosting" writes it via the self-pairing. Calling the machine a
  // server reads like an external host got connected.
  const selfHostId = pairedDevices(settings).find((d) => d.self)?.hostId;
  const selfDeviceId = pairedDevices(settings).find((d) => d.self)?.deviceId;
  // Devices in use first; the sort is stable, so each half keeps its order.
  const roster = [...devices].sort(
    (a, b) => Number(isDeviceActive(b, now)) - Number(isDeviceActive(a, now)),
  );
  // Both ids are absent on a hand-configured hub — that is not "self".
  const ownHub = selfHostId !== undefined && settings.remoteServer?.id === selfHostId;
  const serverLabel =
    settings.remoteServer?.name ??
    urlHost(settings.remoteAuthorityUrl ?? '') ??
    settings.remoteAuthorityUrl ??
    '';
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
      .then((next) => {
        // The clock only ticks slowly until a link is up — start it fresh.
        setNow(Date.now());
        setIssue(next);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const revoke = (id: string) =>
    host.revokeDevice(id).then(refresh).catch(() => refresh());

  const pairing = issue !== null && remaining > 0;
  const live = publishState === 'connected';
  const publishError =
    publishOn && !needSignIn && publishState !== 'connected' && publishState !== 'connecting'
      ? publish.error
      : undefined;
  const publishTone: Tone = live
    ? 'ok'
    : publishState === 'connecting'
      ? 'busy'
      : publishState === 'failed' || needSignIn
        ? 'bad'
        : 'off';
  const publishText = live
    ? t`Publishing`
    : publishState === 'connecting'
      ? t`Connecting…`
      : needSignIn
        ? t`Sign-in needed`
        : publishState === 'failed'
          ? t`Failed`
          : t`Waiting`;

  return (
    <>
      <Lead title={running || live ? t`This device is shared` : t`This device is private`}>
        {running && live && !ownHub ? (
          <Trans>On your network and through a server.</Trans>
        ) : running ? (
          <Trans>On your network.</Trans>
        ) : live && !ownHub ? (
          <Trans>Through a server.</Trans>
        ) : live ? null : (
          <Trans>Turn on a way in to open your sessions from a phone or another computer.</Trans>
        )}
        {viewerCount > 0 ? (
          <>
            {' '}
            <Plural value={viewerCount} one="# device is viewing." other="# devices are viewing." />
          </>
        ) : null}
      </Lead>

      <Section title={<Trans>This device</Trans>} note={deviceName}>
        {/* The state of both ways in, for tests that must not read copy. */}
        <div data-publish={publishState} data-host={running ? 'running' : 'off'}>
          <Card>
            <Row
              icon={<Wifi />}
              on={running}
              title={<Trans>Direct</Trans>}
              detail={<Trans>Devices on your network pair straight to this machine</Trans>}
              trailing={
                <>
                  {running ? <StateText tone="ok">{t`Hosting`}</StateText> : null}
                  <Switch checked={running} disabled={busy} label={t`Direct hosting`} onChange={toggle} />
                </>
              }
            >
              {running && status?.url ? (
                <div className="-my-1.5 flex min-w-0 items-center gap-1">
                  <Mono>{status.url}</Mono>
                  <CopyButton text={status.url} name={t`Copy address`} />
                </div>
              ) : null}
              {/* Auto-start stays reachable while it is set, so a host that
                  failed to come up can still be told not to try again. */}
              {running || settings.hostAutoStart ? (
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
                  {running ? (
                    pairing ? (
                      <button type="button" className={secondaryBtn} onClick={() => setIssue(null)}>
                        <Trans>Hide code</Trans>
                      </button>
                    ) : (
                      <button type="button" className={primaryBtn} disabled={busy} onClick={mint}>
                        <QrCode aria-hidden className="h-3.5 w-3.5" />
                        <Trans>Pair a device</Trans>
                      </button>
                    )
                  ) : null}
                  <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] pointer-coarse:min-h-10">
                    <input
                      type="checkbox"
                      className="accent-[var(--accent)]"
                      checked={Boolean(settings.hostAutoStart)}
                      onChange={(e) => updateSettings({ hostAutoStart: e.target.checked || undefined })}
                    />
                    <Trans>Start when axn-term opens</Trans>
                  </label>
                </div>
              ) : null}
              {error ? <ErrorText>{error}</ErrorText> : null}
              {pairing ? (
                <div className="flex flex-wrap items-start gap-4 rounded-[var(--radius-lg)] bg-[var(--bg)] p-3.5 shadow-[inset_0_0_0_1px_var(--hairline)]">
                  {qr ? (
                    <button
                      type="button"
                      aria-label={t`Pairing code — click to enlarge`}
                      data-tip={t`Click to enlarge for scanning`}
                      onClick={() => setQrZoomed(true)}
                      className="shrink-0 cursor-zoom-in overflow-hidden rounded-[var(--radius-md)] bg-white p-1 [&_svg]:block [&_svg]:h-40 [&_svg]:w-40"
                      // uqr returns a self-contained <svg>; the link is the only input.
                      dangerouslySetInnerHTML={{ __html: qr }}
                    />
                  ) : null}
                  <div className="flex min-w-0 flex-[1_1_13rem] flex-col gap-2">
                    <div className="text-[13px] font-semibold">
                      <Trans>Scan with the axn-term app</Trans>
                    </div>
                    <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                      <Trans>Or paste the link into Remote on another computer. It works once.</Trans>
                    </p>
                    <Mono>{issue.link}</Mono>
                    <div className="flex flex-wrap items-center gap-3">
                      <CopyButton text={issue.link} label={t`Copy link`} name={t`Copy link`} />
                      <span className="text-xs tabular-nums text-[var(--text-secondary)]">
                        <Trans>Expires in {countdown(remaining)}</Trans>
                      </span>
                    </div>
                  </div>
                </div>
              ) : null}
              {pairing && qrZoomed && qr ? <QrZoomModal svg={qr} onClose={() => setQrZoomed(false)} /> : null}
            </Row>

            <Row
              icon={ownHub ? <MonitorSmartphone /> : <Cloud />}
              on={live}
              title={ownHub ? <Trans>Shared sessions</Trans> : <Trans>Through a server</Trans>}
              detail={
                ownHub
                  ? t`Paired devices see the same sessions as this screen`
                  : hubConfigured
                    ? t`${serverLabel} relays your sessions when you are away`
                    : onServerSetup
                      ? t`Reach this device from anywhere through a server you run`
                      : t`No server connected — set one up under Hosts below`
              }
              trailing={
                hubConfigured ? (
                  <>
                    {onServerSetup ? (
                      <button type="button" className={quietBtn} aria-label={t`Server settings`} onClick={onServerSetup}>
                        <Trans>Settings</Trans>
                      </button>
                    ) : null}
                    {publishOn ? <StateText tone={publishTone}>{publishText}</StateText> : null}
                    <Switch
                      checked={publishOn}
                      disabled={busy}
                      label={ownHub ? t`Shared sessions` : t`Publish through a server`}
                      onChange={() => updateSettings({ remoteEnabled: !publishOn })}
                    />
                  </>
                ) : onServerSetup ? (
                  <button type="button" className={secondaryBtn} onClick={onServerSetup}>
                    <Trans>Choose a server</Trans>
                  </button>
                ) : null
              }
            >
              {needSignIn && remoteAuth ? (
                <RemoteAuthRow auth={auth} remoteAuth={remoteAuth} canSignIn={Boolean(settings.remoteAuthIssuer)} />
              ) : null}
              {publishError ? <ErrorText>{publishError}</ErrorText> : null}
            </Row>
          </Card>
        </div>
      </Section>

      {viewing}

      {running || devices.length > 0 || history.length > 0 ? (
        <Section title={<Trans>Paired devices</Trans>}>
          <Card>
            {roster.length === 0 ? (
              <CardNote>
                <Trans>Phones and computers you pair appear here. You can revoke any of them.</Trans>
              </CardNote>
            ) : (
              roster.map((d) => {
                const active = isDeviceActive(d, now);
                const seen = t`Last seen ${relTime(d.lastSeenAt)}`;
                return (
                  <Row
                    key={d.id}
                    icon={<DeviceIcon name={d.name} />}
                    title={
                      <>
                        {d.name}
                        {d.id === selfDeviceId ? (
                          <span className="font-normal text-[var(--text-secondary)]"> · {t`this device`}</span>
                        ) : null}
                      </>
                    }
                    detail={
                      active || !d.expiresAt ? seen : `${seen} · ${t`expires ${relTime(d.expiresAt)}`}`
                    }
                    trailing={
                      <>
                        {active ? <StateText tone="ok">{t`Active`}</StateText> : null}
                        <button type="button" className={quietBtn} onClick={() => void revoke(d.id)}>
                          <Trans>Revoke</Trans>
                        </button>
                      </>
                    }
                  />
                );
              })
            )}
            {history.length > 0 ? (
              <div className="p-1.5">
                <button
                  type="button"
                  className={quietBtn}
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((o) => !o)}
                >
                  <ChevronRight
                    aria-hidden
                    className={`h-3.5 w-3.5 transition-transform duration-[var(--dur-1)] ${historyOpen ? 'rotate-90' : ''}`}
                  />
                  <Trans>History</Trans>
                  <span className="tabular-nums">{history.length}</span>
                </button>
                <Fold open={historyOpen}>
                  <ul className="flex flex-col gap-1.5 px-2.5 pb-2 pt-1.5 text-xs text-[var(--text-secondary)]">
                    {history.map((h) => (
                      <li key={`${h.id}-${h.removedAt}`} className="break-words">
                        <span className="text-[var(--text-primary)]">{h.name}</span>
                        {' · '}
                        {t`last seen ${relTime(h.lastSeenAt)}`}
                        {' · '}
                        {h.reason === 'revoked' ? t`revoked` : t`expired`} {relTime(h.removedAt)}
                      </li>
                    ))}
                  </ul>
                </Fold>
              </div>
            ) : null}
          </Card>
        </Section>
      ) : null}
    </>
  );
}

/** `4:05` — how long a pairing link still works. */
const countdown = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

const PLATFORM_NAMES: Record<string, string> = { android: 'Android', ios: 'iOS' };

/** Phone or computer, guessed from what the device calls itself. */
function DeviceIcon({ name, platform }: { name?: string; platform?: string }) {
  return /android|ios|iphone|ipad|phone|pixel|galaxy|mobile/i.test(`${platform ?? ''} ${name ?? ''}`) ? (
    <Smartphone />
  ) : (
    <Monitor />
  );
}

/**
 * A paired embedded host — name, identity, live connection state. The
 * pairing IS the sign-in, so "connected" means: refresh token held,
 * access token minting, authority channel up.
 */
/** Forget one paired host — roster entry, stored pairing, and the rail
 *  selection when it pointed at it. Shared by the host card's Forget and
 *  the pairing cap dialog's Remove. */
function useForgetDevice(): (device: RemoteDeviceRef) => void {
  const { settings, updateSettings } = useSettings();
  const platform = useShellPlatform();
  return useCallback(
    (device: RemoteDeviceRef) => {
      if (platform.selectedRemote?.get() === device.hostId)
        platform.selectedRemote.select(null);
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
          remoteDevices: undefined,
        });
      }
    },
    [settings, updateSettings, platform],
  );
}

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
  const platform = useShellPlatform();
  const forgetDevice = useForgetDevice();
  const forget = () => forgetDevice(device);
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
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const name = device.name || device.url;
  const failed = hostAuth === 'error' || (hostAuth === null && auth.state === 'error');
  const connected = hostAuth === 'connected' || (hostAuth === null && auth.state === 'signedIn');
  const channelText = conn
    ? [
        conn.open.length ? t`${conn.open.length} live` : null,
        conn.connecting.length ? t`opening…` : null,
        conn.lost.length ? t`${conn.lost.length} lost` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  return (
    <Row
      icon={<Server />}
      title={name}
      detail={
        <>
          <Mono>{urlHost(device.url) ?? device.url}</Mono>
          {channelText ? (
            <span className={conn?.lost.length ? 'text-[var(--red)]' : undefined}> · {channelText}</span>
          ) : null}
        </>
      }
      trailing={
        <>
          <StateText tone={connected ? 'ok' : failed ? 'bad' : hostAuth === 'checking' ? 'busy' : 'off'}>
            {connected
              ? t`Connected`
              : hostAuth === 'error'
                ? t`Unreachable`
                : hostAuth === 'checking'
                  ? t`Checking…`
                  : failed
                    ? (auth.error ?? t`Failed`)
                    : t`Not signed in`}
          </StateText>
          {onOpenRemoteSession ? (
            <button
              type="button"
              data-remote-open={device.hostId}
              className={secondaryBtn}
              onClick={onOpenRemoteSession}
            >
              <Trans>Open session</Trans>
            </button>
          ) : null}
          <button
            type="button"
            className={ghostBtn}
            aria-label={t`Details for ${name}`}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronDown
              aria-hidden
              className={`h-4 w-4 transition-transform duration-[var(--dur-1)] ${open ? 'rotate-180' : ''}`}
            />
          </button>
        </>
      }
    >
      <Fold open={open} id={detailsId} className="flex flex-wrap items-end justify-between gap-3">
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1.5">
            <Fact label={t`Address`}>
              <Mono>{device.url}</Mono>
            </Fact>
            <Fact label={t`Host ID`}>
              <Mono>{device.hostId}</Mono>
            </Fact>
            <Fact label={t`This device`}>
              <Mono>{device.deviceId}</Mono>
            </Fact>
            {isAuthority && publish.state !== 'idle' ? (
              <Fact label={t`Your sessions`}>
                <StateText
                  tone={publish.state === 'connected' ? 'ok' : publish.state === 'connecting' ? 'busy' : 'bad'}
                >
                  {publish.state === 'connected'
                    ? t`Publishing`
                    : publish.state === 'connecting'
                      ? t`Connecting…`
                      : t`Failed`}
                </StateText>
              </Fact>
            ) : null}
          </dl>
          <button type="button" className={secondaryBtn} onClick={forget}>
            <Trans>Forget host</Trans>
          </button>
      </Fold>
    </Row>
  );
}

/** Mobile-only: pair this device to a host — the Wi-Fi discovery list,
 *  camera QR scan, and pair-link/address field. Absent entirely when the
 *  platform offers no `mobilePairing` (desktop, browser). */
function MobilePairingSection() {
  const pairing = shellPlatform()?.mobilePairing;
  return pairing ? <MobilePairingInner pairing={pairing} /> : null;
}

function MobilePairingInner({
  pairing,
}: {
  pairing: NonNullable<ShellPlatform['mobilePairing']>;
}) {
  const { t } = useLingui();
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

  // Roster cap (`remoteMaxRemotes`, default 3): pairing one more asks to
  // remove a host first — the pending pair input retries after removal.
  const cap = settings.remoteMaxRemotes ?? 3;
  const atCap = pairedDevices(settings).filter((d) => !d.self).length >= cap;
  const forgetDevice = useForgetDevice();
  const [capPending, setCapPending] = useState<{ input: string; label: string } | null>(null);

  const pair = (input: string, label: string) => {
    if (atCap) {
      setCapPending({ input, label });
      return;
    }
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
    <Section
      title={<Trans>Add a computer</Trans>}
      action={
        pairing.discover ? (
          <button type="button" onClick={scanWifi} disabled={scanning} className={quietBtn}>
            <RefreshCw aria-hidden className={`h-3.5 w-3.5 ${scanning ? 'motion-safe:animate-spin' : ''}`} />
            {scanning ? t`Looking…` : t`Look again`}
          </button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-2.5" aria-busy={busy !== null}>
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          <Trans>Turn on Remote in axn-term on your computer, then pick it here.</Trans>
        </p>
        {busy !== null ? (
          <div className="flex items-center gap-2 text-[13px] font-medium" role="status">
            <LoaderCircle aria-hidden className="h-4 w-4 shrink-0 text-[var(--accent)] motion-safe:animate-spin" />
            {busyName ? t`Connecting to ${busyName}…` : t`Connecting…`}
          </div>
        ) : null}
        {pairing.discover ? (
          <Card>
            {discovered.length ? (
              <ul className="divide-y divide-[var(--hairline)]">
                {discovered.map((d) => (
                  <li key={d.desktopId ?? d.server}>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => pair(d.server, d.desktopId ?? d.server)}
                      className="flex min-h-14 w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-1)] disabled:opacity-60"
                    >
                      <Monitor aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-semibold">{d.name ?? 'Desktop'}</span>
                        <span className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                          {new URL(d.server).host}
                        </span>
                      </span>
                      <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <CardNote>
                {scanning ? (
                  <Trans>Looking for desktops…</Trans>
                ) : desktops.length ? (
                  <Trans>Every desktop found here is already paired.</Trans>
                ) : (
                  <Trans>No desktop found on this Wi-Fi. Check that Remote is on and both devices use the same network.</Trans>
                )}
              </CardNote>
            )}
          </Card>
        ) : null}
        {pairing.scanCode ? (
          <button
            type="button"
            onClick={scanCode}
            disabled={busy !== null}
            // The code is the way in when Wi-Fi finds nothing; a found
            // computer above is the easier tap.
            className={`${discovered.length ? secondaryBtn : primaryBtn} justify-center`}
          >
            <QrCode aria-hidden className="h-4 w-4" />
            <Trans>Scan QR code</Trans>
          </button>
        ) : null}
        <form
          className="flex gap-2"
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
            placeholder={t`Address or pairing link`}
            aria-label={t`Server address or pairing link`}
            className={textField}
          />
          <button type="submit" disabled={!address.trim() || busy !== null} className={secondaryBtn}>
            <Trans>Connect</Trans>
          </button>
        </form>
        {error ? <ErrorText>{error}</ErrorText> : null}
      </div>
      {capPending ? (
        <RemoteModal title={t`Remove a remote first`} onClose={() => setCapPending(null)}>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            <Trans>
              The rail offers at most {cap} remotes. Forget one below, then
              pair again.
            </Trans>
          </p>
          <Card>
            <ul className="divide-y divide-[var(--hairline)]">
              {pairedDevices(settings)
                .filter((d) => !d.self)
                .map((d) => (
                  <li
                    key={d.hostId}
                    className="flex min-h-12 items-center gap-3 px-3.5 py-2"
                  >
                    <Server aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[13px] font-semibold">{d.name ?? d.hostId}</span>
                      {d.url ? (
                        <span className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                          {urlHost(d.url) ?? d.url}
                        </span>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      className={secondaryBtn}
                      onClick={() => forgetDevice(d)}
                    >
                      <Trans>Forget</Trans>
                    </button>
                  </li>
                ))}
            </ul>
          </Card>
          {!atCap ? (
            <button
              type="button"
              className={`${primaryBtn} justify-center`}
              onClick={() => {
                const pending = capPending;
                setCapPending(null);
                pair(pending.input, pending.label);
              }}
            >
              <Trans>Pair now</Trans>
            </button>
          ) : null}
        </RemoteModal>
      ) : null}
    </Section>
  );
}

/** How many paired remotes the rail offers — the roster cap pairing
 *  enforces (`remoteMaxRemotes`, default 3). */
function RemoteCapRow() {
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const cap = settings.remoteMaxRemotes ?? 3;
  const set = (n: number) =>
    updateSettings({ remoteMaxRemotes: Math.min(9, Math.max(1, n)) });
  const stepCls =
    'flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm,6px)] border border-[var(--hairline)] text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-1)] disabled:opacity-40';
  return (
    <div className="mt-2 flex items-center gap-2 px-1">
      <span className="flex-1 text-xs text-[var(--text-secondary)]">
        <Trans>Remotes in the rail</Trans>
      </span>
      <button
        type="button"
        className={stepCls}
        disabled={cap <= 1}
        aria-label={t`One fewer remote`}
        onClick={() => set(cap - 1)}
      >
        <Minus aria-hidden className="h-3.5 w-3.5" />
      </button>
      <span className="w-4 text-center font-mono text-[13px]">{cap}</span>
      <button
        type="button"
        className={stepCls}
        disabled={cap >= 9}
        aria-label={t`One more remote`}
        onClick={() => set(cap + 1)}
      >
        <Plus aria-hidden className="h-3.5 w-3.5" />
      </button>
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

  const rowCls = 'flex flex-wrap items-center gap-x-2 gap-y-1';
  const labelCls = 'w-24 shrink-0 text-xs text-[var(--text-secondary)]';

  const remoteServer = platform.remoteServer;
  const connect = platform.remoteServer?.connect;
  const devices = pairedDevices(settings).filter((d) => !d.self);
  const [setupOpen, setSetupOpen] = useState(false);
  const configSection = (
    <div>
      <SetupSteps auth={auth} remoteAuth={remoteAuth} />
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
                className={textField}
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
                className={textField}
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
                className={textField}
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
                className={textField}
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

  const viewer = snap.role === 'viewer';
  const hostName = snap.hostName ?? devices[0]?.name;
  const connecting =
    !live && (snap.retrying || snap.state === 'connecting' || snap.state === 'reconnecting');
  const shortSession = (id: string) => (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id);
  // An unpaired phone has no hosts to list — pairing one is the page.
  const onlyPairing = Boolean(platform.mobilePairing) && !viewer && devices.length === 0 && !connect;
  const openSetup = connect ? () => setSetupOpen(true) : undefined;

  // Who is looking at the shared sessions. The host itself isn't an
  // audience; a viewer sees itself in the list, marked as such.
  const audience = viewer ? viewers : viewers.filter((id) => id !== snap.selfViewerId);
  const viewingSection =
    audience.length > 0 ? (
      <Section title={<Trans>Viewing now</Trans>}>
        <Card>
          {audience.map((id) => {
            const count = Object.values(snap.claims).filter((c) => c[id]).length;
            const kind = snap.viewers?.[id]?.platform;
            return (
              <Row
                key={id}
                icon={<DeviceIcon name={snap.viewers?.[id]?.name} platform={kind} />}
                on={id === snap.selfViewerId}
                title={viewerLabel(id, snap, t)}
                detail={kind && (PLATFORM_NAMES[kind.toLowerCase()] ?? kind)}
                trailing={
                  <span className="text-xs text-[var(--text-secondary)]">
                    {count > 0 ? (
                      <Plural value={count} one="# session" other="# sessions" />
                    ) : (
                      <Trans>No session open</Trans>
                    )}
                  </span>
                }
              />
            );
          })}
        </Card>
      </Section>
    ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)] text-[var(--text-primary)]">
      <PanelHeader icon={<Globe />} title={<Trans>Remote</Trans>}>
        <PanelHeaderSpacer />
        {viewer && console_?.setViewportPaused ? (
          <button
            type="button"
            className={secondaryButtonClass}
            aria-pressed={paused}
            data-tip={t`While paused, this screen no longer limits the size of shared terminals`}
            onClick={() => console_?.setViewportPaused?.(!paused)}
          >
            {paused ? <Trans>Resume viewport</Trans> : <Trans>Pause viewport</Trans>}
          </button>
        ) : null}
      </PanelHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-4 py-6 sm:px-6">
          {platform.host ? (
            <ShareDeviceSection
              deviceName={snap.hostName}
              viewerCount={audience.length}
              viewing={viewingSection}
              onServerSetup={openSetup}
            />
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <Lead
                  title={
                    viewer
                      ? live
                        ? t`Connected to ${hostName ?? t`the remote host`}`
                        : connecting
                          ? t`Connecting to ${hostName ?? t`the remote host`}…`
                          : t`Disconnected from ${hostName ?? t`the remote host`}`
                      : live
                        ? t`This device is shared`
                        : platform.localShell
                          ? t`Working on this device`
                          : t`This device is private`
                  }
                >
                  {viewer ? (
                    <Trans>You are working on that computer from this device.</Trans>
                  ) : platform.localShell ? (
                    devices.length > 0 ? (
                      <Trans>Sessions run here. Pick a host in the rail to work on it instead.</Trans>
                    ) : (
                      <Trans>Sessions run here. Pair a computer to work on it from this device.</Trans>
                    )
                  ) : live ? (
                    <Trans>Through a server.</Trans>
                  ) : (
                    <Trans>It connects to other machines, and nothing connects to it.</Trans>
                  )}
                </Lead>
                {snap.error ? <ErrorText>{snap.error}</ErrorText> : null}
              </div>

              {/* Several desktops publish under this account — pick one. */}
              {viewer && snap.sessions && snap.sessions.length > 1 ? (
                <Section title={<Trans>Computers sharing with you</Trans>}>
                  <div className="flex flex-wrap gap-1.5">
                    {snap.sessions.map(({ id, online }) => (
                      <button
                        key={id}
                        type="button"
                        disabled={!online}
                        aria-pressed={id === snap.sessionId}
                        data-tip={online ? undefined : t`Offline — the desktop went away`}
                        onClick={() => console_?.chooseSession?.(id)}
                        className={`${secondaryBtn} ${
                          id === snap.sessionId ? 'bg-[var(--fill-accent)] text-[var(--accent)]' : ''
                        }`}
                      >
                        {shortSession(id)}
                        {!online ? ` · ${t`offline`}` : ''}
                      </button>
                    ))}
                  </div>
                </Section>
              ) : null}
            </>
          )}

          {/* ── Hosts ── this machine's outbound connections ─────────── */}
          {onlyPairing ? null : (
            <Section
              title={<Trans>Hosts</Trans>}
              note={<Trans>Machines you connect to</Trans>}
              action={
                openSetup ? (
                  <button type="button" className={secondaryBtn} onClick={openSetup}>
                    <Plus aria-hidden className="h-3.5 w-3.5" />
                    <Trans>Add host</Trans>
                  </button>
                ) : undefined
              }
            >
              {devices.length > 0 ? (
                <Card>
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
                </Card>
              ) : viewer ? (
                // Client view: where this device is attached to + account sign-out.
                // The host config form is meaningless here (it configures publishing).
                <Card>
                  <Row
                    icon={<Server />}
                    title={hostName ?? t`the remote host`}
                    detail={
                      <>
                        {snap.authorityUrl ? <Mono>{snap.authorityUrl}</Mono> : null}
                        {snap.sessionId ? (
                          <span className="block">
                            <Trans>Session: {shortSession(snap.sessionId)}</Trans>
                          </span>
                        ) : null}
                      </>
                    }
                    trailing={
                      <>
                        <StateText tone={live ? 'ok' : connecting ? 'busy' : 'bad'}>
                          {live ? t`Connected` : connecting ? t`Connecting…` : t`Disconnected`}
                        </StateText>
                        {platform.signOut ? (
                          <button type="button" className={secondaryBtn} onClick={() => platform.signOut?.()}>
                            <Trans>Sign out</Trans>
                          </button>
                        ) : null}
                      </>
                    }
                  />
                </Card>
              ) : connect ? (
                <Card>
                  <CardNote>
                    <Trans>No hosts yet. Add one to open its sessions from here.</Trans>
                  </CardNote>
                </Card>
              ) : (
                // No `connect` (web/hand-configured) — the setup stays inline.
                configSection
              )}
              <RemoteCapRow />
            </Section>
          )}

          {platform.mobilePairing ? <MobilePairingSection /> : null}
          {platform.host ? null : viewingSection}
        </div>
      </div>
      {setupOpen && connect ? (
        <RemoteModal title={t`Remote setup`} onClose={() => setSetupOpen(false)}>
          {configSection}
        </RemoteModal>
      ) : null}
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
