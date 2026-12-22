import { KeyRound, MonitorOff, MonitorSmartphone, Unplug, WifiOff } from 'lucide-react';
import { surfaceRef } from '../motion';
import { Trans, useLingui } from '@lingui/react/macro';

/**
 * One remote's state rendered in place of its session views — "a view per
 * remote": it overlays everything a session of that remote would show
 * (shell, plugin views) while the remote is down, without touching other
 * hosts' or local sessions' views.
 */
export type RemoteViewState =
  | 'waiting' // no authority has published yet
  | 'connecting' // transport is (re)connecting
  | 'unreachable' // transport died; probe can't reach the hub
  | 'authority-offline' // transport up, the desktop's sessions are gone
  | 'unpaired' // the host was forgotten — the session can't attach
  | 'auth'; // the host refused this device's credential — sign in/re-pair

export function RemoteStatusView({
  state,
  hostLabel,
  detail,
  onRetry,
  onAction,
  actionLabel,
}: {
  state: RemoteViewState;
  hostLabel?: string;
  detail?: string;
  /** Offered on 'unreachable' — skips the reconnect backoff wait. */
  onRetry?: () => void;
  /** Escape route for 'auth'/'unpaired' — typically opens the Remote panel. */
  onAction?: () => void;
  actionLabel?: string;
}) {
  const { t } = useLingui();
  const host = hostLabel?.trim() || t`the remote host`;
  const Icon =
    state === 'unpaired'
      ? Unplug
      : state === 'unreachable'
        ? WifiOff
        : state === 'auth'
          ? KeyRound
          : state === 'waiting'
            ? MonitorSmartphone
            : MonitorOff;
  const title =
    state === 'unpaired'
      ? t`${host} is not paired`
      : state === 'unreachable'
        ? t`Cannot reach ${host}`
        : state === 'auth'
          ? t`${host} refused the sign-in`
          : state === 'authority-offline'
            ? t`${host} went away`
            : state === 'waiting'
              ? t`Looking for ${host}`
              : t`Connecting to ${host}…`;
  const body =
    detail ??
    (state === 'unpaired'
      ? t`This session's remote was forgotten — pair it again or close the session.`
      : state === 'unreachable'
        ? t`Check that axn-term is running on that device and has network. Retrying automatically.`
        : state === 'authority-offline'
          ? t`axn-term on that device isn't running right now — sessions come back untouched when it returns.`
          : state === 'auth'
            ? t`The stored credential was rejected — sign in again or pair the host once more.`
            : state === 'waiting'
              ? t`Nothing is published yet — this fills in when the host comes online.`
              : t`The session picks up where it left off — no need to restart it.`);

  return (
    <div
      ref={surfaceRef('fade')}
      role="status"
      className="absolute inset-0 z-10 flex items-center justify-center overflow-y-auto bg-[var(--bg)] px-6 py-8"
    >
      <div className="flex w-full max-w-xs flex-col items-start gap-4">
        <span
          className={`flex h-10 w-10 items-center justify-center rounded-[11px] [&>*]:h-5 [&>*]:w-5 ${
            state === 'unreachable' || state === 'unpaired' || state === 'auth' || state === 'authority-offline'
              ? 'bg-[color-mix(in_srgb,var(--error,#e5534b)_14%,transparent)] text-[var(--error,#e5534b)]'
              : 'bg-[var(--fill-accent)] text-[var(--accent)]'
          }`}
        >
          <Icon strokeWidth={1.8} aria-hidden />
        </span>
        <div className="flex flex-col gap-1.5">
          <h3 className="text-base font-semibold leading-snug text-[var(--text-primary)]">{title}</h3>
          <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">{body}</p>
        </div>
        {state === 'waiting' || state === 'connecting' || state === 'authority-offline' ? (
          <span className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
            <span aria-hidden className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full rounded-full bg-[var(--accent)] opacity-60 motion-safe:animate-ping" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--accent)]" />
            </span>
            <Trans>Reconnects automatically</Trans>
          </span>
        ) : null}
        {state === 'unreachable' && onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="rounded-[var(--radius-1,6px)] border border-[var(--hairline)] bg-[var(--fill-accent)] px-3 py-1.5 text-[13px] text-[var(--accent)] hover:bg-[var(--fill-accent-hover,var(--fill-accent))]"
          >
            <Trans>Retry now</Trans>
          </button>
        ) : null}
        {(state === 'auth' || state === 'unpaired') && onAction ? (
          <button
            type="button"
            onClick={onAction}
            className="rounded-[var(--radius-1,6px)] border border-[var(--hairline)] bg-[var(--fill-accent)] px-3 py-1.5 text-[13px] text-[var(--accent)] hover:bg-[var(--fill-accent-hover,var(--fill-accent))]"
          >
            {actionLabel ?? <Trans>Open Remote</Trans>}
          </button>
        ) : null}
      </div>
    </div>
  );
}
