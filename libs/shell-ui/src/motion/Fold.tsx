import { Component, type HTMLAttributes } from 'react';
import { holdsTerminal, isMoving, motionReady, play, prefersReducedMotion, settle } from './engine';
import { fadeGhost, makeGhost, pinGhost } from './ghost';
import { unfold } from './MotionList';
import { DUR_2 } from './tokens';

/** Followers further down than this many are off screen anyway. */
const MAX_FOLLOWERS = 60;

/** Followers a closing section has set off in the current update. */
const placed = new Set<HTMLElement>();

interface Before {
  rect: DOMRect;
  size: { width: number; height: number };
  ghost: HTMLElement | null;
  parent: Node | null;
  next: Node | null;
  followers: Map<HTMLElement, DOMRect>;
}

/**
 * A section that opens and closes: renders its `div` only while `open`. It is
 * uncovered from the top while everything below it slides down, and the
 * other way round. Playing starts with the second state, so a view that
 * mounts with open sections stays still.
 *
 * For sections that own their open state inside a scrolling page. When the
 * list knows which sections are open, `MotionList` does the same and more.
 */
export class Fold extends Component<HTMLAttributes<HTMLDivElement> & { open: boolean }> {
  private el: HTMLDivElement | null = null;
  private setEl = (el: HTMLDivElement | null) => {
    this.el = el;
  };

  getSnapshotBeforeUpdate(prev: { open: boolean }): Before | null {
    const el = this.el;
    if (!prev.open || this.props.open || !el || !motionReady()) return null;
    return {
      rect: el.getBoundingClientRect(),
      size: { width: el.offsetWidth, height: el.offsetHeight },
      ghost: makeGhost(el),
      parent: el.parentNode,
      next: el.nextSibling,
      followers: new Map(followersOf(el).map((f) => [f, f.getBoundingClientRect()])),
    };
  }

  componentDidUpdate(prev: { open: boolean }, _state: unknown, before: Before | null) {
    if (before) this.close(before);
    else if (!prev.open && this.props.open && this.el && motionReady()) this.unfold(this.el);
  }

  private unfold(el: HTMLElement) {
    if (holdsTerminal(el)) return;
    // Followers of a section that closed in this same update already slide
    // from where they were, this section's height included.
    const followers = followersOf(el).filter((f) => !placed.has(f));
    // Mid-slide, they go on from where they are on screen.
    const offsets = followers.map((f) => {
      if (!isMoving(f)) return 0;
      const was = f.getBoundingClientRect().top;
      settle(f);
      return was - f.getBoundingClientRect().top;
    });
    const open = followers.map((f) => f.getBoundingClientRect().top);
    // Where they were: the layout without this section, margins and gaps
    // around it included. Out of the flow it keeps its focus and scroll.
    const { position } = el.style;
    el.style.position = 'absolute';
    const shut = followers.map((f) => f.getBoundingClientRect().top);
    el.style.position = position;
    followers.forEach((f, i) => slide(f, offsets[i] + shut[i] - open[i]));
    unfold(el);
  }

  private close({ rect, size, ghost, parent, next, followers }: Before) {
    for (const f of followers.keys()) settle(f);
    const deltas = [...followers].map(([f, was]) => [f, was.top - f.getBoundingClientRect().top] as const);
    for (const [f, y] of deltas) {
      slide(f, y);
      placed.add(f);
    }
    queueMicrotask(() => placed.clear());
    if (!ghost || !parent?.isConnected) return;
    parent.insertBefore(ghost, next?.parentNode === parent ? next : null);
    pinGhost(ghost, rect, size);
    if (prefersReducedMotion()) return fadeGhost(ghost, { opacity: 0 });
    ghost.style.clipPath = 'inset(0% 0% 0% 0%)';
    fadeGhost(ghost, { opacity: 0, clipPath: 'inset(0% 0% 100% 0%)' }, DUR_2);
  }

  render() {
    const { open, ...div } = this.props;
    return open ? <div {...div} ref={this.setEl} /> : null;
  }
}

function slide(el: HTMLElement, visualY: number) {
  const zoom = el.offsetWidth > 0 ? el.getBoundingClientRect().width / el.offsetWidth || 1 : 1;
  const y = visualY / zoom;
  if (Math.abs(y) < 0.5 || holdsTerminal(el)) return;
  play(el, { from: { y }, to: { y: 0 }, duration: DUR_2 });
}

/** Everything below `el` on its page, up to the nearest scrolling ancestor. */
function followersOf(el: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  const bottom = window.innerHeight;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node !== el && stopsAt(node)) break;
    for (let sib = node.nextElementSibling; sib && out.length < MAX_FOLLOWERS; sib = sib.nextElementSibling) {
      if (!(sib instanceof HTMLElement) || !sib.offsetParent) continue;
      if (sib.getBoundingClientRect().top > bottom) break;
      out.push(sib);
    }
  }
  return out;
}

function stopsAt(node: HTMLElement): boolean {
  const style = getComputedStyle(node);
  return /auto|scroll|hidden|clip/.test(style.overflowY) || ['fixed', 'absolute'].includes(style.position);
}
