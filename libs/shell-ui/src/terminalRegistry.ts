import { Terminal } from '@xterm/xterm';
import { SerializeAddon } from '@xterm/addon-serialize';
import type { PtySize } from '@axn-term/session-backend';
import { createOutputScheduler } from './app/outputScheduler';
import { chordMatches } from './app/shortcuts';
import { registerDeviceStatus } from './terminalRenderer';
import { isMac } from './platform';

/**
 * Live xterm instances keyed by session id. ShellTerminal registers itself so
 * plugins can inspect the real screen instead of guessing from the output
 * stream (ANSI cursor movement is stripped before onOutput sees it).
 */
const terminals = new Map<string, Terminal>();

/**
 * PTY ids that must survive the next terminal-view unmount. Marked before a
 * state change that unmounts a view but keeps the backend process alive —
 * promoting a sub-shell to main shell (both views unmount), or turning
 * sub-shell tabs into standalone sessions. One-shot: the first unmount
 * consumes the flag.
 */
const keptAlivePtys = new Set<string>();

export function keepPtyAlive(ptyId: string): void {
  keptAlivePtys.add(ptyId);
}

export function takePtyKeepAlive(ptyId: string): boolean {
  return keptAlivePtys.delete(ptyId);
}

/**
 * Headless xterm buffers for sessions with no mounted view — sessions mount
 * plugin-style (only the selected one), but plugins must still read a live
 * screen (progress bars, agent task lists) and a remount repaints from the
 * freshest buffer, not a stale stash. Fed from the session-level output
 * subscription in ShellApp; dropped when the session goes away.
 */
const screenBuffers = new Map<string, Terminal>();

/** Backpressure for a session's PTY while its buffer queue is long. */
export interface BufferBackpressure {
  pause(): void;
  resume(): void;
  /**
   * Ordered PTY writer for the buffer's replies to terminal queries —
   * the buffer is the session's always-on answerer (see trackSessionBuffer).
   */
  write?(data: string): void;
}
const bufferBackpressure = new Map<string, BufferBackpressure>();
const bufferWriters = new Map<string, (data: string) => void>();

/**
 * Paces the writes into the headless buffers (see outputScheduler.ts): a
 * restore starts every shell at once, and N terminals parsing together starve
 * the main thread — the scheduler lets a couple parse at a time, the selected
 * session first, and writes straight through when nothing is contended.
 */
const bufferScheduler = createOutputScheduler({
  pause: (id) => bufferBackpressure.get(id)?.pause(),
  resume: (id) => bufferBackpressure.get(id)?.resume(),
});

export function trackSessionBuffer(id: string, backpressure?: BufferBackpressure): Terminal {
  let term = screenBuffers.get(id);
  if (!term) {
    const created = new Terminal({ allowProposedApi: true });
    screenBuffers.set(id, (term = created));
    bufferScheduler.register(id, { write: (data, done) => created.write(data, done) });
    // The buffer parses this PTY's output for the session's whole lifetime,
    // mounted view or not — it is the always-on answerer for terminal
    // queries. ConPTY shells block on the startup cursor-position query
    // until a reply arrives, and a view's answer only exists once its
    // onData listener is wired, which the query reliably races. Views
    // sharing this PTY suppress their own DSR reply (see ShellTerminal)
    // so the PTY receives exactly one answer.
    registerDeviceStatus(created, (data) => bufferWriters.get(id)?.(data));
  }
  if (backpressure) {
    bufferBackpressure.set(id, backpressure);
    if (backpressure.write) bufferWriters.set(id, backpressure.write);
  }
  return term;
}

/** Feed PTY output to the session's headless buffer (paced — see above). */
export function writeSessionBuffer(id: string, bytes: Uint8Array): void {
  bufferScheduler.push(id, bytes);
}

/** The session on screen: its buffer is fed first when output is queued. */
export function setBufferPriority(id: string | undefined): void {
  bufferScheduler.setPriority(id);
}

/** Queue state of the headless buffers — for the perf trace. */
export function bufferQueueStats() {
  return bufferScheduler.stats();
}

/**
 * Keep the headless buffer at the size the PTY was given. It starts at
 * xterm's 80x24 default; left there, a wide TUI screen wraps into 80-column
 * fragments and a remount replays them.
 */
export function resizeSessionBuffer(id: string, cols: number, rows: number): void {
  const term = screenBuffers.get(id);
  if (term && cols > 0 && rows > 0 && (term.cols !== cols || term.rows !== rows)) term.resize(cols, rows);
}

/** What a terminal's container fits. A terminal shared with a smaller device
 *  is drawn smaller than that. */
const fittedSizes = new WeakMap<Terminal, PtySize>();

