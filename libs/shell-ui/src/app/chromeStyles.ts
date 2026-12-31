/**
 * Class names shared by the app chrome (rail, session panel, strips, plugin
 * view headers), kept in one place so every surface uses the same metrics
 * and states. They only reference the design tokens from styles.css:
 *
 * - hover is a neutral fill (`--fill-1`), pressed `--fill-2`, selection
 *   `--fill-accent` — no accent colour swap, no borders
 * - regions are separated by a hairline, drawn as an inset shadow so the
 *   strip's content box keeps its full height
 */

/** A 40px top strip: tab strips, plugin view headers. */
export const stripClass =
  'flex h-10 shrink-0 items-center shadow-[inset_0_-1px_0_var(--hairline)]';

/** Borderless icon button (28px) for toolbars and view headers. */
export const ghostButtonClass =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)] active:bg-[var(--fill-2)] disabled:pointer-events-none disabled:opacity-40';

/** Same button in its "on" state (a toggled view option). */
export const ghostButtonActiveClass =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--fill-2)] text-[var(--text-primary)] transition-colors duration-[var(--dur-1)]';

/** Filled text button — the one primary action of a view. */
export const primaryButtonClass =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--text-inverted)] transition hover:brightness-110 disabled:pointer-events-none disabled:opacity-40';

/** Neutral text button. */
export const secondaryButtonClass =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--fill-2)] px-3 text-xs font-medium text-[var(--text-primary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--hairline-strong)] disabled:pointer-events-none disabled:opacity-40';

/** Text button without a fill. */
export const quietButtonClass =
  'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] px-2.5 text-xs text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40';

/** Single-line text field. */
export const fieldClass =
  'h-7 min-w-0 rounded-[var(--radius-md)] bg-[var(--bg)] px-2 text-xs text-[var(--text-primary)] outline-none shadow-[inset_0_0_0_1px_var(--hairline-strong)] placeholder:text-[var(--text-tertiary)] focus:shadow-[inset_0_0_0_1px_var(--accent),0_0_0_3px_var(--ring)]';

/** The scrim of a `Dialog`, with the box in the middle. */
export const dialogBackdropClass = 'fixed inset-0 z-50 flex items-center justify-center bg-black/40';

/** The scrim of a picker: the box hangs from the upper part of the window. */
export const dialogBackdropTopClass = 'fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[15vh]';

/** The box of a `Dialog`; add a width (`w-80`, `w-96`). It scrolls when it is taller than the window. */
export const dialogPanelClass =
  'max-h-[calc(100dvh-2rem)] max-w-[90vw] overflow-y-auto rounded-[var(--radius-xl)] bg-[var(--elevated)] p-5 shadow-[var(--shadow-pop)]';

/** The heading of a `Dialog`. */
export const dialogTitleClass = 'mb-3 text-sm font-semibold text-[var(--text-primary)]';

const dialogButtonBase =
  'rounded px-3 py-1.5 text-[13px] transition-[background-color,opacity] duration-[var(--dur-1)] disabled:pointer-events-none disabled:opacity-40';

/** Dialog action: the neutral choice (Cancel, a second option). */
export const dialogButtonClass = `${dialogButtonBase} border border-[var(--border)] bg-[var(--bg)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]`;

/** Dialog action: the one that goes ahead. */
export const dialogPrimaryButtonClass = `${dialogButtonBase} bg-[var(--accent)] text-[var(--text-inverted)] hover:opacity-90`;

/** Dialog action that deletes, closes or ends something. */
export const dialogDangerButtonClass = `${dialogButtonBase} bg-[var(--red)] text-[var(--text-inverted)] hover:opacity-90`;

/** Dialog action without a fill, under a stack of filled ones. */
export const dialogQuietButtonClass =
  'rounded px-3 py-1 text-[13px] text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-40';

/** Text field of a dialog; add `font-mono` for a path or a name of code. */
export const dialogFieldClass =
  'w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]';
