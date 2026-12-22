// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionTabStrip } from './SessionTabStrip';
import { StoryShellProviders } from './storyMocks';
import type { EditorTab } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const editors: EditorTab[] = [
  { id: 'sub1', path: '', kind: 'shell', label: 'review', hookStatus: 'blocked' },
  { id: 'ed1', path: '/repo/a.ts', dirty: true },
  { id: 'git1', path: '/repo', kind: 'git' },
];

let root: Root | undefined;
let container: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
});

const handlers = { onSelect: vi.fn(), onTabMenu: vi.fn(), onReorder: vi.fn(), onCloseTab: vi.fn() };

async function render(activeTab = 'ed1') {
  Object.values(handlers).forEach((fn) => fn.mockClear());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <StoryShellProviders>
        <SessionTabStrip editors={editors} activeTab={activeTab} {...handlers} />
      </StoryShellProviders>,
    ),
  );
}

const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
const tab = (id: string) =>
  (id === 'shell'
    ? container.querySelector('[data-tab-id="shell"]')
    : container.querySelector(`[data-tab-id="${id}"] [role="tab"]`)) as HTMLElement;
const press = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });

it('is a tablist whose showing tab is selected and the only tab stop', async () => {
  await render();
  expect(container.querySelector('[role="tablist"]')!.contains(tab('ed1'))).toBe(true);
  expect(tabs()).toHaveLength(4);
  expect(tabs().map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true', 'false']);
  expect(tabs().map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '-1', '0', '-1']);
  // The showing tab's close button stays in the tab order; the others leave it.
  const closes = [...container.querySelectorAll<HTMLElement>('[data-tab-close]')];
  expect(closes.map((b) => b.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
  expect(closes[0].getAttribute('aria-label')).toBe('Close tab');
});

it('says in words what the status dots show', async () => {
  await render();
  const labels = (id: string) =>
    [...tab(id).querySelectorAll('[role="img"]')].map((el) => el.getAttribute('aria-label'));
  expect(labels('sub1')).toEqual(['Blocked']);
  expect(labels('ed1')).toEqual(['Unsaved changes']);
  expect(labels('git1')).toEqual([]);
});

it('moves focus with Left/Right around the ends and Home/End, without switching tabs', async () => {
  await render();
  await act(async () => tab('ed1').focus());
  await press('ArrowRight');
  expect(document.activeElement).toBe(tab('git1'));
  await press('ArrowRight');
  expect(document.activeElement).toBe(tab('shell'));
  await press('ArrowLeft');
  expect(document.activeElement).toBe(tab('git1'));
  await press('Home');
  expect(document.activeElement).toBe(tab('shell'));
  await press('End');
  expect(document.activeElement).toBe(tab('git1'));
  expect(handlers.onSelect).not.toHaveBeenCalled();
  await act(async () => tab('git1').click());
  expect(handlers.onSelect).toHaveBeenCalledWith('git1');
});

it('closes the focused tab with Delete and moves focus to its neighbour', async () => {
  await render();
  await act(async () => tab('ed1').focus());
  await press('Delete');
  expect(handlers.onCloseTab).toHaveBeenCalledWith('ed1');
  expect(document.activeElement).toBe(tab('git1'));
  // The pinned shell tab has nothing to close.
  await act(async () => tab('shell').focus());
  await press('Delete');
  expect(handlers.onCloseTab).toHaveBeenCalledTimes(1);
});

it('opens the tab menu with Shift+F10 and the Menu key', async () => {
  await render();
  await act(async () => tab('git1').focus());
  await press('F10', { shiftKey: true });
  expect(handlers.onTabMenu).toHaveBeenCalledTimes(1);
  expect(handlers.onTabMenu.mock.calls[0][0]).toBe(editors[2]);
  await press('ContextMenu');
  expect(handlers.onTabMenu).toHaveBeenCalledTimes(2);
});
