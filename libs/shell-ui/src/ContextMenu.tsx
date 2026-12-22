import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useSettings } from './SettingsProvider';
import { useSurface } from './motion';
import { isTextEntryTarget } from './app/shortcuts';

/** Row style for context-menu items. */
export const menuItemClass =
  'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-2)]';

/** Horizontal rule between context-menu item groups. */
export const menuDividerClass = 'my-1 h-px bg-[var(--hairline)]';

/** What the popup holds: a menu of actions, or content that brings its own roles and keys (a listbox, a note). */
export type ContextMenuKind = 'menu' | 'popup';

const ITEM_ROLES = ['menuitem', 'menuitemcheckbox', 'menuitemradio'];
const AUTO_DISABLED = 'data-menu-auto-disabled';

// Whether the last thing the user did was press a key: a menu opened from the
// keyboard puts focus on its first item, one opened with the pointer only on
// the menu itself, so no row lights up under a mouse user.
let keyboardLast = false;
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', () => (keyboardLast = true), true);
  for (const type of ['mousedown', 'pointerdown', 'touchstart']) {
    window.addEventListener(type, () => (keyboardLast = false), true);
  }
}

/** The rows of a menu: buttons and links, plus anything that names a menu-item role itself. */
function menuItems(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('button, a[href], [role^="menuitem"]')].filter((el) => {
    const role = el.getAttribute('role');
    return role === null || ITEM_ROLES.includes(role);
  });
}

