// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import type { SessionBackend } from '@axn-term/session-backend';
import { ShellTerminal } from './ShellTerminal';
import { SettingsProvider } from './SettingsProvider';
import { ShellServicesProvider } from './services';
import { storyBackend, storySessions } from './app/storyMocks';
import { terminalInput } from './terminalRegistry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let onKey: (event: KeyboardEvent) => boolean;
const pasted: string[] = [];
const written: string[] = [];
const onSessionCommand = vi.fn((_id: string, _line: string) => undefined);
const backend = {
  ...storyBackend,
  saveDroppedFile: async () => '/tmp/image.png',
  write: async (_id: string, data: string) => void written.push(data),
} as unknown as SessionBackend;
const services = { copyText: () => Promise.resolve(), openExternal: () => {} };
const session = storySessions[0];

beforeEach(async () => {
  pasted.length = 0;
  written.length = 0;
  onSessionCommand.mockClear();
  vi.spyOn(Terminal.prototype, 'paste').mockImplementation((text) => void pasted.push(text));
  vi.spyOn(Terminal.prototype, 'attachCustomKeyEventHandler').mockImplementation((handler) => {
    onKey = handler;
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellServicesProvider services={services} fileReader={() => undefined}>
          <ShellTerminal
            session={session}
            backend={backend}
            spawnSession={async () => false}
            isVisible
            onSessionCommand={onSessionCommand}
          />
        </ShellServicesProvider>
      </SettingsProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function paste(data: Record<string, string>) {
  const file = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
      getData: (type: string) => data[type] ?? '',
    },
  });
  container.querySelector('.xterm')!.dispatchEvent(event);
  await new Promise((r) => setTimeout(r, 20));
}

// Copying cells in a spreadsheet offers text and a picture of the cells.
it('pastes the text when the clipboard holds text and an image', async () => {
  await paste({ 'text/plain': 'a\tb' });
  expect(pasted).toEqual(['a\tb']);
});

it('pastes the path of an image without text', async () => {
  await paste({ 'text/html': '<img src="x">' });
  expect(pasted).toEqual(["'/tmp/image.png' "]);
});

it('does not run a line of a text with Shift+Enter in it as an axn command', async () => {
  const input = terminalInput(session.id)!;
  const shiftEnter = () => onKey(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
  input.send('echo ');
  expect(shiftEnter()).toBe(false);
  input.send('axn-tell all hi');
  input.send('\r');
  shiftEnter();
  input.send('axn-tell all hi\r');
  expect(onSessionCommand).not.toHaveBeenCalled();
  expect(written.join('')).toBe(
    'echo \x1b[200~\n\x1b[201~axn-tell all hi\r\x1b[200~\n\x1b[201~axn-tell all hi\r',
  );

  input.send('axn-tell all hi\r');
  expect(onSessionCommand).toHaveBeenCalledWith(session.id, 'axn-tell all hi');
});
