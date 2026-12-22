import { Plural, Trans } from '@lingui/react/macro';
import type { ShellSession, Workspace } from '../types';
import { dialogButtonClass, dialogDangerButtonClass, dialogPanelClass } from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

const MAX_LISTED_PROCESSES = 5;

/**
 * "Delete workspace" confirmation — deleting kills every session the
 * workspace hosts, so the dialog says how many close and how many still
 * have a running process (same predicate as the window-close confirm:
 * `status === 'running' || process`). Escape cancels; Enter deletes, except
 * on Cancel.
 */
export function DeleteWorkspaceModal({
  workspace,
  sessions,
  onCancel,
  onConfirm,
}: {
  workspace: Workspace;
  /** The workspace's sessions — the ones the delete terminates. */
  sessions: ShellSession[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const running = sessions.filter((s) => s.status === 'running' || !!s.process);
  const processNames = [
    ...new Set(running.map((s) => s.process).filter((p): p is string => !!p)),
  ];
  const listed = processNames.slice(0, MAX_LISTED_PROCESSES);
  const overflow = processNames.length - listed.length;

  return (
    <Dialog
      role="alertdialog"
      onClose={onCancel}
      onDefaultAction={onConfirm}
      className={`${dialogPanelClass} w-80`}
    >
      <DialogTitle>
        <Trans>Delete workspace “{workspace.name}”?</Trans>
      </DialogTitle>
      <DialogDescription>
        <p className="mb-3 text-[13px] text-[var(--text-secondary)]">
          {sessions.length === 0 ? (
            <Trans>No sessions inside.</Trans>
          ) : (
            <Plural
              value={sessions.length}
              one="This closes # session inside it."
              other="This closes # sessions inside it."
            />
          )}
        </p>
        {running.length > 0 && (
          <p className="mb-3 text-[13px] text-[var(--orange)]">
            <Plural
              value={running.length}
              one="# running process will be terminated"
              other="# running processes will be terminated"
            />
            {listed.length > 0 && (
              <>
                : {listed.join(', ')}
                {overflow > 0 ? `, +${overflow}` : ''}
              </>
            )}
          </p>
        )}
      </DialogDescription>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={dialogButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        <button type="button" data-autofocus onClick={onConfirm} className={dialogDangerButtonClass}>
          <Trans>Delete workspace</Trans>
        </button>
      </div>
    </Dialog>
  );
}
