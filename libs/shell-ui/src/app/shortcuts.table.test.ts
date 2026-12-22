// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  APP_SHORTCUTS,
  COMMAND_SHORTCUTS,
  SHORTCUT_GROUPS,
  chordAria,
  chordLabel,
  isAppChromeShortcut,
  isAppNavigationShortcut,
  isCommandShortcut,
  isFindShortcut,
  isPanelToggleShortcut,
  isReloadShortcut,
  isRenameShortcut,
  isTreeSearchShortcut,
  railViewShortcutIndex,
  registerShortcutEnv,
  shortcutAria,
  shortcutChords,
  shortcutLabel,
  shortcutLabels,
  shortcutMatches,
  type Chord,
  type ShortcutEnv,
  type ShortcutId,
} from './shortcuts';

const ENVS: Record<string, ShortcutEnv> = {
  'macOS desktop': { mac: true, windowKeys: true },
  'macOS browser': { mac: true, windowKeys: false },
  'Linux/Windows desktop': { mac: false, windowKeys: true },
  'Linux/Windows browser': { mac: false, windowKeys: false },
};

const MAC = ENVS['macOS desktop'];
const PC = ENVS['Linux/Windows desktop'];
const WEB_MAC = ENVS['macOS browser'];
const WEB_PC = ENVS['Linux/Windows browser'];

/** The event a chord is, as the browser sends it (Shift makes a letter upper case). */
const press = (chord: Chord) => ({
  key: chord.shift && chord.key.length === 1 ? chord.key.toUpperCase() : chord.key,
  metaKey: !!chord.meta,
  ctrlKey: !!chord.ctrl,
  altKey: !!chord.alt,
  shiftKey: !!chord.shift,
});

const key = (k: string, mods: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>> = {}, code?: string) => ({
  key: k,
  code,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...mods,
});

const signature = (chord: Chord) =>
  `${chord.ctrl ? 'C' : ''}${chord.alt ? 'A' : ''}${chord.shift ? 'S' : ''}${chord.meta ? 'M' : ''}+${chord.key}`;

function inside(selector: string): HTMLElement {
  const [tag, className] = selector.split('.');
  const host = document.createElement('div');
  if (className) host.className = className;
  const el = document.createElement(tag || 'div');
  (className ? host : document.body).appendChild(el);
  document.body.appendChild(className ? host : el);
  return el;
}

describe('the shortcut table', () => {
  it('has unique ids, a title and a known group for every entry', () => {
    const ids = APP_SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groups = new Set(SHORTCUT_GROUPS.map((g) => g.id));
    for (const shortcut of APP_SHORTCUTS) {
      expect(shortcut.title.message ?? shortcut.title.id, shortcut.id).toBeTruthy();
      expect(groups.has(shortcut.group), shortcut.id).toBe(true);
    }
  });

  it.each(Object.entries(ENVS))('binds no chord twice on %s', (_name, env) => {
    const seen = new Map<string, ShortcutId>();
    for (const shortcut of APP_SHORTCUTS) {
      for (const chord of shortcut.chords(env)) {
        const taken = seen.get(signature(chord));
        expect(taken, `${signature(chord)}: ${taken} and ${shortcut.id}`).toBeUndefined();
        seen.set(signature(chord), shortcut.id);
      }
    }
  });

  it.each(Object.entries(ENVS))('binds every shortcut the app cannot do without on %s', (_name, env) => {
    for (const id of ['palette.open', 'sessions.search', 'window.reload', 'panel.toggle', 'session.next', 'tab.next'] as const) {
      expect(shortcutChords(id, env).length, id).toBeGreaterThan(0);
    }
  });

  it('never takes a plain Ctrl+letter from the shell on Linux and Windows', () => {
    for (const env of [PC, WEB_PC]) {
      for (const shortcut of APP_SHORTCUTS) {
        for (const chord of shortcut.chords(env)) {
          const shellKey = chord.ctrl && !chord.shift && !chord.alt && !chord.meta && /^[a-z]$/.test(chord.key);
          // Find is handled inside editor views only; the others say so in their scope.
          if (shellKey && shortcut.id !== 'file.find') {
            expect(['outsideText', 'outsideTerminal'], `${shortcut.id} ${signature(chord)}`).toContain(chord.scope);
          }
        }
      }
    }
  });

  it('keeps clear of copy, paste and the dev tools on Linux and Windows', () => {
    // Ctrl+Shift+C / V are the terminal's copy and paste, Ctrl+Shift+I the webview's inspector.
    for (const env of [PC, WEB_PC]) {
      const taken = APP_SHORTCUTS.flatMap((s) => s.chords(env)).map(signature);
      for (const reserved of ['CS+c', 'CS+v', 'CS+i']) expect(taken, reserved).not.toContain(reserved);
    }
  });

  it('leaves the tab and window chords to the browser', () => {
    for (const env of [WEB_MAC, WEB_PC]) {
      for (const id of ['session.new', 'session.close', 'tab.new', 'tab.close', 'window.new', 'settings.open'] as const) {
        expect(shortcutChords(id, env), id).toEqual([]);
        expect(shortcutLabel(id, env), id).toBeUndefined();
        expect(shortcutAria(id, env), id).toBeUndefined();
      }
    }
  });

  it('keeps clear of the macOS menu: ⌘W, ⌘Q, ⌘H and ⌘M are never bound', () => {
    const reserved = new Set(['M+w', 'M+q', 'M+h', 'M+m']);
    for (const shortcut of APP_SHORTCUTS) {
      for (const chord of shortcut.chords(MAC)) expect(reserved.has(signature(chord)), shortcut.id).toBe(false);
    }
  });
});

