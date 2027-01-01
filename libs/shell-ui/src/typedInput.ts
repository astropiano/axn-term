import type { Terminal } from '@xterm/xterm';
import { isAndroid } from './platform';
import type { TerminalInput } from './terminalRegistry';

/** What Android keyboards send in place of a key's code. */
const NO_KEY_CODE = 229;
const DEL = '\x7f';

/** `before` turned into `after`, as typed at its end. */
function typedChange(before: string, after: string): string {
  const [from, to] = [[...before], [...after]];
  let same = 0;
  while (same < from.length && same < to.length && from[same] === to[same]) same++;
  return DEL.repeat(from.length - same) + to.slice(same).join('');
}

/**
 * Sends what an Android keyboard types outside of a composition. Such a key
 * only changes xterm's textarea. xterm compares the text before and after it
 * in a timeout, which loses and doubles letters when the next key comes first.
 * Here each change is sent as it happens; compositions stay with xterm.
 */
function attachAndroidKeys(term: Terminal): () => void {
  const { element, textarea } = term;
  if (!element || !textarea) return () => {};
  /** The text before the change that the last key makes, null if not ours. */
  let before: string | null = null;
  let composing = false;
  let ending: ReturnType<typeof setTimeout> | undefined;

  const onKeyDown = (e: KeyboardEvent) => {
    before = null;
    // xterm sends a finished composition in a timeout, with all that follows.
    if (e.target !== textarea || e.keyCode !== NO_KEY_CODE || composing || ending) return;
    before = textarea.value;
    e.stopPropagation();
  };
  const onInput = (e: Event) => {
    if (e.target !== textarea || before === null) return;
    e.stopPropagation();
    const change = typedChange(before, textarea.value);
    before = textarea.value;
    if (change) term.input(change, true);
  };
  const onStart = () => {
    composing = true;
    before = null;
  };
  const onEnd = () => {
    composing = false;
    clearTimeout(ending);
    ending = setTimeout(() => (ending = undefined), 0);
  };
  // Keys on the parent, to be ahead of xterm's listeners on the textarea. The
  // end of a composition after them, so that xterm's timeout runs first.
  element.addEventListener('keydown', onKeyDown, true);
  element.addEventListener('input', onInput, true);
  textarea.addEventListener('compositionstart', onStart);
  textarea.addEventListener('compositionend', onEnd);
  return () => {
    clearTimeout(ending);
    element.removeEventListener('keydown', onKeyDown, true);
    element.removeEventListener('input', onInput, true);
    textarea.removeEventListener('compositionstart', onStart);
    textarea.removeEventListener('compositionend', onEnd);
  };
}

/**
 * Connects what the user types in `term` to `send`, and returns the input
 * handle for the touch key bar.
 *
 * Android keyboards deliver a word as an IME composition, which xterm sends
 * only once the word is finished. The key bar can't wait for that: a key
 * pressed on it first sends the unfinished text, and a latched Ctrl or Alt
 * takes the first composed character instead of leaving it to the composition.
 */
export function attachTypedInput(
  term: Terminal,
  send: (data: string) => void,
  android = isAndroid,
): { input: TerminalInput; dispose: () => void } {
  let modify: ((char: string) => string) | null = null;
  let composing = '';
  let beforeComposition = '';
  const textarea = term.textarea;

  /** The unfinished text; the composition ends without xterm sending it. */
  const takeComposition = () => {
    const text = composing;
    composing = '';
    if (text && textarea) {
      // Back to the committed text, not empty: xterm reads a shorter value
      // as a Backspace.
      textarea.value = beforeComposition;
      textarea.dispatchEvent(new CompositionEvent('compositionend'));
    }
    return text;
  };
  const flush = () => {
    const text = takeComposition();
    if (text) send(text);
  };
  const isOneCharacter = (text: string) => [...text].length === 1;
  const sendModified = (char: string) => {
    const apply = modify;
    modify = null;
    send(apply ? apply(char) : char);
  };

  const onStart = () => {
    composing = '';
    beforeComposition = textarea?.value ?? '';
  };
  const onUpdate = (e: CompositionEvent) => {
    composing = e.data;
  };
  const onEnd = () => {
    composing = '';
  };
  // After compositionupdate, once the text is in the textarea.
  const onInput = () => {
    if (modify && isOneCharacter(composing)) sendModified(takeComposition());
  };
  textarea?.addEventListener('compositionstart', onStart);
  textarea?.addEventListener('compositionupdate', onUpdate);
  textarea?.addEventListener('compositionend', onEnd);
  textarea?.addEventListener('input', onInput);

  const detachAndroidKeys = android ? attachAndroidKeys(term) : () => {};

  // Longer data is no key press: a paste, a mouse or focus report, a reply
  // to a terminal query, an arrow key.
  const onData = term.onData((data) => (isOneCharacter(data) ? sendModified(data) : send(data)));

  return {
    input: {
      send: (data) => {
        flush();
        send(data);
      },
      paste: (text) => {
        flush();
        term.paste(text);
      },
      focus: () => term.focus(),
      applicationCursorKeys: () => term.modes.applicationCursorKeysMode,
      modifyNext: (next) => {
        flush();
        modify = next;
      },
    },
    dispose: () => {
      onData.dispose();
      detachAndroidKeys();
      textarea?.removeEventListener('compositionstart', onStart);
      textarea?.removeEventListener('compositionupdate', onUpdate);
      textarea?.removeEventListener('compositionend', onEnd);
      textarea?.removeEventListener('input', onInput);
    },
  };
}
