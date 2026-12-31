// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { handleClipboardWrites, handleCopyShortcut, OSC52_MAX_PAYLOAD, parseOsc52, registerTerminalElement, terminalHasFocus, terminalSelection } from './terminalRegistry';

/** Just enough xterm: a selection the test sets and a change listener. */
function fakeTerm() {
  let selection = '';
  let listener = () => {};
  const term = {
    getSelection: () => selection,
    onSelectionChange: (cb: () => void) => {
      listener = cb;
      return { dispose: () => {} };
    },
  } as unknown as Terminal;
  const select = (text: string) => {
    selection = text;
    listener();
  };
  return { term, select };
}

describe('terminalSelection', () => {
  it('keeps the user\'s selection when something else clears it', () => {
    const el = document.createElement('div');
    const { term, select } = fakeTerm();
    registerTerminalElement(el, term);
    select('a whole sentence');
    // e.g. the foreground program's input handling dropping the selection
    select('');
    el.dispatchEvent(new MouseEvent('mousedown', { button: 2 }));
    expect(terminalSelection(term)).toBe('a whole sentence');
    // ⌘C is not a deselect
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true }));
    expect(terminalSelection(term)).toBe('a whole sentence');
  });

  it('forgets it when the user deselects: left click or typing', () => {
    const el = document.createElement('div');
    const { term, select } = fakeTerm();
    registerTerminalElement(el, term);
    select('first');
    select('');
    el.dispatchEvent(new MouseEvent('mousedown', { button: 0 }));
    expect(terminalSelection(term)).toBe('');
    select('second');
    select('');
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
    expect(terminalSelection(term)).toBe('');
  });

  it('prefers the live selection', () => {
    const el = document.createElement('div');
    const { term, select } = fakeTerm();
    registerTerminalElement(el, term);
    select('old');
    select('new');
    expect(terminalSelection(term)).toBe('new');
  });
});

describe('OSC 52 clipboard writes', () => {
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

  it('decodes a set-clipboard payload, UTF-8 included', () => {
    expect(parseOsc52(`c;${b64('Opus 5.5 · Claude Team')}`)).toBe('Opus 5.5 · Claude Team');
    expect(parseOsc52(`;${b64('no target')}`)).toBe('no target');
  });

  it('refuses reads, clears and garbage', () => {
    expect(parseOsc52('c;?')).toBeUndefined();
    expect(parseOsc52('c;')).toBeUndefined();
    expect(parseOsc52('c;***')).toBeUndefined();
    expect(parseOsc52('nosep')).toBeUndefined();
  });

  it('copies through the app clipboard and offers the text to Copy', () => {
    let handler: (data: string) => boolean = () => false;
    const { term } = fakeTerm();
    (term as unknown as { parser: unknown }).parser = {
      registerOscHandler: (ident: number, cb: (data: string) => boolean) => {
        expect(ident).toBe(52);
        handler = cb;
        return { dispose: () => {} };
      },
    };
    const copied: string[] = [];
    registerTerminalElement(document.createElement('div'), term);
    handleClipboardWrites(term, (text) => copied.push(text));
    expect(handler(`c;${b64('selected in the TUI')}`)).toBe(true);
    expect(copied).toEqual(['selected in the TUI']);
    expect(terminalSelection(term)).toBe('selected in the TUI');
  });

  it('refuses payloads over the cap', () => {
    expect(parseOsc52(`c;${'A'.repeat(OSC52_MAX_PAYLOAD + 4)}`)).toBeUndefined();
    expect(parseOsc52(`c;${b64('x'.repeat(1024))}`)).toBe('x'.repeat(1024));
  });

  it('swallows writes the gate refuses, without copying', () => {
    let handler: (data: string) => boolean = () => false;
    const { term } = fakeTerm();
    (term as unknown as { parser: unknown }).parser = {
      registerOscHandler: (_ident: number, cb: (data: string) => boolean) => {
        handler = cb;
        return { dispose: () => {} };
      },
    };
    const copied: string[] = [];
    let allowed = false;
    handleClipboardWrites(term, (text) => copied.push(text), () => allowed);
    expect(handler(`c;${b64('from a background cat')}`)).toBe(true);
    expect(copied).toEqual([]);
    expect(terminalSelection(term)).toBe('');
    allowed = true;
    handler(`c;${b64('user copy')}`);
    expect(copied).toEqual(['user copy']);
  });

  it('treats a terminal as focused only while its element holds focus', () => {
    const el = document.createElement('div');
    const input = document.createElement('textarea');
    el.appendChild(input);
    document.body.appendChild(el);
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    const term = { element: el } as unknown as Terminal;
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      input.focus();
      expect(terminalHasFocus(term)).toBe(true);
      outside.focus();
      expect(terminalHasFocus(term)).toBe(false);
      input.focus();
      hasFocus.mockReturnValue(false);
      expect(terminalHasFocus(term)).toBe(false);
      expect(terminalHasFocus({ element: undefined } as unknown as Terminal)).toBe(false);
    } finally {
      hasFocus.mockRestore();
      el.remove();
      outside.remove();
    }
  });
});

describe('handleCopyShortcut', () => {
  const press = (init: KeyboardEventInit, type = 'keydown') =>
    new KeyboardEvent(type, { ctrlKey: true, shiftKey: true, key: 'C', code: 'KeyC', cancelable: true, ...init });
  const setup = (text: string) => {
    const { term, select } = fakeTerm();
    const clearSelection = vi.fn();
    Object.assign(term, { clearSelection });
    select(text);
    return { term, clearSelection, copy: vi.fn() };
  };

  it('copies the selection once and removes it', () => {
    const { term, clearSelection, copy } = setup('some text');
    const down = press({});
    expect(handleCopyShortcut(down, term, copy)).toBe(true);
    expect(handleCopyShortcut(press({}, 'keyup'), term, copy)).toBe(true);
    expect(copy.mock.calls).toEqual([['some text']]);
    expect(clearSelection).toHaveBeenCalledOnce();
    expect(down.defaultPrevented).toBe(true);
  });

  it('keeps the clipboard when nothing is selected', () => {
    const { term, copy } = setup('');
    expect(handleCopyShortcut(press({}), term, copy)).toBe(true);
    expect(copy).not.toHaveBeenCalled();
  });

  it('works on a Cyrillic layout and leaves other keys to the terminal', () => {
    const { term, copy } = setup('x');
    expect(handleCopyShortcut(press({ key: 'С' }), term, copy)).toBe(true);
    // Dvorak: the key at KeyC types j.
    for (const other of [{ shiftKey: false, key: 'c' }, { key: 'J' }, { altKey: true }, { key: 'V', code: 'KeyV' }]) {
      expect(handleCopyShortcut(press(other), term, copy)).toBe(false);
    }
    expect(copy).toHaveBeenCalledOnce();
  });
});
