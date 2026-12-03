// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, it } from 'vitest';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { ShellApp } from './ShellApp';
import { registerSessionViewPlugin } from './session-plugins';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';
import { SettingsProvider } from '../SettingsProvider';
import { activeView } from './viewHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
let pushSettings: ((yaml: string | null) => void) | undefined;

beforeAll(() => {
  registerSessionViewPlugin({
    id: 'test-views',
    title: 'Test views',
    railEntries: () => [
      { id: 'a', title: 'View A' },
      { id: 'b', title: 'View B' },
    ],
    renderView: ({ entryId, active }) => (
      <span data-view={entryId} data-active={String(active)} />
    ),
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

async function mountApp() {
  const state = {
    id: 'main',
    workspaces: [{ id: 'w1', name: 'one' }, { id: 'w2', name: 'two' }],
    sessions: storySessions,
    selectedWorkspaceId: 'w1',
    selectedSessionId: 'sess-1',
  } as unknown as WindowState;
  let yaml = '';
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: { ...storyPlatform.stateStore, load: () => Promise.resolve(state) },
    pluginSettingsStore: {
      read: () => Promise.resolve(yaml),
      write: (content) => {
        yaml = content;
        return Promise.resolve();
      },
      watch: (cb) => {
        pushSettings = (next) => {
          yaml = next ?? '';
          cb(next);
        };
        return () => {
          pushSettings = undefined;
        };
      },
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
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
}


// No layout in happy-dom: stack the draggable rail slots 40px apart.
function stackRail() {
  const slots = [...container.querySelectorAll<HTMLElement>('[data-rail-slot][data-tip]')];
  slots.forEach((el, i) => {
    el.getBoundingClientRect = () => ({ top: i * 40, height: 40, bottom: i * 40 + 40, left: 0, right: 36, width: 36, x: 0, y: i * 40, toJSON() {} }) as DOMRect;
  });
  return slots;
}
const slotOf = (key: string) => container.querySelector<HTMLElement>(`[data-rail-slot="${key}"]`)!;
const ptr = (type: string, target: EventTarget, y: number, x = 5, buttons = type === 'pointerup' ? 0 : 1) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons, clientX: x, clientY: y }));
const clickOn = (slot: HTMLElement) => slot.querySelector('button')!.click();
const press = async (slot: HTMLElement, steps: Array<[number, number]>, up: [number, number]) => {
  const { top } = slot.getBoundingClientRect();
  await act(async () => {
    ptr('pointerdown', slot, top + 10);
    for (const [x, y] of steps) ptr('pointermove', window, y, x);
    ptr('pointerup', window, up[1], up[0]);
    clickOn(slot);
  });
};

it('a click with a wobbly hand still opens the view', async () => {
  await mountApp();
  stackRail();
  const a = slotOf('test-views/a');
  const top = a.getBoundingClientRect().top;
  // moves 9px sideways (past the 4px drag threshold), released over the same item
  await press(a, [[14, top + 10]], [14, top + 10]);
  expect(activeView()?.key).toBe('test-views/a');
});

it('a press whose release was lost does not swallow the next click', async () => {
  await mountApp();
  stackRail();
  const a = slotOf('test-views/a');
  const b = slotOf('test-views/b');
  // pressed on A, released outside the page: no pointerup / pointercancel ever arrives
  await act(async () => void ptr('pointerdown', a, a.getBoundingClientRect().top + 10));
  // the mouse comes back with no button held
  await act(async () => void ptr('pointermove', window, 300, 200, 0));
  await press(b, [], [5, b.getBoundingClientRect().top + 10]);
  expect(activeView()?.key).toBe('test-views/b');
});

it('a real reorder drag still swallows the click that follows it', async () => {
  await mountApp();
  const slots = stackRail();
  const a = slotOf('test-views/a');
  const top = a.getBoundingClientRect().top;
  // dragged well below the last slot: dropped elsewhere
  await press(a, [[5, top + 30], [5, slots.length * 40 + 60]], [5, slots.length * 40 + 60]);
  expect(activeView()).toBeNull();
});
