// @vitest-environment happy-dom
import { FitAddon } from '@xterm/addon-fit';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SharedPtySizes, type PtySize, type SessionBackend } from '@axn-term/session-backend';
import { RemoteAuthority } from '../../session-backend/src/RemoteAuthority';
import { ShellTerminal } from './ShellTerminal';
import { SettingsProvider } from './SettingsProvider';
import { SessionBackendProvider, ShellServicesProvider } from './services';
import { dropSessionBuffer, serializeTerminal, terminalSize, trackSessionBuffer } from './terminalRegistry';
import { attachSessionFeed } from './app/sessionFeed';
import { SubShellView } from './app/SubShellView';
import { storyBackend, storySessions } from './app/storyMocks';
import type { EditorTab } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let invoke: (i: { path: string; args: unknown[] }) => Promise<unknown>;
vi.mock('ramphastos-client', () => ({
  RamphastosAuthority: {
    connect: async () => ({
      streams: new Map(),
      onInvoke: (cb: typeof invoke) => void (invoke = cb),
      onStream: () => {},
      onStreamRequest: () => {},
      onReady: () => {},
      onError: () => {},
      onStateChange: () => {},
      publishSnapshot: () => {},
      publishPatch: () => {},
      disconnect: async () => {},
    }),
  },
  RamphastosStream: class {},
}));

const services = { copyText: () => Promise.resolve(), openExternal: () => {} };
const fileReader = () => undefined;
const tab = { id: 'tab-1', kind: 'shell', path: '', label: 'shell' } as unknown as EditorTab;
const session = storySessions[0];
/** What bash prints for a line typed in a 20 columns wide terminal. */
const TYPED = '$ echo one two three \r four\r\none two three four\r\n$ ';

let room: PtySize;
let root: Root;
let authority: RemoteAuthority;
let ptySizes: string[];
let listeners: Map<string, Set<(d: Uint8Array) => void>>;
let backend: SessionBackend;

