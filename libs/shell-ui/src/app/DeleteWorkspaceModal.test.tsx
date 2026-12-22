// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import type { Workspace } from '../types';
import { DeleteWorkspaceModal } from './DeleteWorkspaceModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function mount() {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <I18nProvider i18n={i18n}>
        <DeleteWorkspaceModal
          workspace={{ id: 'w1', name: 'Work' } as Workspace}
          sessions={[]}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </I18nProvider>,
    ),
  );
  const [cancel, confirm] = [...host.querySelectorAll('button')];
  return { onCancel, onConfirm, cancel, confirm };
}

const enter = () => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

it('Enter confirms and Escape cancels', () => {
  const { onCancel, onConfirm } = mount();
  act(() => void document.dispatchEvent(enter()));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(onCancel).toHaveBeenCalledTimes(1);
});

it('Enter on the focused Cancel button does not delete the workspace', () => {
  // Regression: the document-level Enter handler confirmed whatever was
  // focused, so tabbing to Cancel and pressing Enter deleted the workspace.
  const { onConfirm, cancel, confirm } = mount();
  expect(cancel.textContent).toBe('Cancel');
  act(() => void cancel.dispatchEvent(enter()));
  // The delete button confirms through its own click — never twice.
  act(() => void confirm.dispatchEvent(enter()));
  expect(onConfirm).not.toHaveBeenCalled();
});
