// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { SearchPickerModal, type PickerItem } from './SearchPickerModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const items: PickerItem[] = [
  { key: 'work', label: 'Work', group: 'This window', disabled: true, badge: 'current' },
  { key: 'play', label: 'Play', group: 'This window' },
  { key: 'ops', label: 'Ops', group: 'Window 2' },
];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const input = () => container.querySelector<HTMLInputElement>('input')!;
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const press = (key: string) =>
  act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function open(onPick = vi.fn(), onCreate = vi.fn()) {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <SearchPickerModal
          title="Move to workspace"
          placeholder="Workspace"
          items={items}
          onPick={onPick}
          onClose={() => {}}
          createLabel={(q) => `New workspace “${q}”`}
          onCreate={onCreate}
        />
      </I18nProvider>,
    ),
  );
  return { onPick, onCreate };
}

it('is the same picker for every list: grouped rows, a combobox, the keys', async () => {
  const { onPick } = await open();
  expect(document.activeElement).toBe(input());
  expect(input().getAttribute('role')).toBe('combobox');
  expect(options().map((o) => o.textContent)).toEqual(['Workcurrent', 'Play', 'Ops']);
  expect([...container.querySelectorAll('[role="group"]')]).toHaveLength(2);
  // A row that cannot be picked is said to be so, and Enter leaves it alone.
  expect(options()[0].getAttribute('aria-disabled')).toBe('true');
  await press('Enter');
  expect(onPick).not.toHaveBeenCalled();
  await press('ArrowDown');
  await press('Enter');
  expect(onPick).toHaveBeenCalledWith(items[1]);
});

it('filters by label, detail and group, and offers the typed text as a new entry', async () => {
  const { onPick, onCreate } = await open();
  await type('window 2');
  expect(options().map((o) => o.textContent)).toEqual(['Ops', 'New workspace “window 2”']);
  await press('End');
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[1].id);
  await press('Enter');
  expect(onCreate).toHaveBeenCalledWith('window 2');
  expect(onPick).not.toHaveBeenCalled();
});

it('says "No matches." when the list is empty and nothing can be created', async () => {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <SearchPickerModal title="Pick" items={items} onPick={() => {}} onClose={() => {}} />
      </I18nProvider>,
    ),
  );
  await type('zzz');
  expect(container.querySelector('[role="status"]')?.textContent).toBe('No matches.');
});
