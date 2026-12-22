import { Trans } from '@lingui/react/macro';
import type { Workspace } from '../types';
import { dialogButtonClass, dialogPanelClass, dialogPrimaryButtonClass } from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

/**
 * Shown when a session is opened in a workspace whose defaultFolder does not
 * resolve to a directory — the path is checked only at session-creation time,
 * never when it is set. Offers to fix the path or open in the home folder.
 */
export function InvalidDefaultFolderModal({
  workspace,
  onCancel,
  onFix,
  onOpenHome,
}: {
  workspace: Workspace;
  onCancel: () => void;
  /** Opens the SetDefaultFolderModal for this workspace. */
  onFix: () => void;
  /** Opens the session without a cwd — the shell's home directory. */
  onOpenHome: () => void;
}) {
  return (
    <Dialog role="alertdialog" onClose={onCancel} className={`${dialogPanelClass} w-96`}>
      <DialogTitle>
        <Trans>Invalid default folder</Trans>
      </DialogTitle>
      <DialogDescription>
        <p className="mb-1 text-[13px] text-[var(--text-primary)]">
          <Trans>The default folder of “{workspace.name}” does not exist:</Trans>
        </p>
        <p className="mb-3 break-all font-mono text-[13px] text-[var(--orange)]">
          {workspace.defaultFolder}
        </p>
        <p className="mb-3 text-[13px] text-[var(--text-secondary)]">
          <Trans>Fix the path or open the session in your home folder.</Trans>
        </p>
      </DialogDescription>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={dialogButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        <button type="button" onClick={onFix} className={dialogButtonClass}>
          <Trans>Set default folder…</Trans>
        </button>
        <button type="button" onClick={onOpenHome} className={dialogPrimaryButtonClass}>
          <Trans>Open in home folder</Trans>
        </button>
      </div>
    </Dialog>
  );
}
