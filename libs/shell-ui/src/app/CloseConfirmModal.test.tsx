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

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement;

/** Enter on whatever has the focus, as the browser sends it. */
const pressEnter = () => {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  act(() => void document.activeElement!.dispatchEvent(event));
  return event;
};

const renderModal = (runningCount = 0, onConfirm = vi.fn(), onCancel = vi.fn()) => {
  render(
    <CloseConfirmModal
      sessionCount={3}
      runningCount={runningCount}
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
    // The focus starts on Close, so Enter is that button's own click.
    expect(document.activeElement).toBe(button('Close'));
    // From the dialog's text it is the dialog's default.
    container.querySelector<HTMLElement>('[role="alertdialog"]')!.focus();
    pressEnter();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Enter on Cancel does not close the window', () => {
    const { onConfirm } = renderModal();
    button('Cancel').focus();
    expect(pressEnter().defaultPrevented).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('does not count down or close on its own while a process is running', () => {
    const { onConfirm } = renderModal(2);
    expect(container.textContent).toContain('2 sessions have a running process');
    expect(container.textContent).toContain('Running processes will be terminated.');
    expect(container.textContent).not.toContain('automatically');
    expect(button('Close').textContent).toBe('Close');
    act(() => vi.advanceTimersByTime(60_000));
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => button('Close').click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('is a named alertdialog that says what closes', () => {
    renderModal(1);
    const dialog = container.querySelector('[role="alertdialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)!.textContent).toBe('Close window?');
    const description = document.getElementById(dialog.getAttribute('aria-describedby')!)!.textContent;
    expect(description).toContain('3 open sessions');
    expect(description).toContain('1 session has a running process');
  });

  it('counts one session as one', () => {
    render(<CloseConfirmModal sessionCount={1} runningCount={0} onCancel={() => {}} onConfirm={() => {}} />);
    expect(container.textContent).toContain('1 open session');
    expect(container.textContent).not.toContain('1 open sessions');
    expect(container.textContent).toContain('All sessions are idle');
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
  const renderMulti = (runningCount = 0) => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onCloseThisWindow = vi.fn();
    render(
      <CloseConfirmModal
        sessionCount={3}
        runningCount={runningCount}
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

  it('waits for a choice while a process is running', () => {
    const { onConfirm, onCloseThisWindow } = renderMulti(1);
    expect(container.textContent).not.toContain('automatically');
    expect(container.textContent).toContain('Close all windows & save');
    expect(container.textContent).not.toContain('(10s)');
    act(() => vi.advanceTimersByTime(60_000));
    expect(onConfirm).not.toHaveBeenCalled();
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
