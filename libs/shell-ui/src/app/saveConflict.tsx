import { useSyncExternalStore } from 'react';
import { Trans } from '@lingui/react/macro';
import { dialogButtonClass, dialogDangerButtonClass, dialogPanelClass } from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

/**
 * "The file changed on disk" question of the editors. A module store with one
 * host in `ShellApp` (like `pickerHost`): the asking editor may sit in a
 * hidden tab, or be behind the dialog that is closing it.
 */

/** `overwrite` the file, `reload` it into the editor, or null: do neither. */
export type SaveConflictChoice = 'overwrite' | 'reload' | null;

interface SaveConflictRequest {
  path: string;
  /** Why the file cannot be read any more: there is nothing to reload then. */
  readError?: string;
  resolve: (choice: SaveConflictChoice) => void;
}

let current: SaveConflictRequest | null = null;
const listeners = new Set<() => void>();

function set(next: SaveConflictRequest | null) {
  current = next;
  for (const listener of listeners) listener();
}

export function askSaveConflict(path: string, readError?: string): Promise<SaveConflictChoice> {
  current?.resolve(null);
  return new Promise((resolve) => set({ path, readError, resolve }));
}

function finish(choice: SaveConflictChoice) {
  const request = current;
  set(null);
  request?.resolve(choice);
}

export function SaveConflictHost() {
  const request = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
  if (!request) return null;
  return (
    <Dialog
      role="alertdialog"
      onClose={() => finish(null)}
      // Above the "Save changes before closing?" dialog, whose save asks this.
      backdropClassName="fixed inset-0 z-[110] flex items-center justify-center bg-black/50"
      className={`${dialogPanelClass} w-[28rem]`}
    >
      <DialogTitle>
        {request.readError ? (
          <Trans>The file can no longer be read</Trans>
        ) : (
          <Trans>The file changed on disk</Trans>
        )}
      </DialogTitle>
      <DialogDescription className="mb-3 text-[13px] text-[var(--text-secondary)]">
        <p className="mb-2 break-all text-[var(--text-primary)]">{request.path}</p>
        {request.readError && <p className="mb-2 break-words">{request.readError}</p>}
        {request.readError ? (
          <Trans>It may have been deleted or moved since you opened it. Save your version there anyway?</Trans>
        ) : (
          <Trans>
            Something else changed it since you opened it. Overwrite it with your version, or load
            the version on disk into the editor (Undo brings yours back)?
          </Trans>
        )}
      </DialogDescription>
      <div className="flex justify-end gap-2">
        <button type="button" data-autofocus onClick={() => finish(null)} className={dialogButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        {!request.readError && (
          <button type="button" onClick={() => finish('reload')} className={dialogButtonClass}>
            <Trans>Load from disk</Trans>
          </button>
        )}
        <button type="button" onClick={() => finish('overwrite')} className={dialogDangerButtonClass}>
          {request.readError ? <Trans>Save anyway</Trans> : <Trans>Overwrite</Trans>}
        </button>
      </div>
    </Dialog>
  );
}
