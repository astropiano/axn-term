import { useCallback, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { EditorTab } from '../types';
import type { EditorHandle } from './EditorView';
import {
  dialogButtonClass,
  dialogDangerButtonClass,
  dialogPanelClass,
  dialogPrimaryButtonClass,
} from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';

/** Shared by session tabs and plugin-hosted editors. */
export function useEditorClose() {
  const { t } = useLingui();
  const editors = useRef(new Map<string, EditorHandle>());
  const [pending, setPending] = useState<{ tab: EditorTab; close: () => void } | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const registerEditor = useCallback((id: string, handle: EditorHandle | null) => {
    if (handle) editors.current.set(id, handle);
    else editors.current.delete(id);
  }, []);
  const requestClose = useCallback((tab: EditorTab, close: () => void) => {
    if (busy.current) return;
    const handle = editors.current.get(tab.id);
    const isEditorKind = (tab.kind ?? 'editor') === 'editor' || tab.kind === 'ide';
    if (!isEditorKind || !(handle?.isDirty() ?? tab.dirty)) {
      close();
      return;
    }
    setError(null);
    setPending({ tab, close });
  }, []);
  const saveAndClose = async () => {
    if (!pending || busy.current) return;
    const handle = editors.current.get(pending.tab.id);
    if (!handle) {
      setError(t`This editor is unavailable. Cancel to return to the file, or discard its changes.`);
      return;
    }
    busy.current = true;
    setSaving(true);
    try {
      const saved = await handle.save();
      if (saved && editors.current.get(pending.tab.id) === handle && !handle.isDirty()) {
        pending.close();
        setPending(null);
      } else if (editors.current.get(pending.tab.id) === handle && !handle.isDirty()) {
        // The user took the version on disk instead: let them look at it.
        setPending(null);
      } else {
        setError(t`The file has unsaved changes. Check the editor for a save error and try again.`);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const dialog = pending && (
    <Dialog
      role="alertdialog"
      // Not while the save runs: its result decides whether the tab closes.
      closeOnEscape={!saving}
      onClose={() => setPending(null)}
      backdropClassName="fixed inset-0 z-[100] flex items-center justify-center bg-black/50"
      className={`${dialogPanelClass} w-[28rem]`}
    >
      <DialogTitle>
        <Trans>Save changes before closing?</Trans>
      </DialogTitle>
      <DialogDescription className="mb-3 break-all text-[13px] text-[var(--text-primary)]">
        {pending.tab.path}
      </DialogDescription>
      {error && (
        <p role="alert" className="mb-3 text-[13px] text-[var(--red)]">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" data-autofocus disabled={saving} onClick={() => setPending(null)} className={dialogButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            editors.current.get(pending.tab.id)?.discard();
            pending.close();
            setPending(null);
          }}
          className={dialogDangerButtonClass}
        >
          <Trans>Discard</Trans>
        </button>
        <button type="button" disabled={saving} onClick={() => void saveAndClose()} className={dialogPrimaryButtonClass}>
          {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </button>
      </div>
    </Dialog>
  );
  return { registerEditor, requestClose, dialog };
}