export function fittedSize(term: Terminal): PtySize {
  return fittedSizes.get(term) ?? { cols: term.cols, rows: term.rows };
}

/** Kept for the headless buffer too: it outlives the view. */
export function setFittedSize(id: string, term: Terminal, size: PtySize): void {
  fittedSizes.set(term, size);
  const buffer = screenBuffers.get(id);
  if (buffer) fittedSizes.set(buffer, size);
}

export function smallerSize(a: PtySize, b: PtySize | undefined): PtySize {
  return b ? { cols: Math.min(a.cols, b.cols), rows: Math.min(a.rows, b.rows) } : a;
}

/** The PTY behind a headless buffer is shared at `size` (undefined = no
 *  longer). A buffer no view ever sized just takes what the PTY has. */
export function shareSessionBuffer(id: string, size: PtySize | undefined): void {
  const term = screenBuffers.get(id);
  const own = term && fittedSizes.get(term);
  const to = own ? smallerSize(own, size) : size;
  if (to) resizeSessionBuffer(id, to.cols, to.rows);
}

export function dropSessionBuffer(id: string): void {
  bufferScheduler.unregister(id);
  bufferBackpressure.delete(id);
  bufferWriters.delete(id);
  // A dropped buffer object is never adoptable again; a claim on its id
  // must not block the next buffer tracked under it.
  claimedBuffers.delete(id);
  screenBuffers.get(id)?.dispose();
  screenBuffers.delete(id);
}

/** Ids currently holding a headless buffer — for reconciliation. */
export function sessionBufferIds(): string[] {
  return [...screenBuffers.keys()];
}

export function hasSessionBuffer(id: string): boolean {
  return screenBuffers.has(id);
}

/**
 * Buffers claimed by a mounted view — the view opens the buffer's xterm into
 * its DOM (first mount) or re-appends it (later mounts), so a session switch
 * is a DOM move instead of a serialize → re-parse of the whole scrollback.
 * One claim per buffer: a second concurrent view for the same session (a
 * broadcast tile) serializes and replays like before.
 */
const claimedBuffers = new Set<string>();

export function claimSessionBuffer(id: string): Terminal | undefined {
  if (claimedBuffers.has(id)) return undefined;
  const term = screenBuffers.get(id);
  if (!term) return undefined;
  claimedBuffers.add(id);
  return term;
}

/**
 * Hand everything the scheduler still holds for `id` to its buffer now and
 * run `done` once the buffer has parsed it. A view adopting that buffer
 * keeps it hidden while a flush is outstanding, so switching to a chatty
 * session shows the finished screen instead of playing the missed output
 * back on it. Returns false when the buffer was already current (`done`
 * still runs, synchronously).
 */
export function flushSessionBuffer(id: string, done: () => void): boolean {
  return bufferScheduler.drain(id, done);
}

export function releaseSessionBuffer(id: string): void {
  claimedBuffers.delete(id);
}

/**
 * The terminal's scrollback and screen as one ANSI string (colors, modes and
 * the alternate screen of a running TUI included), or undefined when the id
 * has no live terminal. Used to carry a session's history into the window it
 * moves to — the PTY itself stays put and only replays new output. Falls
 * back to the session's headless buffer when no view is mounted.
 */
export async function serializeTerminal(id: string): Promise<string | undefined> {
  const term = terminals.get(id) ?? screenBuffers.get(id);
  if (!term) return undefined;
  // What is queued belongs in the snapshot — and only parsed output is
  // serializable, so wait for the buffer to report the drain complete.
  if (!terminals.has(id)) {
    await new Promise<void>((resolve) => void bufferScheduler.drain(id, resolve));
  }
  try {
    const addon = new SerializeAddon();
    term.loadAddon(addon);
    const data = addon.serialize();
    addon.dispose();
    return data || undefined;
  } catch {
    return undefined;
  }
}

// History handed over with a session that moved here from another window,
// keyed like `terminals` (session id for the main shell, tab id for a
// sub-shell). The terminal that reattaches to the PTY writes it once, before
// any live output.
const pendingReplays = new Map<string, string>();

export function setPendingReplay(id: string, data: string): void {
  pendingReplays.set(id, data);
}

export function takePendingReplay(id: string): string | undefined {
  const data = pendingReplays.get(id);
  pendingReplays.delete(id);
  return data;
}

// Reload replays live in sessionStorage under one JSON map keyed like
// `terminals`. sessionStorage survives `location.reload()` but not an app
// restart — exactly the lifetime of the backend PTYs, so a respawned shell
// never sees a dead terminal's stale screen.
const REPLAY_STORAGE_KEY = 'axn-term:terminal-replays';

function replayStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Serialize every live terminal for the next page load — called from the
 * Reload window path before `location.reload()`. PTYs survive the reload,
 * so each reattaching terminal restores its screen (scrollback, colors,
 * the alternate screen of a running TUI) instead of coming back blank.
 */
export async function stashTerminalReplays(storage: Storage | null = replayStorage()): Promise<void> {
  if (!storage) return;
  const replays: Record<string, string> = {};
  await Promise.all(
    [...new Set([...terminals.keys(), ...screenBuffers.keys()])].map(async (id) => {
      const data = await serializeTerminal(id);
      if (data) replays[id] = data;
    }),
  );
  try {
    storage.setItem(REPLAY_STORAGE_KEY, JSON.stringify(replays));
  } catch {
    // Quota exceeded — reload without replays rather than not reloading.
  }
}

/** One-shot reload replay for `id`, mirroring `takePendingReplay`. */
export function takeReloadReplay(id: string, storage: Storage | null = replayStorage()): string | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(REPLAY_STORAGE_KEY);
    if (!raw) return undefined;
    const replays = JSON.parse(raw) as Record<string, unknown>;
    const data = replays[id];
    delete replays[id];
    storage.setItem(REPLAY_STORAGE_KEY, JSON.stringify(replays));
    return typeof data === 'string' ? data : undefined;
  } catch {
    return undefined;
  }
}

/** The size this window's view of the terminal has room for. */
export function terminalSize(id: string): PtySize | undefined {
  const term = terminals.get(id);
  return term && fittedSize(term);
}

export function registerTerminal(sessionId: string, term: Terminal): void {
  terminals.set(sessionId, term);
}

export function unregisterTerminal(sessionId: string, term: Terminal): void {
  if (terminals.get(sessionId) === term) terminals.delete(sessionId);
}

/** The id `term` is registered under (session id, or a sub-shell's tab id). */
export function terminalIdOf(term: Terminal): string | undefined {
  for (const [id, t] of terminals) if (t === term) return id;
  return undefined;
}

/**
 * The session's live screen text — the bottom-most `rows` buffer lines,
 * trimmed right — regardless of scroll position. Empty when the session has
 * no terminal.
 */
export function getScreenLines(sessionId: string): string[] {
  const term = terminals.get(sessionId) ?? screenBuffers.get(sessionId);
  if (!term) return [];
  if (!terminals.has(sessionId)) bufferScheduler.drain(sessionId);
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let row = 0; row < term.rows; row++) {
    lines.push(buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
  }
  return lines;
}

// Terminal by DOM element — the app-wide context menu resolves the terminal
// under the pointer (main shell or sub-shell tab) to copy from / paste into.
const terminalElements = new WeakMap<Element, Terminal>();

// The last selection the user made in each terminal. A program in the
// terminal can make xterm drop the live selection behind the user's back
// (xterm clears it on anything it counts as input — e.g. with Claude Code
// in the foreground the selection was gone by the time the right-click
// menu read it), so Copy falls back to this. Only the user deselecting —
// a left click in the terminal or typing — forgets it.
const lastSelections = new WeakMap<Terminal, string>();

export function registerTerminalElement(el: Element, term: Terminal): () => void {
  terminalElements.set(el, term);
  const selectionSub = term.onSelectionChange(() => {
    const text = term.getSelection();
    if (text) lastSelections.set(term, text);
  });
  const forget = () => lastSelections.delete(term);
  const onMouseDown = (event: Event) => {
    if ((event as MouseEvent).button === 0) forget();
  };
  // typing deselects; ⌘C/Ctrl+Shift+C and other shortcuts do not
  const onKeyDown = (event: Event) => {
    const key = event as KeyboardEvent;
    if (!key.metaKey && !key.ctrlKey) forget();
  };
  // capture phase: before xterm handles (and possibly re-selects on) the click
  el.addEventListener('mousedown', onMouseDown, true);
  el.addEventListener('keydown', onKeyDown, true);
  return () => {
    if (terminalElements.get(el) === term) terminalElements.delete(el);
    selectionSub.dispose();
    el.removeEventListener('mousedown', onMouseDown, true);
    el.removeEventListener('keydown', onKeyDown, true);
    forget();
  };
}

/** Largest OSC 52 base64 payload honoured (~768 KB of text). */
export const OSC52_MAX_PAYLOAD = 1024 * 1024;

/**
 * OSC 52 "set clipboard" — the payload of `ESC ] 52 ; <targets> ; <base64>`
 * as the text to copy. Read requests (`?`), clears (empty) and malformed or
 * oversized payloads yield undefined: programs may write the clipboard,
 * never read it.
 */