describe('the older predicates say what the table says', () => {
  const each = (id: ShortcutId, check: (event: ReturnType<typeof press>, mac: boolean) => boolean) => {
    for (const env of Object.values(ENVS)) {
      for (const chord of shortcutChords(id, env)) {
        expect(check(press(chord), env.mac), `${id} ${signature(chord)} mac=${env.mac}`).toBe(true);
      }
    }
  };

  it('reload, panel toggle, rename, find and tree search', () => {
    each('window.reload', (e) => isReloadShortcut(e));
    each('panel.toggle', (e, mac) => isPanelToggleShortcut(e, mac));
    each('session.rename', (e) => isRenameShortcut(e));
    each('file.find', (e, mac) => isFindShortcut(e, mac));
    each('file.searchTree', (e, mac) => isTreeSearchShortcut(e, mac));
  });

  it('sessions, workspaces and tabs by arrow', () => {
    for (const id of ['session.next', 'session.previous', 'workspace.next', 'workspace.previous', 'tab.next', 'tab.previous'] as const) {
      each(id, (e) => isAppNavigationShortcut(e));
    }
  });

  it('rail views one to nine', () => {
    for (const env of [MAC, PC]) {
      const indexes = shortcutChords('view.rail', env).map((chord) => railViewShortcutIndex(press(chord), env.mac));
      expect(indexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    }
  });
});

describe('labels', () => {
  it('writes chords the platform’s way', () => {
    expect(chordLabel({ key: 'p', meta: true, shift: true }, true)).toBe('⇧⌘P');
    expect(chordLabel({ key: 'w', meta: true, alt: true }, true)).toBe('⌥⌘W');
    expect(chordLabel({ key: 's', meta: true, ctrl: true }, true)).toBe('⌃⌘S');
    expect(chordLabel({ key: 'ArrowDown', meta: true, alt: true }, true)).toBe('⌥⌘↓');
    expect(chordLabel({ key: 'p', ctrl: true, shift: true }, false)).toBe('Ctrl+Shift+P');
    expect(chordLabel({ key: 'ArrowUp', ctrl: true, alt: true, shift: true }, false)).toBe('Ctrl+Alt+Shift+↑');
    expect(chordLabel({ key: 'F2' }, false)).toBe('F2');
    expect(chordLabel({ key: ',', ctrl: true }, false)).toBe('Ctrl+,');
  });

  it('gives the palette its two chords, the main one first', () => {
    expect(shortcutLabels('palette.open', MAC)).toEqual(['⌘K', '⇧⌘P']);
    expect(shortcutLabels('palette.open', PC)).toEqual(['Ctrl+Shift+P', 'Ctrl+K']);
    expect(shortcutLabel('palette.open', PC)).toBe('Ctrl+Shift+P');
  });

  it('writes the nine rail views as one range', () => {
    expect(shortcutLabels('view.rail', MAC)).toEqual(['⌘1 … ⌘9']);
    expect(shortcutLabels('view.rail', PC)).toEqual(['Ctrl+1 … Ctrl+9']);
  });

  it('names chords for aria-keyshortcuts', () => {
    expect(chordAria({ key: 'p', meta: true, shift: true })).toBe('Shift+Meta+P');
    expect(shortcutAria('palette.open', PC)).toBe('Control+Shift+P Control+K');
  });

  it('labels the new bindings per platform', () => {
    const labels = (env: ShortcutEnv) =>
      Object.fromEntries(
        (['session.new', 'session.close', 'tab.new', 'tab.close', 'sessions.search', 'window.new'] as const).map((id) => [
          id,
          shortcutLabel(id, env),
        ]),
      );
    expect(labels(MAC)).toEqual({
      'session.new': '⇧⌘N',
      'session.close': '⇧⌘W',
      'tab.new': '⌘T',
      'tab.close': '⌥⌘W',
      'sessions.search': '⇧⌘O',
      'window.new': '⌘N',
    });
    expect(labels(PC)).toEqual({
      'session.new': 'Ctrl+Shift+N',
      'session.close': 'Ctrl+Shift+Q',
      'tab.new': 'Ctrl+Shift+T',
      'tab.close': 'Ctrl+Shift+W',
      'sessions.search': 'Ctrl+Shift+O',
      'window.new': 'Ctrl+N',
    });
  });
});

describe('shortcutMatches', () => {
  it('needs the modifiers exactly', () => {
    expect(shortcutMatches('tab.new', key('t', { metaKey: true }), MAC)).toBe(true);
    expect(shortcutMatches('tab.new', key('T', { metaKey: true, shiftKey: true }), MAC)).toBe(false);
    expect(shortcutMatches('tab.new', key('t', { metaKey: true, ctrlKey: true }), MAC)).toBe(false);
    expect(shortcutMatches('tab.new', key('T', { ctrlKey: true, shiftKey: true }), PC)).toBe(true);
    // Ctrl+T alone is the shell's (transpose characters).
    expect(shortcutMatches('tab.new', key('t', { ctrlKey: true }), PC)).toBe(false);
    // ⌘ is not the modifier on Linux, Ctrl+Shift not on macOS.
    expect(shortcutMatches('tab.new', key('t', { metaKey: true }), PC)).toBe(false);
    expect(shortcutMatches('tab.new', key('T', { ctrlKey: true, shiftKey: true }), MAC)).toBe(false);
  });

  it('reads the physical key where the letter is something else (⌥ on macOS, another script)', () => {
    expect(shortcutMatches('tab.close', key('∑', { metaKey: true, altKey: true }, 'KeyW'), MAC)).toBe(true);
    expect(shortcutMatches('palette.open', key('ㅏ', { metaKey: true }, 'KeyK'), MAC)).toBe(true);
    expect(shortcutMatches('palette.open', key('Dead', { metaKey: true }, 'KeyK'), MAC)).toBe(true);
  });

  it('goes by the letter typed where the layout moves it (Dvorak: T sits on the K key)', () => {
    const dvorakT = key('t', { metaKey: true }, 'KeyK');
    expect(shortcutMatches('tab.new', dvorakT, MAC)).toBe(true);
    expect(shortcutMatches('palette.open', dvorakT, MAC)).toBe(false);
  });

  it('opens the palette with Ctrl+K only outside terminals and text fields', () => {
    const ctrlK = key('k', { ctrlKey: true });
    expect(shortcutMatches('palette.open', ctrlK, PC, document.body)).toBe(true);
    expect(shortcutMatches('palette.open', ctrlK, PC, inside('button'))).toBe(true);
    expect(shortcutMatches('palette.open', ctrlK, PC, inside('textarea.xterm'))).toBe(false);
    expect(shortcutMatches('palette.open', ctrlK, PC, inside('input'))).toBe(false);
    expect(shortcutMatches('palette.open', ctrlK, PC, inside('textarea.monaco-editor'))).toBe(false);
    // Ctrl+Shift+P works wherever the focus is.
    const ctrlShiftP = key('P', { ctrlKey: true, shiftKey: true });
    for (const where of ['textarea.xterm', 'input', 'textarea.monaco-editor']) {
      expect(shortcutMatches('palette.open', ctrlShiftP, PC, inside(where)), where).toBe(true);
    }
  });

  it('gives ⌘K and ⇧⌘O to the code editor, which has its own use for them', () => {
    const editor = inside('textarea.monaco-editor');
    const terminal = inside('textarea.xterm');
    expect(shortcutMatches('palette.open', key('k', { metaKey: true }), MAC, terminal)).toBe(true);
    expect(shortcutMatches('palette.open', key('k', { metaKey: true }), MAC, inside('input'))).toBe(true);
    expect(shortcutMatches('palette.open', key('k', { metaKey: true }), MAC, editor)).toBe(false);
    expect(shortcutMatches('palette.open', key('P', { metaKey: true, shiftKey: true }), MAC, editor)).toBe(true);
    expect(shortcutMatches('sessions.search', key('O', { metaKey: true, shiftKey: true }), MAC, editor)).toBe(false);
    expect(shortcutMatches('sessions.search', key('O', { metaKey: true, shiftKey: true }), MAC, terminal)).toBe(true);
  });

  it('keeps Ctrl+N for the shell: a new window only outside a terminal', () => {
    const ctrlN = key('n', { ctrlKey: true });
    expect(shortcutMatches('window.new', ctrlN, PC, inside('textarea.xterm'))).toBe(false);
    expect(shortcutMatches('window.new', ctrlN, PC, document.body)).toBe(true);
    // Ctrl+Shift+N is "New session", not a second "New window".
    expect(shortcutMatches('window.new', key('N', { ctrlKey: true, shiftKey: true }), PC, document.body)).toBe(false);
    expect(shortcutMatches('session.new', key('N', { ctrlKey: true, shiftKey: true }), PC, document.body)).toBe(true);
  });
});

describe('what a terminal lets through', () => {
  it('lets the registry’s chords through and keeps the shell’s own', () => {
    expect(isCommandShortcut(key('P', { ctrlKey: true, shiftKey: true }), false, true)).toBe(true);
    expect(isCommandShortcut(key('T', { ctrlKey: true, shiftKey: true }), false, true)).toBe(true);
    expect(isCommandShortcut(key('W', { ctrlKey: true, shiftKey: true }), false, true)).toBe(true);
    expect(isCommandShortcut(key('Q', { ctrlKey: true, shiftKey: true }), false, true)).toBe(true);
    expect(isCommandShortcut(key('k', { metaKey: true }), true, true)).toBe(true);
    // The shell's line editing: kill line, kill word, transpose, next/previous
    // history, operate-and-get-next, XON.
    for (const letter of ['k', 'w', 't', 'n', 'p', 'o', 'q']) {
      expect(isCommandShortcut(key(letter, { ctrlKey: true }), false, true), `Ctrl+${letter}`).toBe(false);
    }
    // Alt+letter is the shell's Meta.
    expect(isCommandShortcut(key('p', { altKey: true }), false, true)).toBe(false);
  });

  it('keeps the tab and window chords for the terminal where the app does not own them', () => {
    expect(isCommandShortcut(key('T', { ctrlKey: true, shiftKey: true }), false, false)).toBe(false);
    expect(isCommandShortcut(key('P', { ctrlKey: true, shiftKey: true }), false, false)).toBe(true);
  });

  it('reads the registered environment through isAppChromeShortcut', () => {
    const newTab = key('T', { ctrlKey: true, shiftKey: true });
    registerShortcutEnv({ mac: false, windowKeys: true });
    expect(isAppChromeShortcut(newTab, false)).toBe(true);
    registerShortcutEnv(null);
    expect(isAppChromeShortcut(newTab, false)).toBe(false);
    expect(isAppChromeShortcut(key('P', { ctrlKey: true, shiftKey: true }), false)).toBe(true);
  });

  it('handles through the registry only shortcuts of the table', () => {
    const ids = new Set(APP_SHORTCUTS.map((s) => s.id));
    for (const id of COMMAND_SHORTCUTS) expect(ids.has(id), id).toBe(true);
  });
});
