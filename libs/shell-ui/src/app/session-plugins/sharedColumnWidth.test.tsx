// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSharedActionColumnWidth } from './MrActionColumn';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// No layout in happy-dom: a column's natural width is its data-nat attribute.
const natural = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return Number((this as HTMLElement).dataset.nat ?? 0);
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  if (natural) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', natural);
});

function List({ widths }: { widths: number[] }) {
  const ref = useSharedActionColumnWidth<HTMLDivElement>();
  return (
    <div ref={ref} data-testid="list">
      {widths.map((w, i) => (
        <span key={i} data-mr-action-column="" data-nat={w} />
      ))}
    </div>
  );
}

const varOf = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('[data-testid="list"]')!.style.getPropertyValue('--mr-action-col-w');

it('sets the widest column’s width for the whole list, and follows later changes', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<List widths={[80, 120, 100]} />));
  expect(varOf(host)).toBe('120px');

  // a longer button arrives later (the workflow buttons load async)
  await act(async () => root.render(<List widths={[80, 120, 100, 150]} />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(varOf(host)).toBe('150px');
  act(() => root.unmount());
});

it('sets nothing when there are no columns', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<List widths={[]} />));
  expect(varOf(host)).toBe('');
  act(() => root.unmount());
});
