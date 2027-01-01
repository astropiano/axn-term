// @vitest-environment happy-dom
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachTypedInput } from './typedInput';

let term: Terminal;
let sent: string;
let typed: ReturnType<typeof attachTypedInput>;

const open = (android: boolean) => {
  document.body.innerHTML = '';
  term = new Terminal({ allowProposedApi: true });
  term.open(document.body.appendChild(document.createElement('div')));
  sent = '';
  typed = attachTypedInput(term, (d) => void (sent += d), android);
};
const event = (type: string, init: Record<string, unknown> = {}) => {
  const e = new Event(type, { bubbles: true, cancelable: true, composed: true });
  for (const [key, value] of Object.entries(init)) Object.defineProperty(e, key, { value });
  term.textarea!.dispatchEvent(e);
};
/** One key of an on-screen keyboard: the text field changes, no key code. */
const change = (to: (value: string) => string, init: Record<string, unknown>) => {
  event('keydown', { keyCode: 229 });
  term.textarea!.value = to(term.textarea!.value);
  event('input', init);
  event('keyup', { keyCode: 229 });
};
const key = (char: string) => change((v) => v + char, { inputType: 'insertText', data: char });
const compose = (word: string) => {
  event('keydown', { keyCode: 229 });
  event('compositionstart');
  event('compositionupdate', { data: word });
  term.textarea!.value += word;
  event('input', { inputType: 'insertCompositionText', data: word });
  event('compositionend', { data: word });
};
const settle = () => vi.advanceTimersByTime(50);

beforeEach(() => {
  vi.useFakeTimers();
  open(true);
});
afterEach(() => {
  typed.dispose();
  term.dispose();
  vi.useRealTimers();
});

it('sends keys once and in order although the app had no time in between', () => {
  for (const c of 'echo ..') key(c);
  settle();
  expect(sent).toBe('echo ..');
});

it('is needed: xterm alone doubles them', () => {
  typed.dispose();
  term.dispose();
  open(false);
  for (const c of 'echo') key(c);
  settle();
  expect(sent).not.toBe('echo');
});

it('sends one Backspace per deleted character, after the letters before it', () => {
  for (const c of 'ab😀') key(c);
  change((v) => v.slice(0, -2), { inputType: 'deleteContentBackward' });
  change(() => '', { inputType: 'deleteWordBackward' });
  event('keydown', { keyCode: 8, key: 'Backspace' }); // nothing left: a real key
  settle();
  expect(sent).toBe('ab😀' + '\x7f'.repeat(4));
});

it('sends a correction of the last word as the change it is', () => {
  for (const c of 'teh') key(c);
  change(() => 'the', { inputType: 'insertReplacementText', data: 'the' });
  settle();
  expect(sent).toBe('teh\x7f\x7fhe');
});

it('leaves compositions to xterm, also with keys right behind them', () => {
  key('$');
  compose('git');
  key(' ');
  key('.');
  settle();
  key('/');
  settle();
  expect(sent).toBe('$git ./');
});

it('gives a latched modifier the next key', () => {
  typed.input.modifyNext((c) => String.fromCharCode(c.charCodeAt(0) & 31));
  key('c');
  key('x');
  expect(sent).toBe('\x03x');
});

it('stops with the terminal view', () => {
  typed.dispose();
  key('a');
  settle();
  expect(sent).toBe('');
});
