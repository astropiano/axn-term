// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import { i18n } from '../i18n';
import type { PeerChannel, ShellPlatform } from '../platform';
import type { ShellSession, WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { TOPIC_SESSION_DROP } from './sessionTearOff';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';
import { TOPIC_ADOPT, TOPIC_ADOPT_ACK, type AdoptRequest } from './windowPeers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let saved: WindowState | undefined;
let closeNow: () => void;
let handedOver: AdoptRequest | undefined;
let onSessionExit: (ptyId: string) => void;
const subs = new Map<string, Set<(payload: unknown) => void>>();
const peers: PeerChannel = {
  publish: (topic, payload) => [...(subs.get(topic) ?? [])].forEach((cb) => cb(payload)),
  subscribe: (topic, cb) => {
    subs.set(topic, (subs.get(topic) ?? new Set()).add(cb));
    return () => subs.get(topic)!.delete(cb);
  },
};

/** The agents started, by their command. */
const agents: Record<string, { close: () => void; prompts: number[]; emit: (message: object) => void }> = {};
const spawnProcess = vi.fn(async (command: string) => {
  let onLine: (line: string) => void = () => {};
  const emit = (message: object) => onLine(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const prompts: number[] = [];
  agents[command] = { close: vi.fn(), prompts, emit };
  return {
    write: (line: string) => {
      const { id, method } = JSON.parse(line) as { id: number; method: string };
      if (method === 'session/prompt') prompts.push(id);
      else queueMicrotask(() => emit({ id, result: { sessionId: 'acp-session' } }));
    },
    onLine: (cb: (line: string) => void) => { onLine = cb; },
    onExit: () => {},
    close: agents[command].close,
  };
});

const settle = (ms = 3000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const select = async (name: string) => {
  const row = [...document.querySelectorAll<HTMLElement>('body *')].filter((el) => el.textContent === name).pop()!;
  await act(async () => row.click());
  await settle();
};
async function send(text: string) {
  const area = document.querySelector<HTMLTextAreaElement>('textarea[placeholder^="Message the agent"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}
const session = (id: string) => saved!.sessions.find((s) => s.id === id)!;

const [first, second] = storySessions;
const sessions: ShellSession[] = [
  { ...first, mainView: 'agent', acpCommand: ['main-agent'] },
  {
    ...second,
    editors: [{ id: 'acp-1', path: '', kind: 'acp', acpCommand: ['tab-agent'], label: 'helper' }],
    activeTab: 'acp-1',
  },
];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  subs.clear();
  peers.subscribe(TOPIC_ADOPT, (payload) => {
    handedOver = payload as AdoptRequest;
    peers.publish(TOPIC_ADOPT_ACK, { to: handedOver.from, requestId: handedOver.requestId, ok: true });
  });
  const platform: ShellPlatform = {
    ...storyPlatform,
    peers,
    window: {
      ...storyPlatform.window!,
      onCloseNow: (cb) => {
        closeNow = cb;
        return () => {};
      },
      destroy: async () => {},
    },
    stateStore: {
      ...storyPlatform.stateStore,
      load: async () =>
        ({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }],
          sessions,
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'sess-1',
        }) as WindowState,
      save: async (_id: string, state: WindowState) => {
        saved = structuredClone(state);
      },
    },
  };
  const backend = {
    ...storyBackend,
    spawnProcess,
    onSessionExit: (cb: (ptyId: string) => void) => {
      onSessionExit = cb;
      return () => {};
    },
  } as unknown as SessionBackend;
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <SettingsProvider>
          <ShellApp
            backend={backend}
            services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
            platform={platform}
            fileReader={() => undefined}
          />
        </SettingsProvider>
      </I18nProvider>,
    ),
  );
  await settle();
  await send('refactor everything');
  await select(second.name);
  await send('look around');
});
afterEach(async () => {
  await act(async () => root.unmount());
  window.dispatchEvent(new Event('pagehide'));
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('lets an agent work on while another session is shown, and keeps its badge right', async () => {
  const agent = agents['main-agent'];
  expect(agent.close).not.toHaveBeenCalled();
  await settle(60_000);
  expect(session('sess-1').status).toBe('running');
  await act(async () => {
    agent.emit({
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all done' } } },
    });
    agent.emit({ id: agent.prompts[0], result: { stopReason: 'end_turn' } });
  });
  await settle(60_000);
  expect(session('sess-1').status).toBe('completed');

  await select(first.name);
  expect(document.body.textContent).toContain('refactor everything');
  expect(document.body.textContent).toContain('all done');
  expect(spawnProcess).toHaveBeenCalledTimes(2);
});

it('ends the agent with its session, also when another one is shown', async () => {
  await act(async () => onSessionExit('sess-1'));
  await settle();
  expect(agents['main-agent'].close).toHaveBeenCalled();
  expect(agents['tab-agent'].close).not.toHaveBeenCalled();
});

it('ends the agent with its tab', async () => {
  await act(async () => document.querySelector<HTMLElement>('[data-tab-close]')!.click());
  await settle();
  expect(agents['tab-agent'].close).toHaveBeenCalled();
  expect(agents['main-agent'].close).not.toHaveBeenCalled();
});

it('ends the agent here when its session moves to another window', async () => {
  await act(async () =>
    peers.publish(TOPIC_SESSION_DROP, {
      to: 'main', sessionId: 'sess-1', windowId: 'win-2', workspace: { id: 'w9', name: 'there' }, beforeSessionId: null,
    }),
  );
  await settle();
  expect(handedOver?.session).toMatchObject({ id: 'sess-1', acpSessionId: 'acp-session' });
  expect(agents['main-agent'].close).toHaveBeenCalled();
  expect(agents['tab-agent'].close).not.toHaveBeenCalled();
});

it('ends every agent when the window closes, and stores none as working', async () => {
  await act(async () => closeNow());
  await settle();
  expect(agents['main-agent'].close).toHaveBeenCalled();
  expect(agents['tab-agent'].close).toHaveBeenCalled();
  expect(session('sess-1').status).toBe('idle');
  expect(session('sess-2').editors![0].hookStatus).toBeUndefined();
});
