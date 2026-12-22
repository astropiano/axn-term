import { Component, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { currentOpacity, holdsTerminal, motionReady, play, prefersReducedMotion, settle } from './engine';
import { fadeGhost, makeGhost, pinGhost } from './ghost';
import { enterSurface, type SurfaceKind } from './surfaces';
import { DUR_1, DUR_2 } from './tokens';

const KEY = 'data-motion-key';
const FOLD = 'data-motion-fold';
const LIST = 'data-motion-list';

/** More rows than this change place at once. */
const MAX_MOVING = 80;
/** Longer lists are not even measured. */
const MAX_ITEMS = 1000;
const STAGGER = 0.01;
const STAGGERED = 6;

interface Item {
  el: HTMLElement;
  rect: DOMRect;
  size: { width: number; height: number };
  parent: Node | null;
  next: Node | null;
  /** Key of the closest item around this one. */
  within: string | null;
}
type Snapshot = Map<string, Item>;

interface Props extends HTMLAttributes<HTMLElement> {
  as?: 'div' | 'ul';
  /**
   * What the arrangement depends on: ids in order, plus which sections are
   * open. Only a change of this string is animated, so selecting, typing
   * and status updates stay instant, and nothing is measured for them.
   */
  arrangement: string;
  /**
   * A change of the arrangement that comes with a change of this takes
   * effect at once: the filter being typed, the sort order.
   */
  instantKey?: string;
  /** Where new items come from; tabs use `left`. */
  from?: 'above' | 'left';
  /** Plays when the list itself appears, e.g. `content` after a skeleton. */
  surface?: SurfaceKind;
  /** The container element, for owners that measure or scroll it. */
  elementRef?: RefObject<HTMLElement | null>;
  children?: ReactNode;
}

/**
 * A container (a plain `div`, or `as="ul"`) whose items slide to their new places when the
 * arrangement changes. Items carry `data-motion-key`; sections that open and
 * close carry `data-motion-key` and `data-motion-fold` and are uncovered
 * from the top. Items that leave fade in place, new ones fade in.
 *
 * Only transforms, opacity and clip-path are animated: the layout itself
 * changes once, before the motion starts.
 */
export class MotionList extends Component<Props> {
  private root: HTMLElement | null = null;
  private setRoot = (el: HTMLElement | null) => {
    this.root = el;
    if (this.props.elementRef) this.props.elementRef.current = el;
  };

  componentDidMount() {
    if (this.root && this.props.surface) enterSurface(this.root, this.props.surface);
  }

  getSnapshotBeforeUpdate(prev: Props): Snapshot | null {
    if (prev.arrangement === this.props.arrangement || prev.instantKey !== this.props.instantKey) return null;
    if (!motionReady() || !this.root) return null;
    return this.root.querySelectorAll(`[${KEY}]`).length > MAX_ITEMS ? null : measure(this.root);
  }

  componentDidUpdate(_prev: Props, _state: unknown, before: Snapshot | null) {
    if (before && this.root) rearrange(this.root, before, this.props.from ?? 'above');
  }

  render() {
    const { as: Tag = 'div', arrangement: _a, instantKey: _i, from: _f, elementRef: _e, surface: _s, ...rest } = this.props;
    return <Tag {...rest} ref={this.setRoot} data-motion-list="" />;
  }
}

function itemsOf(root: HTMLElement): Map<string, HTMLElement> {
  const items = new Map<string, HTMLElement>();
  for (const el of root.querySelectorAll<HTMLElement>(`[${KEY}]`)) {
    // A list inside this one looks after its own items.
    if (el.parentElement?.closest(`[${LIST}]`) === root) items.set(el.getAttribute(KEY)!, el);
  }
  return items;
}

function measure(root: HTMLElement): Snapshot {
  const snapshot: Snapshot = new Map();
  for (const [key, el] of itemsOf(root)) {
    snapshot.set(key, {
      el,
      rect: el.getBoundingClientRect(),
      size: { width: el.offsetWidth, height: el.offsetHeight },
      parent: el.parentNode,
      next: el.nextSibling,
      within: el.parentElement?.closest(`[${KEY}]`)?.getAttribute(KEY) ?? null,
    });
  }
  return snapshot;
}

function rearrange(root: HTMLElement, before: Snapshot, from: 'above' | 'left'): void {
  const after = itemsOf(root);
  const view = root.getBoundingClientRect();
  const visible = (r: DOMRect) =>
    r.bottom > view.top && r.top < view.bottom && r.right > view.left && r.left < view.right;

  // Rows still sliding continue from where they are on screen (`before` was
  // measured mid-motion); measure their new places at rest.
  for (const el of after.values()) settle(el);
  const rects = new Map([...after].map(([key, el]) => [key, el.getBoundingClientRect()]));

  const moves: (() => void)[] = [];
  const enters: HTMLElement[] = [];
  for (const [key, el] of after) {
    const to = rects.get(key)!;
    const fold = el.hasAttribute(FOLD);
    const was = before.get(key);
    if (was) {
      if (fold || holdsTerminal(el)) continue;
      const zoom = el.offsetWidth > 0 ? to.width / el.offsetWidth || 1 : 1;
      const x = (was.rect.left - to.left) / zoom;
      const y = (was.rect.top - to.top) / zoom;
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
      if (!visible(was.rect) && !visible(to)) continue;
      moves.push(() =>
        // From outside the list it would come out from under its edge.
        visible(was.rect)
          ? play(el, { from: { x, y }, to: { x: 0, y: 0 }, duration: DUR_2 })
          : play(el, { from: { opacity: 0 }, to: { opacity: currentOpacity(el) }, duration: DUR_2 }),
      );
      continue;
    }
    const outer = el.parentElement?.closest(`[${KEY}]`)?.getAttribute(KEY);
    // Content of a section that opens comes with it.
    if ((outer && !before.has(outer)) || !visible(to) || holdsTerminal(el)) continue;
    if (fold) unfold(el);
    else enters.push(el);
  }
  if (moves.length <= MAX_MOVING) for (const move of moves) move();
  enters.forEach((el, i) =>
    play(el, {
      from: { opacity: 0, ...(from === 'left' ? { x: -8 } : { y: -6 }) },
      to: { opacity: currentOpacity(el), ...(from === 'left' ? { x: 0 } : { y: 0 }) },
      duration: DUR_2,
      delay: Math.min(i, STAGGERED - 1) * STAGGER,
    }),
  );

  for (const [key, was] of before) {
    if (after.has(key) || !visible(was.rect)) continue;
    if (was.within && !after.has(was.within)) continue;
    if (!was.parent?.isConnected) continue;
    const ghost = makeGhost(was.el);
    if (!ghost) continue;
    was.parent.insertBefore(ghost, was.next?.parentNode === was.parent ? was.next : null);
    pinGhost(ghost, was.rect, was.size);
    if (was.el.hasAttribute(FOLD) && !prefersReducedMotion()) {
      ghost.style.clipPath = 'inset(0% 0% 0% 0%)';
      fadeGhost(ghost, { opacity: 0, clipPath: 'inset(0% 0% 100% 0%)' }, DUR_2);
    } else fadeGhost(ghost, { opacity: 0 }, DUR_1);
  }
}

export function unfold(el: HTMLElement): void {
  play(el, {
    from: { opacity: 0, clipPath: 'inset(0% 0% 100% 0%)' },
    to: { opacity: 1, clipPath: 'inset(0% 0% 0% 0%)' },
    duration: DUR_2,
  });
}
