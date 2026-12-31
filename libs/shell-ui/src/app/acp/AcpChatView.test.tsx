/** @vitest-environment happy-dom */
import { act } from 'react';
import { I18nProvider } from '@lingui/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import { AcpChat, type AcpChatHost, type AcpChatOptions } from './acpChat';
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

let chat: AcpChat;
async function show(a: ReturnType<typeof agent>, host: AcpChatHost = {}, options?: AcpChatOptions) {
  chat = new AcpChat(async () => a.pipe, options);
  chat.host = host;
  await act(async () => root.render(<I18nProvider i18n={i18n}><AcpChatView chat={chat} /></I18nProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
}
const permission = (id: number, title: string) => ({
  id,
  method: 'session/request_permission',
  params: {
    sessionId: 's1',
    toolCall: { toolCallId: `t${id}`, title },
    options: [{ optionId: 'allow', name: `Allow ${title}` }, { optionId: 'reject', name: `Reject ${title}` }],
  },
});
const update = (update: object) => ({ method: 'session/update', params: { sessionId: 's1', update } });
async function type(text: string, init: KeyboardEventInit = {}) {
  const area = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
  });
}

const button = (title: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === title || b.getAttribute('aria-label') === title || b.dataset.tip === title)!;

it('answers the permission request whose button was clicked', async () => {
  const a = agent();
  const onTurn = vi.fn();
  const onAttention = vi.fn();
  await show(a, { onTurn, onAttention });
  await type('clean up');
  await act(async () => { a.emit(permission(101, 'ls')); a.emit(permission(102, 'rm -rf ~/work')); });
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

it('takes back a permission request when the turn ends without an answer', async () => {
  const a = agent();
  const onTurn = vi.fn();
  const onAttention = vi.fn();
  await show(a, { onTurn, onAttention });
  await type('clean up');
  await act(async () => a.emit(permission(101, 'ls')));
  expect(button('Stop')).toBeDefined();
  const prompt = a.written.find((m) => m.method === 'session/prompt')!;
  await act(async () => a.emit({ id: prompt.id, result: { stopReason: 'end_turn' } }));
  expect(onTurn).toHaveBeenLastCalledWith('completed');
  expect(onAttention).toHaveBeenLastCalledWith(null);
  expect(a.written.at(-1)).toMatchObject({ id: 101, result: { outcome: { outcome: 'cancelled' } } });

  expect(button('Allow ls').disabled).toBe(true);
  const [entry] = chat.getState().entries.filter((e) => e.kind === 'permission');
  await act(async () => chat.answer(entry.request, 'allow'));
  expect(onTurn).toHaveBeenLastCalledWith('completed');
  expect(a.written.filter((m) => m.id === 101)).toHaveLength(1);
});

it('does not claim to work after a request that came outside of a turn', async () => {
  const a = agent();
  const onTurn = vi.fn();
  await show(a, { onTurn });
  await act(async () => a.emit(permission(101, 'ls')));
  expect(onTurn).toHaveBeenLastCalledWith('blocked');
  await act(async () => button('Allow ls').click());
  expect(onTurn.mock.calls.flat()).toEqual(['blocked', 'completed']);
  expect(button('Stop')).toBeUndefined();
});

it('ends the turn when the agent ends, and starts it again on request', async () => {
  const a = agent();
  const onTurn = vi.fn();
  await show(a, { onTurn });
  await type('one');
  await act(async () => a.exit(1));
  expect(host.textContent).toContain('agent exited (code 1)');
  expect(onTurn).toHaveBeenLastCalledWith(undefined);
  await type('are you there?');
  expect(button('Stop')).toBeUndefined();
  expect(a.written.filter((m) => m.method === 'session/prompt')).toHaveLength(1);

  await act(async () => button('Restart agent').click());
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  expect(a.written.at(-1)).toMatchObject({ method: 'session/load', params: { sessionId: 's1' } });
  expect(host.textContent).toContain('my question');
  await type('two');
  expect(a.written.at(-1)).toMatchObject({ method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'two' }] } });
});

it('shows the user messages of a resumed conversation, and a sent one once', async () => {
  const a = agent();
  await show(a, {}, { resumeSessionId: 's1' });
  expect(host.textContent).toContain('my questionthe answer');
  await type('next');
  await act(async () => a.emit(update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'next' } })));
  expect(chat.getState().entries.filter((e) => e.kind === 'user').map((e) => e.text)).toEqual(['my question', 'next']);
});

it('does not send while an input method is composing', async () => {
  const a = agent();
  await show(a);
  await type('にほん', { isComposing: true });
  expect(a.written.filter((m) => m.method === 'session/prompt')).toEqual([]);
  await type('にほん');
  expect(a.written.filter((m) => m.method === 'session/prompt')).toHaveLength(1);
});

it('keeps a bounded part of a long conversation, but every open request', async () => {
  const a = agent();
  chat = new AcpChat(async () => a.pipe);
  await new Promise((r) => setTimeout(r, 5));
  a.emit(permission(101, 'ls'));
  const text = 'x'.repeat(50_000);
  for (let i = 0; i < 100; i++) {
    a.emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
    a.emit(update({
      sessionUpdate: 'tool_call', toolCallId: `c${i}`, title: 'Read', rawInput: { text },
      rawOutput: text.repeat(10), content: [{ type: 'diff', path: '/f', oldText: text, newText: text }],
    }));
  }
  for (let i = 0; i < 3000; i++) a.emit(update({ sessionUpdate: 'plan', entries: [] }));
  a.emit(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the end' } }));
  const { entries, trimmed } = chat.getState();
  expect(trimmed).toBe(true);
  expect(entries.length).toBeLessThanOrEqual(1000);
  expect(JSON.stringify(entries).length).toBeLessThan(2_500_000);
  expect(entries[0]).toMatchObject({ kind: 'permission' });
  expect(entries.at(-1)).toMatchObject({ text: 'the end' });
});
