// @vitest-environment happy-dom
import { Terminal } from '@xterm/xterm';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ShellServicesProvider } from '../services';
import { attachTypedInput } from '../typedInput';
import { MobileKeyBar } from './MobileKeyBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let term: Terminal;
let pty: string[];
let clipboard = '';
beforeEach(async () => {
  pty = [];
  const host = document.body.appendChild(document.createElement('div'));
  const termHost = document.body.appendChild(document.createElement('div'));
  term = new Terminal({ allowProposedApi: true });
  term.open(termHost);
  const { input } = attachTypedInput(term, (d) => void pty.push(d));
  root = createRoot(host);
  await act(async () =>
    root.render(
      <ShellServicesProvider fileReader={() => undefined} services={{ copyText: () => {}, openExternal: () => {}, pasteText: async () => clipboard } as never}>
        <MobileKeyBar target={() => input} />
      </ShellServicesProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  term.dispose();
  document.body.innerHTML = '';
});
const tap = (label: string) =>
  act(async () => (document.querySelector(`button[aria-label^="${label}"]`) as HTMLButtonElement).click());
const feed = (s: string) => new Promise<void>((r) => term.write(s, r));

it('pastes like a paste: bracketed when the program asked for it', async () => {
  await feed('\x1b[?2004h'); // bash, zsh, vim, Claude Code
  clipboard = 'rm -rf build\nmake';
  await tap('Paste');
  expect(pty.join('')).toBe('\x1b[200~rm -rf build\rmake\x1b[201~');
});

it('sends application cursor keys when the program switched to them', async () => {
  await feed('\x1b[?1h'); // less, dialog, htop, every keypad(TRUE) ncurses app
  await tap('Up');
  expect(pty.join('')).toBe('\x1bOA');
});

it('keeps the plain cursor keys with a modifier or without that mode', async () => {
  await tap('Up');
  await feed('\x1b[?1h');
  await tap('Alt — applies');
  await tap('Up');
  expect(pty).toEqual(['\x1b[A', '\x1b[1;3A']);
});

const latched = () => document.querySelectorAll('button[aria-pressed="true"]').length;

it('applies a latched Ctrl to the next key typed on the on-screen keyboard', async () => {
  await tap('Ctrl — applies');
  await act(async () => term.input('r'));
  term.input('r');
  expect(pty).toEqual(['\x12', 'r']);
  expect(latched()).toBe(0);
});

it('keeps the latch for a key: terminal reports and pastes pass unchanged', async () => {
  await tap('Ctrl — applies');
  term.input('\x1b[<0;5;5M'); // tap in a program with mouse support
  term.input('cat');
  await act(async () => term.input('c'));
  expect(pty).toEqual(['\x1b[<0;5;5M', 'cat', '\x03']);
});

it('withdraws the latch on a second tap and when the bar goes away', async () => {
  await tap('Ctrl — applies');
  await tap('Ctrl — applies');
  term.input('a');
  await tap('Alt — applies');
  await act(async () => root.render(null));
  term.input('b');
  expect(pty).toEqual(['a', 'b']);
});

// Android keyboards: every key is keydown 229, and a word is one composition
// that grows with each letter.
const composition = (type: string, data: string) =>
  term.textarea!.dispatchEvent(Object.assign(new Event(type), { data })); // happy-dom's CompositionEvent has no data
const ime = {
  key: () =>
    term.textarea!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 229, bubbles: true } as KeyboardEventInit),
    ),
  input: (inputType: string, data: string) =>
    term.textarea!.dispatchEvent(new InputEvent('input', { inputType, data, composed: true, bubbles: true })),
  committed: '',
  start() {
    this.committed = term.textarea!.value;
    composition('compositionstart', '');
  },
  compose(text: string) {
    this.key();
    composition('compositionupdate', text);
    term.textarea!.value = this.committed + text;
    this.input('insertCompositionText', text);
  },
  end: () => composition('compositionend', ''),
};
const timers = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

it('applies a latched Ctrl to a composed letter at once, and only to that one', async () => {
  // a committed word is still in xterm's textarea
  ime.key();
  ime.start();
  ime.compose('ls');
  ime.end();
  await timers();
  await tap('Ctrl — applies');
  ime.key();
  ime.start();
  await act(async () => ime.compose('c'));
  expect(pty).toEqual(['ls', '\x03']);
  expect(latched()).toBe(0);
  await timers();
  ime.start();
  ime.compose('p');
  ime.compose('ps');
  ime.end();
  await timers();
  expect(pty).toEqual(['ls', '\x03', 'ps']);
});

it('sends an unfinished word before a key of the bar', async () => {
  ime.start();
  ime.compose('l');
  ime.compose('ls');
  await tap('Tab');
  await timers();
  expect(pty).toEqual(['ls', '\t']);
});

it('applies a latched Ctrl to a letter typed without a composition', async () => {
  await tap('Ctrl — applies');
  ime.key();
  term.textarea!.value = 'w';
  ime.input('insertText', 'w');
  await timers();
  expect(pty).toEqual(['\x17']);
});
