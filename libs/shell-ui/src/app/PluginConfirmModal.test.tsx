// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { PluginConfirmModal } from './PluginConfirmModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function mount(onResolve: (v: boolean) => void, extra: object = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <I18nProvider i18n={i18n}>
        <PluginConfirmModal request={{ title: 'Review !1 on its head?', message: 'Branch is checked out elsewhere.', ...extra }} onResolve={onResolve} />
      </I18nProvider>,
    ),
  );
}

it('shows the plugin’s text and resolves true on the confirm button, false on cancel', () => {
  const onResolve = vi.fn();
  mount(onResolve, { confirmLabel: 'Review head commit' });
  expect(host!.textContent).toContain('Review !1 on its head?');
  expect(host!.textContent).toContain('Branch is checked out elsewhere.');
  const [cancel, confirm] = [...host!.querySelectorAll('button')];
  expect(confirm.textContent).toBe('Review head commit');
  act(() => confirm.click());
  expect(onResolve).toHaveBeenLastCalledWith(true);
  act(() => cancel.click());
  expect(onResolve).toHaveBeenLastCalledWith(false);
});

const press = (key: string) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => void document.activeElement!.dispatchEvent(event));
  return event;
};

it('Enter confirms and Escape cancels', () => {
  const onResolve = vi.fn();
  mount(onResolve);
  const [, confirm] = [...host!.querySelectorAll('button')];
  // The focus starts on the confirm button: Enter is its own click.
  expect(document.activeElement).toBe(confirm);
  host!.querySelector<HTMLElement>('[role="alertdialog"]')!.focus();
  press('Enter');
  expect(onResolve).toHaveBeenLastCalledWith(true);
  press('Escape');
  expect(onResolve).toHaveBeenLastCalledWith(false);
});

it('Enter on Cancel does not confirm', () => {
  const onResolve = vi.fn();
  mount(onResolve);
  const [cancel] = [...host!.querySelectorAll('button')];
  cancel.focus();
  expect(press('Enter').defaultPrevented).toBe(false);
  expect(onResolve).not.toHaveBeenCalled();
});

it('is an alertdialog named by the plugin’s title and described by its message', () => {
  mount(vi.fn());
  const dialog = host!.querySelector('[role="alertdialog"]')!;
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)!.textContent).toBe('Review !1 on its head?');
  expect(document.getElementById(dialog.getAttribute('aria-describedby')!)!.textContent).toBe(
    'Branch is checked out elsewhere.',
  );
});
