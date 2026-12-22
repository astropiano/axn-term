// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ShellServices } from '@axn-term/session-backend';
import { i18n } from '../i18n';
import { bindShellServices } from '../services';
import { CopyButton } from './pageParts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  bindShellServices(null);
  vi.unstubAllGlobals();
});

function mount(copyText: ShellServices['copyText']): HTMLButtonElement {
  bindShellServices({ copyText } as ShellServices);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <I18nProvider i18n={i18n}>
        <CopyButton text="axn://pair/abc" label="Copy link" name="Copy link" />
      </I18nProvider>,
    ),
  );
  return host.querySelector('button')!;
}

it('copies through the shell services — works where navigator.clipboard is missing', async () => {
  // Regression: the button called navigator.clipboard directly, which the
  // Linux desktop webview does not have, so nothing was copied.
  vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
  const copyText = vi.fn(async () => {});
  const button = mount(copyText);
  await act(async () => button.click());
  expect(copyText).toHaveBeenCalledWith('axn://pair/abc');
  expect(button.textContent).toBe('Copied');
});

it('does not claim "Copied" when the copy failed', async () => {
  const button = mount(vi.fn(async () => Promise.reject(new Error('denied'))));
  await act(async () => button.click());
  expect(button.textContent).toBe('Copy link');
});

it('does not claim "Copied" when the copy throws', async () => {
  const button = mount(() => {
    throw new Error('denied');
  });
  await act(async () => button.click());
  expect(button.textContent).toBe('Copy link');
});
