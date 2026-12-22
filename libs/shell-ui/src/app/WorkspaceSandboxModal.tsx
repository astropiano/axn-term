import { useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Workspace } from '../types';
import {
  dialogButtonClass,
  dialogFieldClass,
  dialogPanelClass,
  dialogPrimaryButtonClass,
} from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

/**
 * "Sandbox container…" from the workspace context menu: the `docker exec`
 * target the workspace's sessions spawn into, overriding the host's
 * configured `sandbox.container`. The container is user-managed (axn-term
 * execs into it; it never creates one), so the name is not validated — a
 * missing container surfaces as a failed session spawn.
 */
export function WorkspaceSandboxModal({
  workspace,
  onSave,
  onCancel,
}: {
  workspace: Workspace;
  /** Trimmed input; '' clears the override (sessions use the host default). */
  onSave: (container: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const [container, setContainer] = useState(workspace.sandbox?.container ?? '');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => inputRef.current?.select(), []);

  const save = () => onSave(container.trim());

  return (
    <Dialog onClose={onCancel} onDefaultAction={save} className={`${dialogPanelClass} w-96`}>
      <DialogTitle>
        <Trans>Sandbox container</Trans>
      </DialogTitle>
      <DialogDescription className="mb-3 text-[13px] text-[var(--text-secondary)]">
        <Trans>
          Sessions in “{workspace.name}” run inside this docker container. Leave empty for the
          host’s configured default.
        </Trans>
      </DialogDescription>
      <input
        ref={inputRef}
        data-autofocus
        type="text"
        aria-label={t`Sandbox container`}
        value={container}
        onChange={(e) => setContainer(e.target.value)}
        placeholder="axn-sbx"
        className={`${dialogFieldClass} mb-3 font-mono`}
      />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={dialogButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        <button type="button" onClick={save} className={dialogPrimaryButtonClass}>
          <Trans>Save</Trans>
        </button>
      </div>
    </Dialog>
  );
}
