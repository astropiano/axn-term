import { useEffect } from 'react';
import { Trans } from '@lingui/react/macro';
import type { PluginConfirmRequest } from './session-plugins/plugin';
import { surfaceRef } from '../motion';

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
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onResolve(false);
      if (e.key === 'Enter') onResolve(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onResolve]);

  return (
    <div ref={surfaceRef('dialog')} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" data-testid="plugin-confirm">
      <div className="w-96 max-w-[90vw] rounded-[var(--radius-xl)] bg-[var(--elevated)] p-5 shadow-[var(--shadow-pop)]">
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
