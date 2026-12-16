// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusChip } from './StatusChip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('StatusChip', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  const mount = (node: React.ReactNode): HTMLDivElement => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<>{node}</>));
    return host;
  };

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = null;
    root = null;
  });

  // A chip is fixed 16px high: its content must never wrap onto a second
  // line (a space in e.g. the git indicators '~ ?1' wrapped below the
  // border) — it clips inside the border instead.
  it('never wraps or spills its content', () => {
    const h = mount(<StatusChip color="yellow">~ ?1</StatusChip>);
    const chip = h.querySelector('.axn-chip')!;
    expect(chip.className).toContain('whitespace-nowrap');
    expect(chip.className).toContain('overflow-hidden');
  });

  it('renders as a link when it has an href', () => {
    const h = mount(
      <StatusChip color="violet" href="https://example.com">
        #62 merged+
      </StatusChip>,
    );
    const chip = h.querySelector<HTMLAnchorElement>('a.axn-chip')!;
    expect(chip.href).toBe('https://example.com/');
    expect(chip.textContent).toBe('#62 merged+');
  });
});
