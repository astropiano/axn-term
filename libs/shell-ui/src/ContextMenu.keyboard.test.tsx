// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextMenu, menuDividerClass, menuItemClass } from './ContextMenu';
import { SettingsProvider } from './SettingsProvider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
});

const run = { rename: vi.fn(), duplicate: vi.fn(), remove: vi.fn(), disabled: vi.fn() };

/** A menu the way callers write one: plain buttons, a divider, a disabled row, a row that unfolds. */
function Fixture({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const close = () => {
    setOpen(false);
    onClose?.();
  };
  return (
    <>
      <button type="button" data-opener onClick={() => setOpen(true)}>
        open
      </button>
      <button type="button" data-other>
        other
      </button>
      {open && (
        <ContextMenu x={10} y={10} onClose={close} label="server">
          <div>server</div>
          <button type="button" className={menuItemClass} onClick={() => (run.rename(), close())}>
            Rename…
          </button>
          <button type="button" className={menuItemClass} disabled onClick={run.disabled}>
            Disabled by attribute
          </button>
          <button type="button" className={menuItemClass} aria-disabled onClick={run.disabled}>
            Disabled by class
          </button>
          <button type="button" className={menuItemClass} onClick={() => (run.duplicate(), close())}>
            Duplicate
          </button>
          <button type="button" className={menuItemClass} aria-expanded={more} onClick={() => setMore((v) => !v)}>
            Start with…
          </button>
          {more && (
            <button type="button" className={menuItemClass} onClick={close}>
              zsh
            </button>
          )}
          <div className={menuDividerClass} />
          <button type="button" role="menuitemcheckbox" aria-checked className={menuItemClass} onClick={close}>
            Pinned
          </button>
          <button type="button" className={menuItemClass} onClick={() => (run.remove(), close())}>
            Delete
          </button>
        </ContextMenu>
      )}
    </>
  );
}

async function render(onClose?: () => void) {
  Object.values(run).forEach((fn) => fn.mockClear());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <SettingsProvider>
        <Fixture onClose={onClose} />
      </SettingsProvider>,
    ),
  );
}

const opener = () => host!.querySelector('[data-opener]') as HTMLButtonElement;
const menu = () => document.body.querySelector('[role="menu"]') as HTMLElement | null;
const item = (label: string) =>
  [...(menu()?.querySelectorAll<HTMLElement>('button') ?? [])].find((b) => b.textContent?.trim() === label)!;
const focused = () => document.activeElement?.textContent?.trim();

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });

/** Opens the menu the way a keyboard user does: the opener has focus, a key was the last input. */
async function openWithKeyboard() {
  opener().focus();
  await press('Enter');
  await act(async () => opener().click());
}

/** Opens it with the pointer: a mousedown was the last input. */
async function openWithMouse() {
  opener().focus();
  await act(async () => {
    opener().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    opener().click();
  });
}

it('is a menu whose plain buttons are menu items, with separators and disabled rows marked', async () => {
  await render();
  await openWithKeyboard();
  expect(menu()!.getAttribute('aria-label')).toBe('server');
  expect(item('Rename…').getAttribute('role')).toBe('menuitem');
  expect(item('Rename…').getAttribute('tabindex')).toBe('-1');
  expect(item('Pinned').getAttribute('role')).toBe('menuitemcheckbox');
  expect(item('Disabled by attribute').getAttribute('aria-disabled')).toBe('true');
  expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(1);
});

it('puts focus on the first row when opened from the keyboard, on the menu itself when opened with the mouse', async () => {
  await render();
  await openWithKeyboard();
  expect(focused()).toBe('Rename…');
  await press('Escape');
  await openWithMouse();
  expect(document.activeElement).toBe(menu());
  await press('ArrowDown');
  expect(focused()).toBe('Rename…');
});

it('moves with Up/Down around the ends, Home/End and a typed letter, skipping disabled rows', async () => {
  await render();
  await openWithKeyboard();
  await press('ArrowDown');
  expect(focused()).toBe('Duplicate');
  await press('End');
  expect(focused()).toBe('Delete');
  await press('ArrowDown');
  expect(focused()).toBe('Rename…');
  await press('ArrowUp');
  expect(focused()).toBe('Delete');
  await press('Home');
  expect(focused()).toBe('Rename…');
  await press('d');
  expect(focused()).toBe('Duplicate');
  await press('d');
  expect(focused()).toBe('Delete');
  await press('p');
  expect(focused()).toBe('Pinned');
});

it('runs the focused row with Enter and Space, and gives focus back to the opener', async () => {
  await render();
  await openWithKeyboard();
  await press('Enter');
  expect(run.rename).toHaveBeenCalledTimes(1);
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(opener());

  await openWithKeyboard();
  await press('ArrowDown');
  await press(' ');
  expect(run.duplicate).toHaveBeenCalledTimes(1);
  expect(run.disabled).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener());
});

it('closes on Escape and on Tab, and gives focus back to the opener', async () => {
  const onClose = vi.fn();
  await render(onClose);
  await openWithKeyboard();
  await press('Escape');
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(opener());
  await openWithKeyboard();
  await press('Tab');
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(opener());
  expect(onClose).toHaveBeenCalledTimes(2);
});

it('unfolds a row with Right and folds it with Left', async () => {
  await render();
  await openWithKeyboard();
  await press('s');
  expect(focused()).toBe('Start with…');
  await press('ArrowRight');
  expect(item('zsh')).toBeDefined();
  expect(item('zsh').getAttribute('role')).toBe('menuitem');
  await press('ArrowDown');
  expect(focused()).toBe('zsh');
  await press('ArrowUp');
  await press('ArrowLeft');
  expect(item('zsh')).toBeUndefined();
});

it('leaves focus where an outside click put it', async () => {
  await render();
  await openWithKeyboard();
  const other = host!.querySelector('[data-other]') as HTMLButtonElement;
  await act(async () => {
    other.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  expect(menu()).toBeNull();
  other.focus();
  expect(document.activeElement).toBe(other);
});

it('still runs a row on a mouse click', async () => {
  await render();
  await openWithMouse();
  await act(async () => item('Delete').click());
  expect(run.remove).toHaveBeenCalledTimes(1);
  expect(menu()).toBeNull();
});
