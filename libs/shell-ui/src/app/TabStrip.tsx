import { Children, isValidElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent } from 'react';
import { isContextMenuKey, menuPositionAt } from '../useContextMenuTrigger';
import { MotionList } from '../motion';
import { useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * What makes a button a tab of the strip: its role, whether it is the one
 * showing, and one tab stop for the whole strip (the showing tab's).
 */
export function tabProps(selected: boolean) {
  return { role: 'tab', 'aria-selected': selected, tabIndex: selected ? 0 : -1 } as const;
}

/**
 * Keys on a focused tab. Left/Right (wrapping) and Home/End move focus
 * without switching — Enter/Space switch, as a click does. Delete presses
 * the tab's close button (`data-tab-close`, inside the tab's `data-tab-id`
 * element); Shift+F10 / the Menu key is the keyboard's right-click: the same
 * `contextmenu` event, at the tab.
 */
function onTabKeyDown(e: KeyboardEvent<HTMLElement>) {
  const tab = e.target as HTMLElement;
  if (tab.getAttribute?.('role') !== 'tab') return;
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')].filter(
    (el) => !el.closest('[data-motion-ghost]'),
  );
  const at = tabs.indexOf(tab);
  const item = tab.closest<HTMLElement>('[data-tab-id]') ?? tab;
  if (isContextMenuKey(e)) {
    const { x, y } = menuPositionAt(item);
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  } else if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  else if (e.key === 'ArrowRight') tabs[(at + 1) % tabs.length]?.focus();
  else if (e.key === 'ArrowLeft') tabs[(at - 1 + tabs.length) % tabs.length]?.focus();
  else if (e.key === 'Home') tabs[0]?.focus();
  else if (e.key === 'End') tabs[tabs.length - 1]?.focus();
  else if (e.key === 'Delete') {
    const close = item.querySelector<HTMLElement>('[data-tab-close]');
    if (!close) return;
    // The tab goes away: focus waits on its neighbour.
    (tabs[at + 1] ?? tabs[at - 1])?.focus();
    close.click();
  } else return;
  e.preventDefault();
}

/**
 * The 40px strip every tab row sits in. Tabs that do not fit scroll
 * horizontally behind chevron buttons and the mouse wheel; the native
 * scrollbar is hidden because the strip doubles as the window's drag
 * region, so grabbing a scrollbar there would move the window instead.
 * Children carrying `data-tab-id === activeTab` are scrolled into view;
 * those with a `data-motion-key` slide when tabs open, close or change
 * places, except when `tabSet` changes with them. The scroller is the
 * `tablist`; tabs spread `tabProps` and get their keys from `onTabKeyDown`.
 * The bottom divider is an inset shadow: a real border shrinks the content
 * box and a full-height tab would then overflow vertically.
 */
export function TabStrip({
  activeTab,
  tabSet,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { activeTab: string; tabSet?: string }) {
  const { t } = useLingui();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 0;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  // Tabs come and go without the scroller resizing — re-measure every render.
  useLayoutEffect(measure);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  const overflowing = edges.left || edges.right;

  // Re-run once the arrows appear: they narrow the scroller after the first pass.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const tab = Array.from(el.children).find(
      (c): c is HTMLElement => c instanceof HTMLElement && c.dataset.tabId === activeTab,
    );
    tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, overflowing]);

  const step = (dir: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = tabStartScroll(el, dir);
    if (left !== undefined) el.scrollTo({ left, behavior: 'smooth' });
  };

  const arrowClass =
    'flex h-7 w-6 shrink-0 items-center justify-center self-center rounded-[var(--radius-md)] text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:opacity-30';

  return (
    <div
      {...rest}
      className="flex h-10 shrink-0 items-center shadow-[inset_0_-1px_0_var(--hairline)]"
      data-tauri-drag-region
    >
      {overflowing && (
        <button
          type="button"
          onClick={() => step(-1)}
          disabled={!edges.left}
          aria-label={t`Scroll tabs left`}
          className={`ml-1 ${arrowClass}`}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      )}
      <MotionList
        elementRef={scrollerRef}
        from="left"
        instantKey={tabSet}
        arrangement={Children.toArray(children)
          .map((c) => (isValidElement(c) ? c.key : ''))
          .join(' ')}
        role="tablist"
        aria-label={t`Tabs`}
        onKeyDown={onTabKeyDown}
        onScroll={measure}
        onWheel={(e) => {
          if (e.deltaX === 0 && e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY;
        }}
        style={{ maskImage: edgeFade(edges.left, edges.right) }}
        className="relative flex h-full min-w-0 flex-1 snap-x snap-mandatory scroll-px-2 items-center gap-1 overflow-x-auto overflow-y-hidden px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:snap-start"
        data-tauri-drag-region
      >
        {children}
      </MotionList>
      {overflowing && (
        <button
          type="button"
          onClick={() => step(1)}
          disabled={!edges.right}
          aria-label={t`Scroll tabs right`}
          className={`mr-1 ${arrowClass}`}
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

const PAD = 8;

function edgeFade(left: boolean, right: boolean): string | undefined {
  if (!left && !right) return undefined;
  return `linear-gradient(to right, ${left ? 'transparent' : '#000'}, #000 ${left ? 20 : 0}px, #000 calc(100% - ${right ? 20 : 0}px), ${right ? 'transparent' : '#000'})`;
}

/**
 * Scroll offset that moves the strip by one tab and leaves a tab's start
 * on the left edge: backwards to the tab cut off on the left, forwards so
 * the first tab cut off on the right fits completely.
 */
export function tabStartScroll(el: HTMLElement, dir: -1 | 1): number | undefined {
  const starts = Array.from(el.children)
    .filter((c): c is HTMLElement => c instanceof HTMLElement)
    .map((c) => ({ start: c.offsetLeft - PAD, end: c.offsetLeft + c.offsetWidth + PAD }));
  const view = el.scrollLeft;
  if (dir < 0) {
    const prev = starts.filter((t) => t.start < view - 1).pop();
    return prev ? Math.max(0, prev.start) : undefined;
  }
  const next = starts.find((t) => t.end > view + el.clientWidth + 1);
  if (!next) return undefined;
  const need = next.end - el.clientWidth;
  const snapped = starts.find((t) => t.start >= need - 1)?.start ?? need;
  return Math.min(snapped, el.scrollWidth - el.clientWidth);
}
