import { Trans } from '@lingui/react/macro';
import type { PluginConfirmRequest } from './session-plugins/plugin';
import { dialogButtonClass, dialogPanelClass, dialogPrimaryButtonClass } from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

/**
 * The dialog behind `PluginApi.confirm`: the plugin's title and message, a
 * cancel and a confirm button. Escape cancels; Enter confirms, except on
 * Cancel. The text is the plugin's own; only the default button labels are
 * the shell's.
 */
export function PluginConfirmModal({
  request,
  onResolve,
}: {
  request: PluginConfirmRequest;
  onResolve: (confirmed: boolean) => void;
}) {
  return (
    <Dialog
      role="alertdialog"
      onClose={() => onResolve(false)}
      onDefaultAction={() => onResolve(true)}
      className={`${dialogPanelClass} w-96`}
      testId="plugin-confirm"
    >
      <DialogTitle>{request.title}</DialogTitle>
      <DialogDescription className="mb-4 whitespace-pre-wrap break-words text-[13px] text-[var(--text-secondary)]">
        {request.message}
      </DialogDescription>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => onResolve(false)} className={dialogButtonClass}>
          {request.cancelLabel ?? <Trans>Cancel</Trans>}
        </button>
        <button type="button" data-autofocus onClick={() => onResolve(true)} className={dialogPrimaryButtonClass}>
          {request.confirmLabel ?? <Trans>Continue</Trans>}
        </button>
      </div>
    </Dialog>
  );
}
