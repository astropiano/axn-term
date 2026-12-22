import { useCallback, useRef } from 'react';
import { Trans } from '@lingui/react/macro';
import type { PluginConfirmRequest } from './session-plugins/plugin';
import { surfaceRef } from '../motion';
import { useConfirmKeys } from './useConfirmKeys';

/**
 * The dialog behind `PluginApi.confirm`: the plugin's title and message, a
 * cancel and a confirm button. Escape cancels, Enter confirms. The text is
 * the plugin's own; only the default button labels are the shell's.
 */
export function PluginConfirmModal({
  request,
  onResolve,
}: {
  request: PluginConfirmRequest;
  onResolve: (confirmed: boolean) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const cancel = useCallback(() => onResolve(false), [onResolve]);
  const confirm = useCallback(() => onResolve(true), [onResolve]);
  useConfirmKeys(panel, cancel, confirm);

  return (
    <div ref={surfaceRef('dialog')} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" data-testid="plugin-confirm">
      <div ref={panel} className="w-96 max-w-[90vw] rounded-[var(--radius-xl)] bg-[var(--elevated)] p-5 shadow-[var(--shadow-pop)]">
        <h2 className="mb-3 text-sm font-semibold text-[var(--text-primary)]">{request.title}</h2>
        <p className="mb-4 whitespace-pre-wrap break-words text-[13px] text-[var(--text-secondary)]">{request.message}</p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onResolve(false)}
            className="rounded border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          >
            {request.cancelLabel ?? <Trans>Cancel</Trans>}
          </button>
          <button
            type="button"
            autoFocus
            onClick={() => onResolve(true)}
            className="rounded bg-[var(--accent)] px-3 py-1.5 text-[13px] text-[var(--text-inverted)] hover:opacity-90"
          >
            {request.confirmLabel ?? <Trans>Continue</Trans>}
          </button>
        </div>
      </div>
    </div>
  );
}