export function parseOsc52(data: string): string | undefined {
  const sep = data.indexOf(';');
  if (sep < 0) return undefined;
  const payload = data.slice(sep + 1);
  if (!payload || payload === '?' || payload.length > OSC52_MAX_PAYLOAD) return undefined;
  try {
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the user is in this terminal right now: the app window has focus
 * and xterm's input (or anything else inside the terminal) is the active
 * element. Gates OSC 52 so output from a background or unfocused terminal
 * (`cat` of a hostile file, ssh, curl) cannot rewrite the clipboard.
 */
export function terminalHasFocus(term: Terminal): boolean {
  const el = term.element;
  if (!el) return false;
  const doc = el.ownerDocument;
  const active = doc.activeElement;
  return !!active && el.contains(active) && doc.hasFocus();
}

/**
 * Honour OSC 52 writes from the program in the terminal. TUIs that track the
 * mouse themselves (Claude Code) draw their own selection and copy it this
 * way — xterm has no selection of its own then, so the text is also what
 * the context menu's Copy offers. `allow` is asked per write (setting +
 * focus); a refused write is swallowed so it never reaches the screen.
 */
export function handleClipboardWrites(
  term: Terminal,
  copy: (text: string) => void,
  allow: () => boolean = () => true,
): { dispose(): void } {
  return term.parser.registerOscHandler(52, (data) => {
    const text = parseOsc52(data);
    if (text && allow()) {
      copy(text);
      lastSelections.set(term, text);
    }
    return true;
  });
}

/** What Copy should copy: the live selection, else the user's last one. */
export function terminalSelection(term: Terminal): string {
  return term.getSelection() || lastSelections.get(term) || '';
}

/**
 * Ctrl+Shift+C on Linux and Windows — WebKitGTK has no copy key for it, so no
 * `copy` event comes. True: handled here.
 */
export function handleCopyShortcut(
  event: KeyboardEvent,
  term: Terminal,
  copy: (text: string) => void | Promise<void>,
): boolean {
  if (isMac || !chordMatches(event, { ctrl: true, shift: true, key: 'c' })) return false;
  if (event.type !== 'keydown') return true;
  event.preventDefault();
  const text = terminalSelection(term);
  if (!text) return true;
  void Promise.resolve(copy(text)).catch(() => {});
  term.clearSelection();
  return true;
}

/**
 * A raw token resolved by a terminal's path/URL detection — the same check
 * the hover link provider runs, reused by the context menu for a manual
 * selection (which the token scan may never have seen as a link).
 */
export type SelectionResolver = (
  token: string,
) => Promise<{ stat: { path: string; isDir: boolean }; isUrl: boolean } | null>;

const selectionResolvers = new WeakMap<Terminal, SelectionResolver>();

/** Set by a terminal view that knows how to resolve tokens for its buffer. */
export function registerSelectionResolver(term: Terminal, resolve: SelectionResolver): void {
  selectionResolvers.set(term, resolve);
}

export function unregisterSelectionResolver(term: Terminal, resolve: SelectionResolver): void {
  if (selectionResolvers.get(term) === resolve) selectionResolvers.delete(term);
}

export function selectionResolver(term: Terminal): SelectionResolver | undefined {
  return selectionResolvers.get(term);
}

/** The terminal whose container holds `target`, if any. */
export function terminalAt(target: EventTarget | null): Terminal | undefined {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
    const term = terminalElements.get(el);
    if (term) return term;
  }
  return undefined;
}

/**
 * Input handle for a PTY-backed view, keyed by registration id (session id
 * for main shells, tab id for sub-shells). `send` injects bytes through the
 * view's normal onData pipeline — hidden-command interception, sub-shell
 * exit/re-run handling — instead of writing the PTY directly. Used by the
 * touch key bar.
 */
export interface TerminalInput {
  send: (data: string) => void;
  /** Insert text like a clipboard paste — bracketed when the program asked for it. */
  paste: (text: string) => void;
  /** The program switched the cursor keys to `ESC O x` (DECCKM). */
  applicationCursorKeys: () => boolean;
  /** Rewrite the next character typed on the keyboard; null withdraws it. */
  modifyNext: (modify: ((char: string) => string) | null) => void;
  /** Focus the terminal — also summons the soft keyboard on touch devices. */
  focus: () => void;
}

const terminalInputs = new Map<string, TerminalInput>();

export function registerTerminalInput(id: string, input: TerminalInput): void {
  terminalInputs.set(id, input);
}

export function unregisterTerminalInput(id: string, input: TerminalInput): void {
  if (terminalInputs.get(id) === input) terminalInputs.delete(id);
}

export function terminalInput(id: string): TerminalInput | undefined {
  return terminalInputs.get(id);
}
