import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { surfaceRef } from '../motion';
import { dialogBackdropClass, dialogTitleClass } from './chromeStyles';

export interface DialogProps {
  children: ReactNode;
  /** `alertdialog` for a confirmation that interrupts; `dialog` otherwise. */
  role?: 'dialog' | 'alertdialog';
  /**
   * The accessible name, for a dialog without a `<DialogTitle>`. With one,
   * the title names the dialog and this is ignored.
   */
  label?: string;
  /** Called by Escape and by a click on the scrim, where those are on. */
  onClose?: () => void;
  /** Off for a dialog that must not be dismissed (or not right now). */
  closeOnEscape?: boolean;
  /** A click on the dimmed area around the dialog closes it. Off by default. */
  closeOnScrim?: boolean;
  /**
   * What Enter does while the focus is on something that does not use Enter
   * itself: the dialog, its text, a single-line text field — and ⌘/Ctrl+Enter
   * in a multi-line one. Never runs while a button or link has the focus:
   * Enter activates that control and nothing else.
   */
  onDefaultAction?: () => void;
  /**
   * Where the focus goes on open. `auto`: the element marked
   * `data-autofocus` (or the first control inside it), else the first
   * control, else the dialog. `panel`: the
   * dialog itself (touch screens, where a focused field opens the keyboard).
   */
  initialFocus?: 'auto' | 'panel';
  /** Classes of the dialog box — see `dialogPanelClass`. */
  className?: string;
  /** Classes of the scrim, which also places the box. */
  backdropClassName?: string;
  /** `data-testid` of the scrim. */
  testId?: string;
  /** Keys the content handles itself (arrow keys in a list, …). */
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  /**
   * Appears and goes without motion: for a dialog that is typed into from
   * the first frame (the command palette).
   */
  instant?: boolean;
}

interface DialogParts {
  titleId: string;
  descriptionId: string;
  /** A title or description is on screen; returns its unregister. */
  register: (part: 'title' | 'description') => () => void;
}

const DialogContext = createContext<DialogParts | null>(null);

const TABBABLE =
  'button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]';

const visible = (el: Element) => el.getClientRects().length > 0;

/** The controls Tab stops at, in order. */
function tabStops(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) =>
      el.getAttribute('tabindex') !== '-1' &&
      !el.hasAttribute('data-dialog-edge') &&
      !el.closest('[inert]') &&
      visible(el),
  );
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);
const USES_ENTER =
  'button, a[href], select, summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="option"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"]';

/** True where Enter belongs to the focused control, not to the dialog. */
function usesEnterItself(target: Element, event: KeyboardEvent): boolean {
  if (target instanceof HTMLTextAreaElement) return !(event.metaKey || event.ctrlKey);
  if (target instanceof HTMLInputElement) return !TEXT_INPUT_TYPES.has(target.type);
  return target.closest(USES_ENTER) !== null;
}

/** Open dialogs, the topmost last. Only that one answers keys. */
const openDialogs: object[] = [];

/** How many open dialogs hold an element inert, and how many need it live. */
const held = new Map<Element, { inert: number; live: number }>();

function hold(el: Element, what: 'inert' | 'live', by: 1 | -1) {
  const entry = held.get(el) ?? { inert: 0, live: 0 };
  entry[what] += by;
  if (entry.inert > 0 && entry.live === 0) el.setAttribute('inert', '');
  else el.removeAttribute('inert');
  if (entry.inert === 0 && entry.live === 0) held.delete(el);
  else held.set(el, entry);
}

/**
 * Makes everything around `el` inert: the siblings of it and of each of its
 * ancestors, up to the body. What is added to the page later (a menu or a
 * tooltip portalled into the body) stays usable. Returns the undo.
 */
function isolate(el: HTMLElement): () => void {
  const undo: (() => void)[] = [];
  for (let node: HTMLElement = el; node !== document.body && node.parentElement; node = node.parentElement) {
    // A dialog opened from inside a region an earlier dialog made inert, or
    // in the same moment as another one, which took it for the background.
    if (held.has(node)) {
      const ancestor = node;
      hold(ancestor, 'live', 1);
      undo.push(() => hold(ancestor, 'live', -1));
    }
    for (const sibling of node.parentElement.children) {
      if (sibling === node) continue;
      // Inert by someone else's hand (a fading copy, the app's own markup).
      if (sibling.hasAttribute('inert') && !held.has(sibling)) continue;
      hold(sibling, 'inert', 1);
      undo.push(() => hold(sibling, 'inert', -1));
    }
  }
  return () => undo.forEach((fn) => fn());
}

/**
 * The app's modal dialog: a scrim with the box on it.
 *
 * - `role="dialog"` (or `alertdialog`), `aria-modal`, named by its
 *   `<DialogTitle>` (or `label`) and described by its `<DialogDescription>`.
 * - The focus moves in on open — to the element marked `data-autofocus`, else
 *   the first control — stays inside on Tab and Shift+Tab, and goes back to
 *   where it was on close. Everything behind is `inert`, so neither the
 *   pointer nor the keyboard reaches the terminal under the scrim.
 * - Escape closes (`closeOnEscape`), a scrim click only where asked
 *   (`closeOnScrim`). Content that uses Escape itself stops the event or
 *   calls `preventDefault()`.
 * - Enter activates the focused control. `onDefaultAction` runs only from a
 *   place that has no use for Enter — never from another button.
 *
 * It plays in and out through the motion layer's `dialog` surface (not with
 * `instant`). Render it only while it is open.
 */
