// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import type { PeerChannel, ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { editorDrafts } from './editorDrafts';
import { TOPIC_SESSION_DROP } from './sessionTearOff';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';
import { TOPIC_ADOPT, TOPIC_ADOPT_ACK, type AdoptAck, type AdoptRequest } from './windowPeers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const subs = new Map<string, Set<(payload: unknown) => void>>();
const peers: PeerChannel = {
  publish: (topic, payload) => [...(subs.get(topic) ?? [])].forEach((cb) => cb(payload)),
  subscribe: (topic, cb) => {
    subs.set(topic, (subs.get(topic) ?? new Set()).add(cb));
    return () => subs.get(topic)!.delete(cb);
  },
};
const close = vi.fn<(id: string) => void>();
let exit: ((ptyId: string) => void) | undefined;
let answer: { ok: boolean; error?: string };
let handedOver: AdoptRequest | undefined;

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
const moveAway = async (sessionId: string) => {
  await act(async () =>
    peers.publish(TOPIC_SESSION_DROP, {
      to: 'main', sessionId, windowId: 'win-2', workspace: { id: 'w9', name: 'there' }, beforeSessionId: null,
    }),
  );
  await settle();
};
const rows = () => document.body.textContent ?? '';

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  subs.clear();
  handedOver = undefined;
  answer = { ok: true };
  // The other window.
  peers.subscribe(TOPIC_ADOPT, (payload) => {
    const req = payload as AdoptRequest;
    if (req.to !== 'win-2') return;
    handedOver = req;
    peers.publish(TOPIC_ADOPT_ACK, { to: req.from, requestId: req.requestId, ...answer });
  });
  const backend = {
    ...storyBackend,
    createSession: async () => true,
    onSessionExit: (cb: (ptyId: string) => void) => {
      exit = cb;
      return () => {};
    },
    close,
  } as unknown as SessionBackend;
  const platform: ShellPlatform = {
    ...storyPlatform,
    peers,
    stateStore: {
      ...storyPlatform.stateStore,
      load: () =>
        Promise.resolve({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }, { id: 'w2', name: 'two' }],
          sessions: storySessions.map((s) =>
            s.id === 'sess-3' ? { ...s, editors: [{ id: 'ed', path: '/note.txt', kind: 'editor' as const }] } : s,
          ),
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'sess-1',
        } as WindowState),
    },
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={backend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await settle();
  close.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it.each([['a background session', 'sess-3'], ['the session on screen', 'sess-1']])(
  'keeps the shell of %s running when it moves to another window',
  async (_name, id) => {
    await moveAway(id);
    expect(handedOver?.session.id).toBe(id);
    expect(close).not.toHaveBeenCalled();
  },
);

it('ends the shell when a session that moved away and back is closed here', async () => {
  await moveAway('sess-3');
  await act(async () =>
    peers.publish(TOPIC_ADOPT, { to: 'main', from: 'win-2', requestId: 'r1', workspaceId: 'w2', session: handedOver!.session }),
  );
  await settle();
  expect(rows()).toContain('docs · claude');
  await act(async () => exit!('sess-3')); // its shell ended → the app closes the session
  await settle();
  expect(rows()).not.toContain('docs · claude');
  expect(close).toHaveBeenCalledWith('sess-3');
});

it('ends the shell as usual when the other window refused the session', async () => {
  answer = { ok: false, error: 'no' };
  await moveAway('sess-3');
  expect(close).not.toHaveBeenCalled();
  expect(rows()).toContain('docs · claude');
  await act(async () => exit!('sess-3'));
  await settle();
  expect(close).toHaveBeenCalledWith('sess-3');
});

it('takes unsaved editor text along to the other window', async () => {
  editorDrafts.set('/note.txt', 'an hour of unsaved work');
  editorDrafts.set('/other.txt', 'open elsewhere');
  await moveAway('sess-3');
  expect(handedOver?.drafts).toEqual({ '/note.txt': 'an hour of unsaved work' });
  expect(editorDrafts.has('/note.txt')).toBe(false);
  expect(editorDrafts.has('/other.txt')).toBe(true);
  editorDrafts.drop('/other.txt');
});

it('keeps unsaved editor text when the other window refused the session', async () => {
  answer = { ok: false, error: 'no' };
  editorDrafts.set('/note.txt', 'an hour of unsaved work');
  await moveAway('sess-3');
  expect(editorDrafts.get('/note.txt')).toBe('an hour of unsaved work');
  editorDrafts.drop('/note.txt');
});

it('receives unsaved editor text, but never over other unsaved text of the same file', async () => {
  await moveAway('sess-3');
  const acks: AdoptAck[] = [];
  peers.subscribe(TOPIC_ADOPT_ACK, (ack) => acks.push(ack as AdoptAck));
  const bringBack = async () => {
    await act(async () =>
      peers.publish(TOPIC_ADOPT, {
        to: 'main', from: 'win-2', requestId: 'r1', workspaceId: 'w2', session: handedOver!.session,
        drafts: { '/note.txt': 'typed there' },
      }),
    );
    await settle();
  };
  editorDrafts.set('/note.txt', 'typed here');
  await bringBack();
  expect(acks.at(-1)).toMatchObject({ ok: false, error: expect.stringContaining('/note.txt') });
  expect(editorDrafts.get('/note.txt')).toBe('typed here');
  expect(rows()).not.toContain('docs · claude');

  editorDrafts.drop('/note.txt');
  await bringBack();
  expect(acks.at(-1)).toMatchObject({ ok: true });
  expect(editorDrafts.get('/note.txt')).toBe('typed there');
  editorDrafts.drop('/note.txt');
});
