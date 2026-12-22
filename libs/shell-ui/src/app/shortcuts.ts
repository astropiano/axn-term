import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';

type ShortcutKeyEvent = Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'> & {
  /** Physical key (`Digit1`) — optional so plain test objects still match. */
  code?: string;
};

/**
 * The app-wide session/workspace/tab navigation shortcuts handled on
 * `window` by ShellApp: `Ctrl/⌘+Alt+←/→/↑/↓` (tabs, sessions) and
 * `Ctrl/⌘+Alt+Shift+↑/↓` (workspaces). xterm turns these into escape
 * sequences and stops propagation, so terminals must let them through
 * (custom key handler → false) for the shortcuts to work while focused.
 */
export function isAppNavigationShortcut(event: ShortcutKeyEvent): boolean {
  if (!event.altKey || (!event.metaKey && !event.ctrlKey)) return false;
  if (event.shiftKey) return event.key === 'ArrowUp' || event.key === 'ArrowDown';
  return (
    event.key === 'ArrowUp' ||
    event.key === 'ArrowDown' ||
    event.key === 'ArrowLeft' ||
    event.key === 'ArrowRight'
  );
}

/**
 * Reload the window: `⌘⇧R` (macOS) / `Ctrl+Shift+R`. Shift keeps it clear of
 * the shell's own Ctrl+R (reverse search) and of an accidental ⌘R. Like the
 * navigation shortcuts, terminals must let it through to ShellApp.
 */
export function isReloadShortcut(event: ShortcutKeyEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === 'r'
  );
}

/**
 * Rail view shortcuts: `⌘1`…`⌘9` open the 1st…9th rail view (`Ctrl` instead
 * of `⌘` on Linux/Windows). Returns the 0-based position of the view, or
 * `null` when the event is not such a shortcut.
 *
 * `⌘0`/`Ctrl+0` is deliberately not part of it: the desktop app menu binds
 * it to View → Actual Size (zoom reset), so it never reaches the page.
 *
 * Only the platform's own modifier counts — on macOS `Ctrl+digit` stays with
 * the terminal — and no other modifier may be held. The digit is read from
 * the physical key first (`event.code`), so layouts whose number row needs
 * Shift (AZERTY) work too; `event.key` covers the numpad.
 *
 * Handled on `window` by ShellApp; like the navigation shortcuts, terminals
 * must let it through (custom key handler → false).
 */
export function railViewShortcutIndex(event: ShortcutKeyEvent, mac: boolean): number | null {
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || event.altKey || event.shiftKey) return null;
  const digit = /^Digit(\d)$/.exec(event.code ?? '')?.[1] ?? (/^\d$/.test(event.key) ? event.key : undefined);
  if (digit === undefined || digit === '0') return null;
  return Number(digit) - 1;
}

/**
 * The shortcut of the rail view at 0-based `index` as shown in tooltips
 * (`⌘3`, `Ctrl+3`), or `undefined` past the ninth view.
 */
export function railViewShortcutLabel(index: number, mac: boolean): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 8) return undefined;
  return mac ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

/** `aria-keyshortcuts` value for the rail view at `index`. */
export function railViewAriaShortcut(index: number, mac: boolean): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 8) return undefined;
  return `${mac ? 'Meta' : 'Control'}+${index + 1}`;
}

/**
 * Show/hide the session panel: `⌃⌘S` on macOS (the system's "Show/Hide
 * Sidebar"), `Ctrl+Shift+S` on Linux/Windows — clear of the shell's own
 * `Ctrl+S` (XOFF). Handled on `window` by ShellApp; terminals let it through.
 */
export function isPanelToggleShortcut(event: ShortcutKeyEvent, mac: boolean): boolean {
  const isS = event.key.toLowerCase() === 's' || event.code === 'KeyS';
  if (!isS || event.altKey) return false;
  return mac
    ? event.metaKey && event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
}

/** The panel toggle shortcut as shown in tooltips. */
export function panelToggleShortcutLabel(mac: boolean): string {
  return mac ? '⌃⌘S' : 'Ctrl+Shift+S';
}

/**
 * The window-chrome shortcuts ShellApp handles besides navigation and
 * reload: rail views, the panel toggle and the command registry's own
 * (`COMMAND_SHORTCUTS`: palette, new/close session and tab). Terminals use this (with the
 * other two checks) to let the keys bubble instead of sending them to the
 * shell.
 */
export function isAppChromeShortcut(event: ShortcutKeyEvent, mac: boolean): boolean {
  return (
    railViewShortcutIndex(event, mac) !== null ||
    isPanelToggleShortcut(event, mac) ||
    isCommandShortcut(event, mac)
  );
}

