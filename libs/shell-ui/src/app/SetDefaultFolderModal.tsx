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
 * "Set default folder…" from the workspace context menu: a plain path input
 * seeded with the workspace's current defaultFolder. The path is deliberately
 * not validated here — a bad path surfaces only when a session is opened in
 * the workspace (InvalidDefaultFolderModal).
 */
export function SetDefaultFolderModal({
  workspace,
  onSave,
  onCancel,
}: {
  workspace: Workspace;
  /** Trimmed input; '' clears the default folder (sessions open in $HOME). */
  onSave: (path: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const [path, setPath] = useState(workspace.defaultFolder ?? '');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => inputRef.current?.select(), []);

  const save = () => onSave(path.trim());

  return (
    <Dialog onClose={onCancel} onDefaultAction={save} className={`${dialogPanelClass} w-96`}>
      <DialogTitle>
        <Trans>Default folder</Trans>
      </DialogTitle>
      <DialogDescription className="mb-3 text-[13px] text-[var(--text-secondary)]">
        <Trans>
          New sessions in “{workspace.name}” start in this folder. Leave empty for your home
          directory.
        </Trans>
      </DialogDescription>
      <input
        ref={inputRef}
        data-autofocus
        type="text"
        aria-label={t`Default folder`}
        value={path}
        onChange={(e) => setPath(e.target.value)}
        placeholder="~/projects"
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