beforeEach(async () => {
  room = { cols: 60, rows: 30 };
  // happy-dom has no layout to measure.
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => ({ ...room }));
  ptySizes = [];
  listeners = new Map();
  const local: SessionBackend = {
    ...storyBackend,
    createSubshell: async () => true,
    onOutput: (id, cb) => {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(cb));
      return () => set.delete(cb);
    },
    resize: (_id, cols, rows) => void ptySizes.push(`${cols}x${rows}`),
  };
  // Wired like the desktop app.
  const sizes = new SharedPtySizes();
  authority = new RemoteAuthority({
    url: 'ws://h',
    sessionId: 's',
    backend: local,
    getPtySize: terminalSize,
    getScrollback: serializeTerminal,
    onPtySize: (id, size) => sizes.set(id, size),
  });
  await authority.start();
  authority.reflectPtys([
    { id: session.id, kind: 'session' },
    { id: tab.id, kind: 'subshell' },
  ]);
  backend = {
    ...local,
    resize: (id, cols, rows) => authority.claimOwnerSize(id, cols, rows),
    onPtySize: (id, cb) => sizes.on(id, cb),
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await authority.stop();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const show = (view: React.ReactNode) =>
  act(async () => {
    root.render(
      <SettingsProvider>
        <ShellServicesProvider services={services} fileReader={fileReader}>
          <SessionBackendProvider backend={backend}>{view}</SessionBackendProvider>
        </ShellServicesProvider>
      </SettingsProvider>,
    );
    await new Promise((r) => setTimeout(r, 20));
  });
const main = () => <ShellTerminal session={session} backend={backend} spawnSession={async () => true} isVisible />;
const sub = () => (
  <SubShellView session={session} sandboxContainer={undefined} tab={tab} isVisible onClose={() => {}} />
);
const phone = (id: string, cols: number, rows: number) =>
  act(async () => void (await invoke({ path: '/vm/resizePty', args: [id, cols, rows, 'phone'] })));
const phoneLeaves = (id: string) =>
  act(async () => void (await invoke({ path: '/vm/unclaimViewport', args: [id, 'phone'] })));
const resizeWindow = (cols: number, rows: number) =>
  act(async () => {
    room = { cols, rows };
    window.dispatchEvent(new Event('resize'));
  });
const print = (id: string, text: string) =>
  act(async () => {
    for (const cb of listeners.get(id) ?? []) cb(new TextEncoder().encode(text));
    await new Promise((r) => setTimeout(r, 20));
  });
const drawn = () => {
  const el = document.querySelector('.xterm')!;
  return el.querySelectorAll('.xterm-rows > div').length;
};
const text = async (id: string) => ((await serializeTerminal(id)) ?? '').replace(/\x1b\[[?\d;]*[a-zA-Z]/g, '').trimEnd();

describe.each([
  ['a session', session.id, main],
  ['a sub-shell tab', tab.id, sub],
])('%s shared with a phone', (_name, id, view) => {
  it('shows a line that wrapped on the phone as the phone does', async () => {
    await show(view());
    await phone(id, 20, 10);
    expect(ptySizes.at(-1)).toBe('20x10');
    await print(id, TYPED);
    expect(await text(id)).toBe('$ echo one two three four\r\none two three four\r\n$');
    expect(drawn()).toBe(10);
  });

  it('is as large as its window again when the phone leaves', async () => {
    await show(view());
    await phone(id, 20, 10);
    await phoneLeaves(id);
    expect(ptySizes.at(-1)).toBe('60x30');
    expect(drawn()).toBe(30);
  });

  it('takes a window resize meanwhile, but only the phone sets the size', async () => {
    await show(view());
    await phone(id, 20, 10);
    const before = ptySizes.length;
    await resizeWindow(80, 40);
    expect(ptySizes.length).toBe(before);
    expect(drawn()).toBe(10);
    await phoneLeaves(id);
    expect(ptySizes.at(-1)).toBe('80x40');
    expect(drawn()).toBe(40);
  });

  it('becomes the smallest when its window shrinks below the phone', async () => {
    await show(view());
    await phone(id, 50, 25);
    await resizeWindow(30, 12);
    expect(ptySizes.at(-1)).toBe('30x12');
    expect(drawn()).toBe(12);
    await resizeWindow(60, 30);
    expect(ptySizes.at(-1)).toBe('50x25');
    expect(drawn()).toBe(25);
  });

  it('gets its size back when publishing stops', async () => {
    await show(view());
    await phone(id, 20, 10);
    await act(async () => void (await authority.stop()));
    expect(ptySizes.at(-1)).toBe('60x30');
    expect(drawn()).toBe(30);
  });
});

it('a repaint nudge moves the PTY, not the screen', async () => {
  await show(main());
  await phone(session.id, 20, 10);
  await act(async () => authority.pokePty(session.id));
  expect(ptySizes.at(-1)).toBe('20x9');
  expect(drawn()).toBe(10);
});

it('the headless buffer follows the PTY without a view', () => {
  const sizes = new SharedPtySizes();
  const off = attachSessionFeed({
    backend: { ...storyBackend, onPtySize: (id, cb) => sizes.on(id, cb) },
    sessionId: 'hidden',
    ptyId: 'hidden',
    getSession: () => undefined,
    updateSession: () => {},
    onOutput: () => {},
    onText: () => {},
    defaultShell: undefined,
    shellNames: new Map(),
  });
  const buffer = trackSessionBuffer('hidden');
  sizes.set('hidden', { cols: 20, rows: 10 });
  expect([buffer.cols, buffer.rows]).toEqual([20, 10]);
  sizes.set('hidden', { cols: 60, rows: 30 });
  sizes.set('hidden', undefined);
  expect([buffer.cols, buffer.rows]).toEqual([60, 30]);
  off();
  dropSessionBuffer('hidden');
});

it('a sub-shell tab gives its size up while hidden, not its output', async () => {
  const releasePty = vi.fn();
  const resize = vi.fn();
  backend = { ...backend, releasePty, resize };
  const at = (isVisible: boolean) => (
    <SubShellView session={session} sandboxContainer={undefined} tab={tab} isVisible={isVisible} onClose={() => {}} />
  );
  await show(at(true));
  await show(at(false));
  expect(releasePty.mock.calls).toEqual([[tab.id, { keepOutput: true }]]);
  resize.mockClear();
  await show(at(true));
  expect(resize).toHaveBeenCalledWith(tab.id, 60, 30);
});