/**
 * F2 renames the selected session. Only handled while focus is outside
 * terminals and text fields (`isTextEntryTarget`), so TUI programs such as
 * htop or mc keep their own F2.
 */
export function isRenameShortcut(event: ShortcutKeyEvent): boolean {
  return event.key === 'F2' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
}

/** Focus sits in a terminal or a text field: its keys belong to that element. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return true;
  return el.closest('input, textarea, select, [contenteditable="true"], .xterm') !== null;
}

/**
 * Find in the open editor: `⌘F` on macOS, `Ctrl+F` elsewhere — the binding
 * every editor and browser uses. Views handle it themselves (Monaco binds
 * it natively while its textarea is focused); this is for when focus sits
 * elsewhere in the view — the file tree, a toolbar.
 */
export function isFindShortcut(event: ShortcutKeyEvent, mac: boolean): boolean {
  if (event.key.toLowerCase() !== 'f' || event.altKey || event.shiftKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * Search the whole folder tree: `⇧⌘F` on macOS, `Ctrl+Shift+F` elsewhere —
 * the IDE "search in files" chord. Scopes to the view that owns the tree;
 * terminals never see it (it is handled inside the view's DOM only).
 */
export function isTreeSearchShortcut(event: ShortcutKeyEvent, mac: boolean): boolean {
  if (event.key.toLowerCase() !== 'f' || !event.shiftKey || event.altKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** The find shortcut as shown in tooltips. */
export function findShortcutLabel(mac: boolean): string {
  return mac ? '⌘F' : 'Ctrl+F';
}

/** The tree-search shortcut as shown in tooltips. */
export function treeSearchShortcutLabel(mac: boolean): string {
  return mac ? '⇧⌘F' : 'Ctrl+Shift+F';
}

// ---------------------------------------------------------------------------
// The shortcut table. Every app shortcut is one entry here: the command
// registry (`commands.ts`) binds its actions to these ids, the Settings page
// "Keyboard shortcuts" lists them, and the palette shows them. The older
// predicates above stay the matchers of their shortcuts; `shortcuts.test.ts`
// checks that each of them accepts exactly what the table says.
// ---------------------------------------------------------------------------

/**
 * Where the app runs, as far as keys are concerned. `windowKeys`: the app
 * owns its window's keyboard (desktop). In a browser tab the tab and window
 * chords (⌘T, ⌘W, Ctrl+Shift+T, …) belong to the browser and never reach the
 * page, so the shortcuts that need them stay unbound there.
 */
export interface ShortcutEnv {
  mac: boolean;
  windowKeys: boolean;
}

/**
 * Where a chord is taken:
 * - `everywhere` — also in a terminal (which lets it through) and in fields;
 * - `outsideEditor` — not in the code editor, which has its own use for it;
 * - `outsideTerminal` — not in a terminal: the key is the shell's there;
 * - `outsideText` — only while neither a terminal nor a text field has the
 *   focus.
 */
export type ChordScope = 'everywhere' | 'outsideEditor' | 'outsideTerminal' | 'outsideText';

/** One key combination. Modifiers match exactly: an unlisted one must be up. */
export interface Chord {
  /** `KeyboardEvent.key`: a lower-case letter, a digit, `,`, or a key name (`ArrowUp`, `F2`). */
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  /** Default: `everywhere`. */
  scope?: ChordScope;
}

export type ShortcutId =
  | 'palette.open'
  | 'sessions.search'
  | 'settings.open'
  | 'window.new'
  | 'window.reload'
  | 'panel.toggle'
  | 'session.new'
  | 'session.close'
  | 'session.rename'
  | 'session.next'
  | 'session.previous'
  | 'workspace.next'
  | 'workspace.previous'
  | 'tab.new'
  | 'tab.close'
  | 'tab.next'
  | 'tab.previous'
  | 'view.rail'
  | 'file.find'
  | 'file.searchTree';

export type ShortcutGroup = 'general' | 'sessions' | 'tabs' | 'views' | 'files';

export const SHORTCUT_GROUPS: { id: ShortcutGroup; title: MessageDescriptor }[] = [
  { id: 'general', title: msg`General` },
  { id: 'sessions', title: msg`Sessions and workspaces` },
  { id: 'tabs', title: msg`Tabs` },
  { id: 'views', title: msg`Views` },
  { id: 'files', title: msg`Files and editor` },
];

export interface AppShortcut {
  id: ShortcutId;
  /** What it does, as the Settings page and the palette name it. */
  title: MessageDescriptor;
  group: ShortcutGroup;
  /** The chords on this platform; none where it is unbound. */
  chords: (env: ShortcutEnv) => Chord[];
  /** How the chords are written where one label stands for several (`⌘1 … ⌘9`). */
  display?: (env: ShortcutEnv) => string[];
  /** Words to find it by in the settings search. */
  keywords?: string;
}

/** `key` with the platform's own modifier: ⌘ on macOS, Ctrl elsewhere. */
const mod = (mac: boolean, key: string, more: Omit<Chord, 'key'> = {}): Chord =>
  mac ? { key, meta: true, ...more } : { key, ctrl: true, ...more };

/**
 * A letter chord of the app: `⌘<key>` on macOS, `Ctrl+Shift+<key>` on Linux
 * and Windows — Ctrl+letter alone is the shell's (Ctrl+K kills the line,
 * Ctrl+W a word, Ctrl+T swaps characters), and a terminal cannot tell
 * Ctrl+Shift+letter from it, so nothing typed is lost.
 */
const app = (mac: boolean, key: string, more: Omit<Chord, 'key'> = {}): Chord =>
  mac ? { key, meta: true, ...more } : { key, ctrl: true, shift: true, ...more };

const arrows = (mac: boolean, key: string, shift = false): Chord[] => [
  mod(mac, key, { alt: true, ...(shift ? { shift } : {}) }),
];

export const APP_SHORTCUTS: AppShortcut[] = [
  {
    id: 'palette.open',
    title: msg`Open the command palette`,
    group: 'general',
    keywords: 'commands actions search quick open',
    // ⌘K is free on macOS (no ⌘ chord reaches a shell) except in the code
    // editor, where it starts the editor's own chords. Ctrl+K is "kill
    // line" in every shell and deletes to the end of the line in editors,
    // so on Linux and Windows it opens the palette only while neither has
    // the focus; Ctrl+Shift+P works everywhere.
    chords: ({ mac }) =>
      mac
        ? [
            { key: 'k', meta: true, scope: 'outsideEditor' },
            { key: 'p', meta: true, shift: true },
          ]
        : [
            { key: 'p', ctrl: true, shift: true },
            { key: 'k', ctrl: true, scope: 'outsideText' },
          ],
  },
  {
    id: 'sessions.search',
    title: msg`Search sessions`,
    group: 'general',
    keywords: 'find go to jump switch session',
    // The code editor keeps the chord for "go to symbol".
    chords: ({ mac }) => [
      mac
        ? { key: 'o', meta: true, shift: true, scope: 'outsideEditor' }
        : { key: 'o', ctrl: true, shift: true, scope: 'outsideEditor' },
    ],
  },
  {
    id: 'settings.open',
    title: msg`Open settings`,
    group: 'general',
    keywords: 'preferences options',
    // The app menu's Preferences… accelerator: desktop only.
    chords: ({ mac, windowKeys }) => (windowKeys ? [mod(mac, ',')] : []),
  },
  {
    id: 'window.new',
    title: msg`New window`,
    group: 'general',
    // Ctrl+N is "next history line" in a shell.
    chords: ({ mac, windowKeys }) =>
      !windowKeys ? [] : mac ? [{ key: 'n', meta: true }] : [{ key: 'n', ctrl: true, scope: 'outsideTerminal' }],
  },
  {
    id: 'window.reload',
    title: msg`Reload window`,
    group: 'general',
    keywords: 'refresh restart',
    chords: ({ mac }) => [app(mac, 'r', { shift: true })],
  },
  {
    id: 'panel.toggle',
    title: msg`Show or hide the session panel`,
    group: 'general',
    keywords: 'sidebar side bar list',
    chords: ({ mac }) => [mac ? { key: 's', meta: true, ctrl: true } : { key: 's', ctrl: true, shift: true }],
  },
  {
    id: 'session.new',
    title: msg`New session`,
    group: 'sessions',
    keywords: 'terminal shell open create add',
    // ⌘N is "New window"; the browser keeps both for its own windows.
    chords: ({ mac, windowKeys }) => (windowKeys ? [app(mac, 'n', { shift: true })] : []),
  },
  {
    id: 'session.close',
    title: msg`Close session`,
    group: 'sessions',
    keywords: 'end quit kill terminal',
    // ⌘W is the macOS menu's "Close window" and never reaches the page.
    chords: ({ mac, windowKeys }) =>
      !windowKeys ? [] : mac ? [{ key: 'w', meta: true, shift: true }] : [{ key: 'q', ctrl: true, shift: true }],
  },
  {
    id: 'session.rename',
    title: msg`Rename session`,
    group: 'sessions',
    // TUI programs (htop, mc) have their own F2.
    chords: () => [{ key: 'F2', scope: 'outsideText' }],
  },
  {
    id: 'session.next',
    title: msg`Next session`,
    group: 'sessions',
    keywords: 'switch down',
    chords: ({ mac }) => arrows(mac, 'ArrowDown'),
  },
  {
    id: 'session.previous',
    title: msg`Previous session`,
    group: 'sessions',
    keywords: 'switch up',
    chords: ({ mac }) => arrows(mac, 'ArrowUp'),
  },
  {
    id: 'workspace.next',
    title: msg`Next workspace`,
    group: 'sessions',
    keywords: 'switch down',
    chords: ({ mac }) => arrows(mac, 'ArrowDown', true),
  },
  {
    id: 'workspace.previous',
    title: msg`Previous workspace`,
    group: 'sessions',
    keywords: 'switch up',
    chords: ({ mac }) => arrows(mac, 'ArrowUp', true),
  },
  {
    id: 'tab.new',
    title: msg`New sub-shell tab`,
    group: 'tabs',
    keywords: 'terminal shell open create add',
    chords: ({ mac, windowKeys }) => (windowKeys ? [app(mac, 't')] : []),
  },
  {
    id: 'tab.close',
    title: msg`Close tab`,
    group: 'tabs',
    // ⌘W is taken (see session.close), so macOS adds ⌥.
    chords: ({ mac, windowKeys }) =>
      !windowKeys ? [] : mac ? [{ key: 'w', meta: true, alt: true }] : [{ key: 'w', ctrl: true, shift: true }],
  },
  {
    id: 'tab.next',
    title: msg`Next tab`,
    group: 'tabs',
    keywords: 'switch right',
    chords: ({ mac }) => arrows(mac, 'ArrowRight'),
  },
  {
    id: 'tab.previous',
    title: msg`Previous tab`,
    group: 'tabs',
    keywords: 'switch left',
    chords: ({ mac }) => arrows(mac, 'ArrowLeft'),
  },
  {
    id: 'view.rail',
    title: msg`Open the first to ninth view of the rail`,
    group: 'views',
    keywords: 'plugin tool docker git 1 2 3 4 5 6 7 8 9',
    chords: ({ mac }) => ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => mod(mac, digit)),
    display: ({ mac }) => [`${railViewShortcutLabel(0, mac)} … ${railViewShortcutLabel(8, mac)}`],
  },
  {
    id: 'file.find',
    title: msg`Find in the open file`,
    group: 'files',
    keywords: 'search editor',
    chords: ({ mac }) => [mod(mac, 'f')],
  },
  {
    id: 'file.searchTree',
    title: msg`Search the folder tree`,
    group: 'files',
    keywords: 'find files ide browser',
    chords: ({ mac }) => [mod(mac, 'f', { shift: true })],
  },
];

const SHORTCUT_BY_ID = new Map(APP_SHORTCUTS.map((s) => [s.id, s]));

/** The table's name for a shortcut — commands bound to it take it as their title. */
export function shortcutTitle(id: ShortcutId): MessageDescriptor {
  return SHORTCUT_BY_ID.get(id)!.title;
}

/** The chords of a shortcut on this platform; empty where it is unbound. */
export function shortcutChords(id: ShortcutId, env: ShortcutEnv): Chord[] {
  return SHORTCUT_BY_ID.get(id)?.chords(env) ?? [];
}

const MAC_KEYS: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: '↩',
  Escape: 'esc',
};

const keyName = (key: string) => (key.length === 1 ? key.toUpperCase() : key);

/** A chord as the platform writes it: `⇧⌘P`, `Ctrl+Shift+P`. */
export function chordLabel(chord: Chord, mac: boolean): string {
  if (mac) {
    // Apple's order: Control, Option, Shift, Command.
    const mods = `${chord.ctrl ? '⌃' : ''}${chord.alt ? '⌥' : ''}${chord.shift ? '⇧' : ''}${chord.meta ? '⌘' : ''}`;
    return `${mods}${MAC_KEYS[chord.key] ?? keyName(chord.key)}`;
  }
  const key = chord.key.startsWith('Arrow') ? MAC_KEYS[chord.key] : keyName(chord.key);
  return [chord.ctrl && 'Ctrl', chord.alt && 'Alt', chord.shift && 'Shift', chord.meta && 'Super', key]
    .filter(Boolean)
    .join('+');
}

/** A chord as an `aria-keyshortcuts` value: `Meta+Shift+P`. */
export function chordAria(chord: Chord): string {
  return [chord.ctrl && 'Control', chord.alt && 'Alt', chord.shift && 'Shift', chord.meta && 'Meta', keyName(chord.key)]
    .filter(Boolean)
    .join('+');
}

/** The labels of a shortcut on this platform, the first one its main chord. */
export function shortcutLabels(id: ShortcutId, env: ShortcutEnv): string[] {
  const shortcut = SHORTCUT_BY_ID.get(id);
  if (!shortcut) return [];
  const chords = shortcut.chords(env);
  if (chords.length === 0) return [];
  return shortcut.display?.(env) ?? chords.map((chord) => chordLabel(chord, env.mac));
}

/** The main chord's label, or `undefined` where the shortcut is unbound. */
export function shortcutLabel(id: ShortcutId, env: ShortcutEnv): string | undefined {
  return shortcutLabels(id, env)[0];
}

/** `aria-keyshortcuts` of a shortcut: every chord, space-separated. */
export function shortcutAria(id: ShortcutId, env: ShortcutEnv): string | undefined {
  const chords = shortcutChords(id, env);
  return chords.length > 0 ? chords.map(chordAria).join(' ') : undefined;
}

/**
 * Does the event press this chord's key? A printable ASCII `key` decides by
 * itself, so a letter means the key that types it on the user's layout. With
 * ⌥ on macOS (`∑` for W), a dead key or a non-Latin layout it is something
 * else, and the physical key (`event.code`) stands in.
 */
function chordKeyMatches(event: ShortcutKeyEvent, chord: Chord): boolean {
  const { key } = event;
  if (key.length === 1 && key >= '!' && key <= '~') return key.toLowerCase() === chord.key;
  if (key === chord.key) return true;
  if (chord.key.length !== 1 || !event.code) return false;
  return event.code === (/[0-9]/.test(chord.key) ? `Digit${chord.key}` : `Key${chord.key.toUpperCase()}`);
}

/** The code editor (Monaco): it has its own chords on ⌘K and ⇧⌘O. */
function isEditorTarget(target: EventTarget | null): boolean {
  return !!target && typeof (target as Element).closest === 'function' && (target as Element).closest('.monaco-editor') !== null;
}

function isTerminalTarget(target: EventTarget | null): boolean {
  return !!target && typeof (target as Element).closest === 'function' && (target as Element).closest('.xterm') !== null;
}

function scopeAllows(scope: ChordScope | undefined, target: EventTarget | null): boolean {
  if (scope === 'outsideText') return !isTextEntryTarget(target);
  if (scope === 'outsideTerminal') return !isTerminalTarget(target);
  if (scope === 'outsideEditor') return !isEditorTarget(target);
  return true;
}

/** The event is this chord — keys and modifiers; the scope is the caller's. */
export function chordMatches(event: ShortcutKeyEvent, chord: Chord): boolean {
  return (
    !!event.metaKey === !!chord.meta &&
    !!event.ctrlKey === !!chord.ctrl &&
    !!event.altKey === !!chord.alt &&
    !!event.shiftKey === !!chord.shift &&
    chordKeyMatches(event, chord)
  );
}

/**
 * The event is one of the shortcut's chords on this platform, pressed where
 * that chord applies (`target`: what has the focus).
 */
export function shortcutMatches(
  id: ShortcutId,
  event: ShortcutKeyEvent,
  env: ShortcutEnv,
  target: EventTarget | null = null,
): boolean {
  return shortcutChords(id, env).some((chord) => chordMatches(event, chord) && scopeAllows(chord.scope, target));
}

/**
 * The shortcuts the command registry handles on `window` (capture) through
 * `useAppCommands` — the ones a terminal has to let through. The rest of the
 * table have their own handlers above.
 */
export const COMMAND_SHORTCUTS: ShortcutId[] = [
  'palette.open',
  'sessions.search',
  'window.new',
  'session.new',
  'session.close',
  'tab.new',
  'tab.close',
];

let currentEnv: ShortcutEnv | null = null;

/** Called once by ShellApp: terminals read it through `isAppChromeShortcut`. */
export function registerShortcutEnv(env: ShortcutEnv | null): void {
  currentEnv = env;
}

/**
 * A registry shortcut a terminal must not send to the shell: any of
 * `COMMAND_SHORTCUTS` whose chord applies inside a terminal.
 */
export function isCommandShortcut(event: ShortcutKeyEvent, mac: boolean, windowKeys = currentEnv?.windowKeys ?? false): boolean {
  const env = { mac, windowKeys };
  return COMMAND_SHORTCUTS.some((id) =>
    shortcutChords(id, env).some(
      (chord) => chord.scope !== 'outsideText' && chord.scope !== 'outsideTerminal' && chordMatches(event, chord),
    ),
  );
}
