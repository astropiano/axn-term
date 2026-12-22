// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { CloseConfirmModal } from './CloseConfirmModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const render = (node: ReactNode) =>
  act(() => root.render(<I18nProvider i18n={i18n}>{node}</I18nProvider>));

const renderModal = (onConfirm = vi.fn(), onCancel = vi.fn()) => {
  render(
    <CloseConfirmModal
      sessionCount={3}
      runningCount={1}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );
  return { onConfirm, onCancel };
};

describe('CloseConfirmModal auto-close countdown', () => {
  it('counts down from 10 and confirms on its own when it reaches 0', () => {
    const { onConfirm } = renderModal();
    expect(container.textContent).toContain('Closing automatically in 10s');
    expect(container.textContent).toContain('Close (10s)');

    act(() => vi.advanceTimersByTime(1000));
    expect(container.textContent).toContain('Closing automatically in 9s');
    expect(container.textContent).toContain('Close (9s)');
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(9000));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('confirms immediately on Enter without waiting for the countdown', () => {
    const { onConfirm } = renderModal();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Enter on the focused Cancel button does not confirm', () => {
    // Regression: the document-level Enter handler confirmed whatever was
    // focused, so tabbing to Cancel and pressing Enter closed the window.
    const { onConfirm } = renderModal();
    const [cancel, confirm] = [...container.querySelectorAll('button')];
    expect(cancel.textContent).toBe('Cancel');
    const enter = () => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => void cancel.dispatchEvent(enter()));
    // On the confirm button its own click confirms — the handler must not
    // add a second confirm on top.
    act(() => void confirm.dispatchEvent(enter()));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('Enter with the focus behind the dialog confirms without activating what is focused', () => {
    const { onConfirm } = renderModal();
    const behind = document.createElement('button');
    document.body.appendChild(behind);
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => void behind.dispatchEvent(enter));
    behind.remove();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(enter.defaultPrevented).toBe(true);
  });

  it('cancels on Escape and never auto-confirms once unmounted', () => {
    const { onConfirm, onCancel } = renderModal();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    // The parent hides the modal in response to the cancel.
    act(() => root.render(null));
    act(() => vi.advanceTimersByTime(15_000));
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('CloseConfirmModal with other windows open', () => {
  const renderMulti = () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onCloseThisWindow = vi.fn();
    render(
      <CloseConfirmModal
        sessionCount={3}
        runningCount={1}
        otherWindowCount={2}
        onCancel={onCancel}
        onCloseThisWindow={onCloseThisWindow}
        onConfirm={onConfirm}
      />,
    );
    return { onConfirm, onCancel, onCloseThisWindow };
  };

  const click = (label: string) => {
    const button = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(label),
    );
    expect(button).toBeTruthy();
    act(() => button!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  };

  it('offers close-this-window and close-all choices', () => {
    renderMulti();
    expect(container.textContent).toContain('2 other windows open');
    expect(container.textContent).toContain('3 open sessions in this window');
    expect(container.textContent).toContain('Close this window');
    expect(container.textContent).toContain('Close all windows & save (10s)');
  });

  it('counts down toward closing all windows, not discarding this one', () => {
    const { onConfirm, onCloseThisWindow } = renderMulti();
    act(() => vi.advanceTimersByTime(10_000));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCloseThisWindow).not.toHaveBeenCalled();
  });

  it('closes just this window without saving when picked', () => {
    const { onConfirm, onCloseThisWindow } = renderMulti();
    click('Close this window');
    expect(onCloseThisWindow).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('keeps the single-window look without other windows', () => {
    renderModal();
    expect(container.textContent).not.toContain('other window');
    expect(container.textContent).not.toContain('Close this window');
    expect(container.textContent).toContain('Close (10s)');
  });
});