const isDisabledItem = (el: HTMLElement) =>
  (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';

const enabledItems = (root: HTMLElement) => menuItems(root).filter((el) => !isDisabledItem(el));

/**
 * Gives plain rows their menu semantics, so every caller's buttons are menu
 * items without saying so: `menuitem` unless the row names a role, out of the
 * tab order (arrow keys move inside a menu), `aria-disabled` for disabled
 * buttons, `separator` for the hairlines between groups.
 */
function annotateMenu(root: HTMLElement) {
  for (const el of menuItems(root)) {
    if (!el.hasAttribute('role')) el.setAttribute('role', 'menuitem');
    if (el.getAttribute('tabindex') !== '-1') el.setAttribute('tabindex', '-1');
    const disabled = (el as HTMLButtonElement).disabled === true;
    if (disabled && el.getAttribute('aria-disabled') !== 'true') {
      el.setAttribute('aria-disabled', 'true');
      el.setAttribute(AUTO_DISABLED, '');
    } else if (!disabled && el.hasAttribute(AUTO_DISABLED)) {
      el.removeAttribute('aria-disabled');
      el.removeAttribute(AUTO_DISABLED);
    }
  }
  for (const el of root.querySelectorAll<HTMLElement>('div.h-px:not([role])')) {
    if (el.childElementCount === 0) el.setAttribute('role', 'separator');
  }
}

const focusQuietly = (el: HTMLElement | null | undefined) => el?.focus({ preventScroll: true });

/** Distance kept between a menu and the window edges. */
const EDGE = 4;

/**
 * Where a menu of the given size opens for a click at (x, y): at the click
 * point when it fits, flipped to open up/left of it near the bottom/right
 * window edge, and clamped inside the window when it fits neither way.
 */
export function placeMenu(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const axis = (at: number, size: number, limit: number) => {
    const start = at + size <= limit - EDGE ? at : at - size;
    return Math.min(Math.max(start, EDGE), Math.max(limit - size - EDGE, EDGE));
  };
  return {
    x: axis(x, width, viewportWidth),
    y: axis(y, height, viewportHeight),
  };
}

/**
 * Shared context-menu shell: a fixed-position popup rendered into
 * `document.body` (so ancestor `zoom`/transforms/overflow cannot offset or
 * clip it), measured and placed with `placeMenu` — re-placed whenever its
 * content resizes (async rows, inline confirms) — capped to the window
 * height with scrolling, and closed on outside mousedown or Escape. Wraps
 * arbitrary content — item rows should use `menuItemClass`/`menuDividerClass`
 * for consistent styling.
 *
 * It is a `role="menu"`: the buttons and links inside become menu items
 * (`annotateMenu`), focus moves in when it opens and back to where it came
 * from when it closes, and Up/Down (wrapping), Home/End, a typed first
 * letter, Enter/Space, Tab (closes) and Right/Left on a row with
 * `aria-expanded` work in every menu. Rows that are checked or picked name
 * `menuitemcheckbox`/`menuitemradio` themselves; a row disabled by class only
 * sets `aria-disabled`. `kind="popup"` is for content with its own roles and
 * keys, such as `Dropdown`'s listbox.
 */
export function ContextMenu({
  x,
  y,
  onClose,
  children,
  widthClass = 'w-56',
  className = 'rounded-[var(--radius-lg)] bg-[var(--elevated)] shadow-[var(--shadow-pop)]',
  kind = 'menu',
  label,
}: {
  /** Client coordinates of the triggering contextmenu event. */
  x: number;
  y: number;
  onClose: () => void;
  children: ReactNode;
  /** Tailwind width class for the popup (e.g. 'w-56', 'w-72'). */
  widthClass?: string;
  /** Surface styling (border, background, shadow, padding). */
  className?: string;
  kind?: ContextMenuKind;
  /** What the menu is about (the session's or file's name), read out when it opens. */
  label?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const isMenu = kind === 'menu';

  // Focus goes back to where it was when the menu closes — unless the action
  // (or an outside click) already put it somewhere else.
  useLayoutEffect(() => {
    const el = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const active = document.activeElement;
      const lost = !active || active === document.body || (el !== null && el.contains(active));
      if (lost && opener?.isConnected && opener !== document.body) focusQuietly(opener);
    };
  }, []);

  // Rows get their roles as they appear (async rows, inline confirms); when
  // the focused row is replaced, focus stays in the menu.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !isMenu) return;
    annotateMenu(el);
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      annotateMenu(el);
      const active = document.activeElement;
      if (!active || active === document.body) focusQuietly(keyboardLast ? (enabledItems(el)[0] ?? el) : el);
    });
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    return () => observer.disconnect();
  }, [isMenu]);

  // A hidden element cannot take focus, so this waits for the first placement.
  const placed = pos !== null;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !isMenu || !placed || el.contains(document.activeElement)) return;
    focusQuietly(keyboardLast ? (enabledItems(el)[0] ?? el) : el);
  }, [isMenu, placed]);

  // Measure before paint so the menu never flashes at an off-screen spot,
  // and again whenever its content (or the window) changes size.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () =>
      setPos(placeMenu(x, y, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight));
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(el);
    window.addEventListener('resize', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [x, y]);

  useLayoutEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      const el = ref.current;
      if (!isMenu || !el || e.defaultPrevented) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inside = active !== null && el.contains(active);
      // Keys typed somewhere else (a dialog the menu opened) are not the menu's.
      if (!inside && active !== null && active !== document.body) return;
      if (e.key === 'Tab') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const items = enabledItems(el);
      const at = active ? items.indexOf(active) : -1;
      const go = (item: HTMLElement | undefined) => {
        e.preventDefault();
        item?.focus();
      };
      // A text field in the menu (inline rename) keeps its keys; Up/Down leave it.
      const typing = inside && isTextEntryTarget(active);
      if (e.key === 'ArrowDown') go(items[(at + 1) % items.length]);
      else if (e.key === 'ArrowUp') go(items[at <= 0 ? items.length - 1 : at - 1]);
      else if (typing) return;
      else if (e.key === 'Home' || e.key === 'PageUp') go(items[0]);
      else if (e.key === 'End' || e.key === 'PageDown') go(items[items.length - 1]);
      else if (e.key === 'Enter' || e.key === ' ') {
        // Activated here, not by the browser: a row that is only marked
        // `aria-disabled` must not run, and Space must not scroll the menu.
        e.preventDefault();
        if (at >= 0) active?.click();
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        // A row that unfolds more rows opens with Right and closes with Left.
        const expanded = at >= 0 ? active?.getAttribute('aria-expanded') : null;
        if (expanded === (e.key === 'ArrowRight' ? 'false' : 'true')) {
          e.preventDefault();
          active?.click();
        }
      } else if (e.key.length === 1) {
        const letter = e.key.toLowerCase();
        const next = [...items.slice(at + 1), ...items.slice(0, at + 1)].find((item) =>
          (item.textContent ?? '').trim().toLowerCase().startsWith(letter),
        );
        if (next) go(next);
      }
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose, isMenu]);
  // Out of the corner at the click, whichever way the menu was flipped.
  useSurface(ref, 'menu', pos !== null, pos ? `${pos.x < x - 1 ? '100%' : '0%'} ${pos.y < y - 1 ? '100%' : '0%'}` : undefined);
  const { settings } = useSettings();

  return createPortal(
    <div
      ref={ref}
      role={isMenu ? 'menu' : undefined}
      aria-label={label}
      tabIndex={isMenu ? -1 : undefined}
      className={`fixed z-50 max-h-[calc(100vh-8px)] overflow-y-auto outline-none ${widthClass} ${className}`}
      style={{
        left: pos?.x ?? x,
        top: pos?.y ?? y,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div style={{ zoom: settings.uiZoom ? settings.uiZoom / 100 : undefined }}>{children}</div>
    </div>,
    document.body,
  );
}
