import { useEffect, type RefObject } from 'react';

/** Controls that act on Enter themselves. */
const INTERACTIVE =
  'button, a[href], input, select, textarea, summary, [role="button"], [role="link"], [contenteditable]:not([contenteditable="false"])';

/**
 * Keys of a confirm dialog: Escape cancels, Enter confirms. Enter on a
 * control inside the dialog belongs to that control — Cancel cancels, and
 * the confirm button fires once, through its own click. With the focus
 * elsewhere (the dialog takes none on opening), Enter confirms and does not
 * also activate whatever is focused behind the dialog.
 */
export function useConfirmKeys(
  dialog: RefObject<HTMLElement | null>,
  onCancel: () => void,
  onConfirm: () => void,
): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
      if (e.key !== 'Enter') return;
      const control = e.target instanceof Element ? e.target.closest(INTERACTIVE) : null;
      if (control && dialog.current?.contains(control)) return;
      e.preventDefault();
      onConfirm();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [dialog, onCancel, onConfirm]);
}
