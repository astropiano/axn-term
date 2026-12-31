/** @vitest-environment happy-dom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AcpPipe } from './acpClient';

vi.mock('../../SettingsProvider', () => ({ useSettings: () => ({ settings: {} }) }));
import { AcpChatView } from './AcpChatView';

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollIntoView = vi.fn();
  document.body.replaceChildren();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
function agent() {
  const written: Msg[] = [];
  let onLine: (l: string) => void = () => {};
  let onExit: (c: number | null) => void = () => {};
  const emit = (m: object) => onLine(JSON.stringify({ jsonrpc: '2.0', ...m }));
  const pipe: AcpPipe = {
    write: (line: string) => {
      const m = JSON.parse(line) as Msg;
      written.push(m);
      if (m.method === 'initialize') queueMicrotask(() => emit({ id: m.id, result: { protocolVersion: 1 } }));
      if (m.method === 'session/new') queueMicrotask(() => emit({ id: m.id, result: { sessionId: 's1' } }));
      if (m.method === 'session/load') {
        queueMicrotask(() => {
          // the agent replays the conversation before it answers
          const up = (sessionUpdate: string, text: string) =>
            emit({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate, content: { type: 'text', text } } } });
          up('user_message_chunk', 'my question');
          up('agent_message_chunk', 'the answer');
          emit({ id: m.id, result: {} });
        });
      }
    },
    onLine: (cb: (l: string) => void) => { onLine = cb; },
    onExit: (cb: (c: number | null) => void) => { onExit = cb; },
    close: vi.fn(),
  } as unknown as AcpPipe;
  return { pipe, written, emit, exit: (c: number | null) => onExit(c) };
}

const button = (title: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === title || b.getAttribute('aria-label') === title || b.dataset.tip === title)!;

it('answers the permission request whose button was clicked', async () => {
  const a = agent();
  const onTurn = vi.fn();
  const onAttention = vi.fn();
  await act(async () => root.render(<AcpChatView pipe={a.pipe} onTurn={onTurn} onAttention={onAttention} />));
  const ask = (id: number, title: string) =>
    a.emit({
      id,
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: `t${id}`, title },
        options: [{ optionId: 'allow', name: `Allow ${title}` }, { optionId: 'reject', name: `Reject ${title}` }],
      },
    });
  await act(async () => { ask(101, 'ls'); ask(102, 'rm -rf ~/work'); });
  await act(async () => button('Allow ls').click());
  expect(a.written.filter((m) => m.result).map((m) => m.id)).toEqual([101]);
  // The other request still waits for the user.
  expect(onTurn).toHaveBeenLastCalledWith('blocked');
  expect(onAttention).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'permission requested: rm -rf ~/work' }));

  await act(async () => button('Reject rm -rf ~/work').click());
  expect(a.written.filter((m) => m.result).map((m) => [m.id, m.result])).toEqual([
    [101, { outcome: { outcome: 'selected', optionId: 'allow' } }],
    [102, { outcome: { outcome: 'selected', optionId: 'reject' } }],
  ]);
  expect(onTurn).toHaveBeenLastCalledWith('running');
  expect(onAttention).toHaveBeenLastCalledWith(null);
});
