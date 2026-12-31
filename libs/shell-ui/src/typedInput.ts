import type { Terminal } from '@xterm/xterm';
import type { TerminalInput } from './terminalRegistry';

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
      textarea?.removeEventListener('compositionstart', onStart);
      textarea?.removeEventListener('compositionupdate', onUpdate);
      textarea?.removeEventListener('compositionend', onEnd);
      textarea?.removeEventListener('input', onInput);
    },
  };
}
