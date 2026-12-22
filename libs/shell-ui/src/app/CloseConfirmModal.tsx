import { useEffect, useState } from 'react';
import { Plural, Trans } from '@lingui/react/macro';
import {
  dialogButtonClass,
  dialogDangerButtonClass,
  dialogPanelClass,
  dialogQuietButtonClass,
} from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

const AUTO_CLOSE_SECONDS = 10;

interface CloseConfirmModalProps {
  sessionCount: number;
  runningCount: number;
  /** Other app windows currently open — >0 adds the close-all choice. */
  otherWindowCount?: number;
  onCancel: () => void;
  /**
   * Close just this window and end its sessions without saving them —
   * rendered only while other windows are open.
   */
  onCloseThisWindow?: () => void;
  /**
   * Save the session state in every window and close them all (with a
   * single window that is just this one). The default of Enter, and of the
   * countdown — which runs only while no session has a running process.
   */
  onConfirm: () => void;
}

export function CloseConfirmModal({
  sessionCount,
  runningCount,
  otherWindowCount = 0,
  onCancel,
  onCloseThisWindow,
  onConfirm,
}: CloseConfirmModalProps) {
  const [secondsLeft, setSecondsLeft] = useState(AUTO_CLOSE_SECONDS);
  const multiWindow = otherWindowCount > 0 && onCloseThisWindow != null;
  // Closing ends running processes: that needs a person's yes, not a timer.
  const timed = runningCount === 0;

  useEffect(() => {
    if (!timed) return;
    // Clamped at 0: the modal can stay mounted while the real close runs.
    const timer = setInterval(
      () => setSecondsLeft((s) => Math.max(0, s - 1)),
      1000,
    );
    return () => clearInterval(timer);
  }, [timed]);

  useEffect(() => {
    if (timed && secondsLeft <= 0) onConfirm();
  }, [timed, secondsLeft, onConfirm]);

  const line = 'mb-3 text-[13px] text-[var(--text-secondary)]';

  return (
    <Dialog
      role="alertdialog"
      onClose={onCancel}
      onDefaultAction={onConfirm}
      className={`${dialogPanelClass} w-80`}
    >
      <DialogTitle>
        <Trans>Close window?</Trans>
      </DialogTitle>
      <DialogDescription>
        <p className="mb-1 text-[13px] text-[var(--text-primary)]">
          {multiWindow ? (
            <Plural
              value={sessionCount}
              one="# open session in this window"
              other="# open sessions in this window"
            />
          ) : (
            <Plural value={sessionCount} one="# open session" other="# open sessions" />
          )}
        </p>
        {multiWindow && (
          <p className="mb-1 text-[13px] text-[var(--text-primary)]">
            <Plural value={otherWindowCount} one="# other window open" other="# other windows open" />
          </p>
        )}
        <p className={line}>
          {runningCount > 0 ? (
            <Plural
              value={runningCount}
              one="# session has a running process"
              other="# sessions have a running process"
            />
          ) : (
            <Trans>All sessions are idle</Trans>
          )}
        </p>
        {runningCount > 0 && (
          <p className="mb-3 text-[13px] text-[var(--orange)]">
            <Trans>Running processes will be terminated.</Trans>
          </p>
        )}
        {multiWindow && (
          <p className={line}>
            <Trans>
              Closing this window ends its sessions for good. Closing all windows saves every
              window’s sessions for the next launch.
            </Trans>
          </p>
        )}
      </DialogDescription>
      {timed && (
        <p className={line}>
          {multiWindow ? (
            <Trans>
              Closing all windows automatically in {secondsLeft}s — Cancel keeps the windows open.
            </Trans>
          ) : (
            <Trans>Closing automatically in {secondsLeft}s — Cancel keeps the window open.</Trans>
          )}
        </p>
      )}
      {multiWindow ? (
        <div className="flex flex-col gap-2">
          <button
            type="button"
            data-autofocus
            onClick={onConfirm}
            className={`${dialogDangerButtonClass} w-full`}
          >
            {timed ? (
              <Trans>Close all windows &amp; save ({secondsLeft}s)</Trans>
            ) : (
              <Trans>Close all windows &amp; save</Trans>
            )}
          </button>
          <button type="button" onClick={onCloseThisWindow} className={`${dialogButtonClass} w-full`}>
            <Trans>Close this window only</Trans>
          </button>
          <button type="button" onClick={onCancel} className={`${dialogQuietButtonClass} w-full`}>
            <Trans>Cancel</Trans>
          </button>
        </div>
      ) : (
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className={dialogButtonClass}>
            <Trans>Cancel</Trans>
          </button>
          <button type="button" data-autofocus onClick={onConfirm} className={dialogDangerButtonClass}>
            {timed ? <Trans>Close ({secondsLeft}s)</Trans> : <Trans>Close</Trans>}
          </button>
        </div>
      )}
    </Dialog>
  );
}