export function Dialog({
  children,
  role = 'dialog',
  label,
  onClose,
  closeOnEscape = true,
  closeOnScrim = false,
  onDefaultAction,
  initialFocus = 'auto',
  className = '',
  backdropClassName = dialogBackdropClass,
  testId,
  onKeyDown,
  instant = false,
}: DialogProps) {
  const box = useRef<HTMLDivElement>(null);
  // Read while rendering: a child's `autoFocus` moves the focus before any
  // effect of this component runs.
  const [opener] = useState(() => document.activeElement);
  const titleId = useId();
  const descriptionId = useId();
  const [parts, setParts] = useState({ title: 0, description: 0 });
  const register = useCallback((part: 'title' | 'description') => {
    setParts((p) => ({ ...p, [part]: p[part] + 1 }));
    return () => setParts((p) => ({ ...p, [part]: p[part] - 1 }));
  }, []);
  const context = useMemo(() => ({ titleId, descriptionId, register }), [titleId, descriptionId, register]);

  const latest = useRef({ onClose, closeOnEscape, onDefaultAction });
  useEffect(() => {
    latest.current = { onClose, closeOnEscape, onDefaultAction };
  });
  const pressedInside = useRef(false);

  useLayoutEffect(() => {
    const panel = box.current;
    if (!panel) return;
    // Opened by a dialog that closed in the same moment: its control is gone
    // and it has already handed the focus back, to where this one returns it.
    const from = opener?.isConnected ? opener : panel.contains(document.activeElement) ? null : document.activeElement;
    const release = isolate(panel.parentElement ?? panel);
    if (!panel.contains(document.activeElement)) {
      const auto = initialFocus === 'auto';
      const marked = auto ? panel.querySelector<HTMLElement>('[data-autofocus]') : null;
      // The mark may sit on a wrapper around a control this file does not own.
      const target = marked?.matches(TABBABLE) ? marked : marked?.querySelector<HTMLElement>(TABBABLE);
      (target ?? (auto ? tabStops(panel)[0] : undefined) ?? panel).focus();
    }
    return () => {
      release();
      if (from instanceof HTMLElement && from.isConnected && from !== document.body) from.focus();
    };
    // Once per opening: the dialog is mounted while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const me = {};
    openDialogs.push(me);
    const onKey = (event: KeyboardEvent) => {
      const panel = box.current;
      if (!panel || openDialogs[openDialogs.length - 1] !== me) return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      const inside = !!target && panel.contains(target);
      // Keys of something layered over the dialog (a menu it opened) are not
      // the dialog's. A focus that fell back to the page is.
      const adrift = !target || target === document.body || target === document.documentElement;
      if (!inside && !adrift) return;

      if (event.key === 'Tab') {
        // From the box itself, or from nowhere, Tab starts at the ends.
        if (inside && target !== panel) return;
        const stops = tabStops(panel);
        event.preventDefault();
        (stops[event.shiftKey ? stops.length - 1 : 0] ?? panel).focus();
      } else if (event.key === 'Escape') {
        if (event.defaultPrevented || !latest.current.closeOnEscape) return;
        latest.current.onClose?.();
      } else if (event.key === 'Enter') {
        const run = latest.current.onDefaultAction;
        if (!run || event.defaultPrevented || event.isComposing || event.repeat) return;
        if (inside && target && usesEnterItself(target, event)) return;
        event.preventDefault();
        run();
      }
    };
    // On the document, after the content's own handlers.
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      openDialogs.splice(openDialogs.indexOf(me), 1);
    };
  }, []);

  const wrap = (to: 'first' | 'last') => () => {
    const panel = box.current;
    if (!panel) return;
    const stops = tabStops(panel);
    (stops[to === 'first' ? 0 : stops.length - 1] ?? panel).focus();
  };

  return (
    <div
      ref={instant ? undefined : surfaceRef('dialog')}
      className={backdropClassName}
      data-testid={testId}
      onMouseDown={(e) => {
        pressedInside.current = e.target !== e.currentTarget;
        // The scrim takes no focus: it stays in the dialog.
        if (!pressedInside.current) e.preventDefault();
      }}
      onClick={(e) => {
        // A press that began in the box and ended outside (a selection
        // dragged too far) is not a click on the scrim.
        const dragged = pressedInside.current;
        pressedInside.current = false;
        if (closeOnScrim && !dragged && e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        ref={box}
        role={role}
        aria-modal="true"
        aria-label={parts.title > 0 ? undefined : label}
        aria-labelledby={parts.title > 0 ? titleId : undefined}
        aria-describedby={parts.description > 0 ? descriptionId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={`${className} outline-none`}
      >
        <span tabIndex={0} aria-hidden data-dialog-edge onFocus={wrap('last')} />
        <DialogContext.Provider value={context}>{children}</DialogContext.Provider>
        <span tabIndex={0} aria-hidden data-dialog-edge onFocus={wrap('first')} />
      </div>
    </div>
  );
}

function useDialogPart(part: 'title' | 'description'): string | undefined {
  const dialog = useContext(DialogContext);
  const register = dialog?.register;
  useLayoutEffect(() => register?.(part), [register, part]);
  return part === 'title' ? dialog?.titleId : dialog?.descriptionId;
}

/** The dialog's heading; it names the dialog. */
export function DialogTitle({ children, className = dialogTitleClass }: { children: ReactNode; className?: string }) {
  const id = useDialogPart('title');
  return (
    <h2 id={id} className={className}>
      {children}
    </h2>
  );
}

/** The text that says what the dialog is about; read out when it opens. */
export function DialogDescription({ children, className }: { children: ReactNode; className?: string }) {
  const id = useDialogPart('description');
  return (
    <div id={id} className={className}>
      {children}
    </div>
  );
}
