// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import * as panel from './SessionPanel';
import * as pluginModule from './session-plugins/plugin';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Counts what the whole app does for one event, so a cost that grows with
// sessions or plugins does not come back unnoticed.
vi.mock('./SessionPanel', async (original) => {
  const real = await original<typeof import('./SessionPanel')>();
  return { ...real, SessionPanel: vi.fn(real.SessionPanel) };
});
vi.mock('./session-plugins/plugin', async (original) => {
  const real = await original<typeof import('./session-plugins/plugin')>();
  return { ...real, createPluginApi: vi.fn(real.createPluginApi) };
});

let root: Root;
let container: HTMLDivElement;
let emit: (id: string, text: string) => void;

beforeEach(async () => {
  vi.useFakeTimers();
  const listeners = new Map<string, Set<(bytes: Uint8Array) => void>>();
  emit = (id, text) => listeners.get(id)?.forEach((cb) => cb(new TextEncoder().encode(text)));
  const backend = {
    ...storyBackend,
    onOutput: (id: string, cb: (bytes: Uint8Array) => void) => {
      const set = listeners.get(id) ?? new Set();
      listeners.set(id, set.add(cb));
      return () => set.delete(cb);
    },
  } as SessionBackend;
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: {
      ...storyPlatform.stateStore,
      load: () =>
        Promise.resolve({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }, { id: 'w2', name: 'two' }],
          sessions: storySessions,
          selectedWorkspaceId: 'w1',
          selectedSessionId: 'sess-1',
        } as WindowState),
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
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
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const move = (type: string, clientX: number) =>
  act(async () => { window.dispatchEvent(new MouseEvent(type, { clientX })); });

it('moves the sidebar edge without rendering the app until it is released', async () => {
  const handle = container.querySelector<HTMLElement>('.cursor-ew-resize')!;
  const sidebar = handle.parentElement!.parentElement!;
  await act(async () => {
    handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 300 }));
  });
  vi.mocked(panel.SessionPanel).mockClear();
  for (let x = 301; x <= 320; x++) await move('mousemove', x);
  expect(sidebar.style.width).toBe('308px');
  expect(panel.SessionPanel).not.toHaveBeenCalled();

  await move('mouseup', 320);
  expect(sidebar.style.width).toBe('308px');
  // The width is state again: the next drag starts from it.
  await act(async () => {
    handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 320 }));
  });
  await move('mousemove', 330);
  expect(sidebar.style.width).toBe('318px');
  await move('mouseup', 330);
});

it('builds an output API only for plugins that look at output', async () => {
  vi.mocked(pluginModule.createPluginApi).mockClear();
  // A background session: nothing else asks for its API.
  await act(async () => {
    emit('sess-3', 'hello\r\n');
    await vi.advanceTimersByTimeAsync(60);
  });
  const asked = vi.mocked(pluginModule.createPluginApi).mock.calls.map(([, plugin]) => plugin);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.filter((p) => !p.onOutput && !p.hookSpec).map((p) => p.id)).toEqual([]);
});
