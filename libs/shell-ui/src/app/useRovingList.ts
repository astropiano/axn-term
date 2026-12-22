import { useCallback, useLayoutEffect, useRef } from 'react';
import type { FocusEvent, KeyboardEvent, RefObject } from 'react';

/** A row of the list; its value is the row's stable key. */
export const ROVING_ITEM = 'data-roving-item';
/** A control inside a row that Tab reaches only while its row is the list's tab stop. */
export const ROVING_SUB = 'data-roving-sub';

/** Attributes of a row: spread onto the element, next to its role. */
export function rovingItem(key: string) {
  return { [ROVING_ITEM]: key, tabIndex: -1 } as const;
}

/** Attributes of a control inside a row (see `ROVING_SUB`). */
export const rovingSub = { [ROVING_SUB]: '', tabIndex: -1 } as const;

function rowsOf(root: HTMLElement): HTMLElement[] {
  // Rows that are fading out are inert copies, not rows.
  return [...root.querySelectorAll<HTMLElement>(`[${ROVING_ITEM}]`)].filter(
    (el) => !el.closest('[data-motion-ghost]'),
  );
}

const levelOf = (el: HTMLElement) => Number(el.getAttribute('aria-level') ?? 1);

/**
 * One tab stop for a list of rows, and arrow keys between them: Up/Down,
 * Home/End, and — for rows that carry `aria-level`/`aria-expanded`, a tree —
 * Left to the parent row and Right into an open one. Moving focus selects
 * nothing; rows act on their own Enter/Space.
 *
 * The tab stop is kept in the DOM, not in state, so moving through a long
 * list renders no row: rows render `tabIndex={-1}` (`rovingItem`) and the
 * hook gives `0` to one of them — the row that has focus, else the one marked
 * `aria-current`, else the first. Keys only count while a row itself has
 * focus, so fields and buttons inside rows keep theirs, and chords with
 * Ctrl/⌘/Alt pass through to the app's shortcuts.
 */
export function useRovingList<T extends HTMLElement = HTMLElement>(): {
  ref: RefObject<T | null>;
  onKeyDown: (e: KeyboardEvent) => void;
  onFocus: (e: FocusEvent) => void;
} {
  const ref = useRef<T | null>(null);
  const currentKey = useRef<string | null>(null);

  const setStop = useCallback((root: HTMLElement, row: HTMLElement | undefined) => {
    for (const el of root.querySelectorAll<HTMLElement>(`[${ROVING_ITEM}][tabindex="0"], [${ROVING_SUB}][tabindex="0"]`)) {
      if (el !== row && el.closest(`[${ROVING_ITEM}]`) !== row) el.setAttribute('tabindex', '-1');
    }
    if (!row) return;
    row.setAttribute('tabindex', '0');
    for (const el of row.querySelectorAll<HTMLElement>(`[${ROVING_SUB}]`)) {
      if (el.closest(`[${ROVING_ITEM}]`) === row) el.setAttribute('tabindex', '0');
    }
  }, []);

  // After every render: rows come and go, and the current one may have changed.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const rows = rowsOf(root);
    const focused = rows.find((el) => el.contains(document.activeElement));
    const row =
      focused ??
      rows.find((el) => el.getAttribute('aria-current') === 'true') ??
      rows.find((el) => el.getAttribute(ROVING_ITEM) === currentKey.current) ??
      rows[0];
    currentKey.current = row?.getAttribute(ROVING_ITEM) ?? null;
    setStop(root, row);
  });

  // Focus arriving in a row (a click, Tab, an arrow key) makes it the tab stop.
  const onFocus = useCallback(
    (e: FocusEvent) => {
      const root = ref.current;
      const row = (e.target as HTMLElement).closest<HTMLElement>(`[${ROVING_ITEM}]`);
      if (!root || !row || !root.contains(row) || row.getAttribute(ROVING_ITEM) === currentKey.current) return;
      currentKey.current = row.getAttribute(ROVING_ITEM);
      setStop(root, row);
    },
    [setStop],
  );

  const onKeyDown = useCallback((e: KeyboardEvent) => {
    const root = ref.current;
    const row = e.target as HTMLElement;
    if (!root || !row.hasAttribute?.(ROVING_ITEM) || e.ctrlKey || e.metaKey || e.altKey) return;
    const rows = rowsOf(root);
    const at = rows.indexOf(row);
    let next: HTMLElement | undefined;
    if (e.key === 'ArrowDown') next = rows[at + 1];
    else if (e.key === 'ArrowUp') next = rows[at - 1];
    else if (e.key === 'Home') next = rows[0];
    else if (e.key === 'End') next = rows[rows.length - 1];
    else if (e.key === 'ArrowLeft') {
      const level = levelOf(row);
      next = level > 1 ? rows.slice(0, at).reverse().find((el) => levelOf(el) < level) : undefined;
    } else if (e.key === 'ArrowRight') {
      const below = rows[at + 1];
      next = row.getAttribute('aria-expanded') === 'true' && below && levelOf(below) > levelOf(row) ? below : undefined;
    } else return;
    e.preventDefault();
    next?.focus();
  }, []);

  return { ref, onKeyDown, onFocus };
}
