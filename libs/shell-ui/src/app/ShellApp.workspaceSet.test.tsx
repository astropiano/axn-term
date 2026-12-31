// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { SettingsProvider } from '../SettingsProvider';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let file: string;
let saved: WindowState;
const favorites = { items: [{ id: 'a1', path: '/repo' }] };
const tabs = { editors: [{ id: 't1', path: '/repo/a.md', kind: 'preview' as const }], activeTab: 't1' };

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
const click = async (find: (b: HTMLButtonElement) => boolean) => {
  await act(async () => [...document.querySelectorAll('button')].find(find)!.click());
  await settle();
};
const saveSet = () => click((b) => b.getAttribute('aria-label') === 'Save workspace set');
const openSet = async () => {
  await click((b) => b.getAttribute('aria-label') === 'Open…');
  await click((b) => b.textContent === 'Open workspace set from file…');
};

beforeEach(async () => {
  vi.useFakeTimers();
  const platform: ShellPlatform = {
    ...storyPlatform,
    workspaceSetStorage: {
      save: async (content) => {
        file = content;
      },
      load: async () => file,
    },
    stateStore: {
      ...storyPlatform.stateStore,
      load: async () =>
        ({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'one' }, { id: 'w2', name: 'two' }],
          sessions: storySessions,
          selectedSessionId: 'sess-1',
          pluginData: { 'awesome-list': favorites },
          pluginTabs: { docker: tabs },
        }) as WindowState,
      save: async (_id, state) => {
        saved = structuredClone(state as WindowState);
      },
    },
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={storyBackend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('saves the plugins\' data and tabs and brings them back', async () => {
  await saveSet();
  const { windowState } = JSON.parse(file) as { windowState: WindowState };
  expect(windowState.pluginData).toMatchObject({ 'awesome-list': favorites });
  expect(windowState.pluginTabs).toEqual({ docker: tabs });

  await openSet();
  expect(saved.sessions).toHaveLength(storySessions.length);
  expect(saved.pluginData).toMatchObject({ 'awesome-list': favorites });
  expect(saved.pluginTabs).toEqual({ docker: tabs });
});

it('keeps the plugins\' data and tabs when the file is from before it held them', async () => {
  await saveSet();
  const set = JSON.parse(file) as { windowState: WindowState };
  delete set.windowState.pluginData;
  delete set.windowState.pluginTabs;
  file = JSON.stringify(set);

  await openSet();
  expect(saved.sessions).toHaveLength(storySessions.length);
  expect(saved.pluginData).toMatchObject({ 'awesome-list': favorites });
  expect(saved.pluginTabs).toEqual({ docker: tabs });
});
