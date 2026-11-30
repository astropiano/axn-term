import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Renders a long list a slice at a time: `limit` starts at `step` and grows
 * by `step` whenever the sentinel (placed after the last rendered row) comes
 * within `margin` px of the scroll container's edge. The data is all there —
 * only the DOM is grown on demand, so a 5,000-card lane opens instantly and
 * scrolls without a wall of nodes. `resetKey` (filter, sort) starts over.
 */
export function useIncremental(total: number, resetKey: string, step = 40, margin = 600) {
  const [limit, setLimit] = useState(step);
  const observer = useRef<IntersectionObserver | null>(null);

  useEffect(() => setLimit(step), [resetKey, step]);

  const sentinel = useCallback(
    (node: HTMLElement | null) => {
      observer.current?.disconnect();
      observer.current = null;
      if (!node || typeof IntersectionObserver === 'undefined') return;
      const root = scrollParent(node);
      observer.current = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) setLimit((l) => l + step);
        },
        { root, rootMargin: `${margin}px` },
      );
      observer.current.observe(node);
    },
    [step, margin],
  );

  useEffect(() => () => observer.current?.disconnect(), []);

  return { limit: Math.min(limit, total), more: limit < total, sentinel };
}

function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let el = node.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') return el;
  }
  return null;
}
