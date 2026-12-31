import { useCallback, useEffect, useRef } from 'react';
import { COARSE_POINTER_QUERY } from '../useMediaQuery';

const FIELD = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const LAYERED = '[role="dialog"], [role="alertdialog"], [role="menu"]';

const isShown = (el: Element) => el.isConnected && el.getClientRects().length > 0;

/**
 * Hands the keyboard to the shown view (terminal, editor, …) when another one
 * is brought up: a clicked session or tab would keep it otherwise, and typing
 * then presses that button again or goes nowhere.
 *
 * A field in use, an open dialog and keyboard navigation in the lists are
 * left alone. On touch devices focus means the on-screen keyboard, so there it
 * only moves on from a field that went away with its view, never by a tap.
 *
 * `viewKey` names the shown view, null while something covers it; `focus`
 * returns false until the view can take it. Returns the same for a click on
 * what is shown already.
 */
export function useShownViewFocus(viewKey: string | null, focus: () => boolean): () => void {
  const byPointer = useRef(false);
  const lastFocused = useRef<Element | null>(null);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    const onPointer = () => (byPointer.current = true);
    const onKey = () => (byPointer.current = false);
    const onFocus = (e: FocusEvent) => {
      lastFocused.current = e.target instanceof Element ? e.target : null;
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focusin', onFocus, true);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('focusin', onFocus, true);
    };
  }, []);

  const take = useCallback(() => {
    clearTimeout(timer.current);
    const clicked = byPointer.current;
    const coarse = window.matchMedia(COARSE_POINTER_QUERY).matches;
    const last = lastFocused.current;
    if (coarse && !(last?.matches(FIELD) && !isShown(last))) return;
    let tries = 0;
    const attempt = () => {
      const active = document.activeElement;
      const held = active && active !== document.body && isShown(active) ? active : null;
      const layered = !!held?.closest(LAYERED);
      if (held && !layered) {
        if (held.matches(FIELD) || !clicked) return;
        // The view may need a moment; what is typed until then must not
        // press the clicked button.
        if (held instanceof HTMLElement) held.blur();
      }
      // A dialog or menu that brought the view up closes in a moment.
      if (!layered && focusRef.current()) return;
      if (++tries < 40) timer.current = setTimeout(attempt, 50);
    };
    attempt();
  }, []);

  useEffect(() => {
    if (viewKey !== null) take();
  }, [viewKey, take]);

  return take;
}
