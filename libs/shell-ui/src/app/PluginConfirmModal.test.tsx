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

it('Enter confirms and Escape cancels', () => {
  const onResolve = vi.fn();
  mount(onResolve);
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })));
  expect(onResolve).toHaveBeenLastCalledWith(true);
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(onResolve).toHaveBeenLastCalledWith(false);
});

it('Enter on a focused button is left to that button', () => {
  // Regression: Enter on the focused Cancel button resolved true.
  const onResolve = vi.fn();
  mount(onResolve);
  const [cancel, confirm] = [...host!.querySelectorAll('button')];
  const enter = () => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  act(() => void cancel.dispatchEvent(enter()));
  act(() => void confirm.dispatchEvent(enter()));
  expect(onResolve).not.toHaveBeenCalled();
});
