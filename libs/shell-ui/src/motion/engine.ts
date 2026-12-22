import { DUR_1, easeOut } from './tokens';

type Gsap = typeof import('gsap').gsap;

/** What a motion may change. Nothing here causes layout. */
export interface Pose {
  x?: number | string;
  y?: number | string;
  scale?: number;
  opacity?: number;
  clipPath?: string;
}

interface Running {
  /** Jump to the end: drops the inline styles and runs `onEnd`. */
  settle: () => void;
}

/** Past this long after its planned end a motion is ended by a timer. */
const DEADLINE_MS = 150;
const STYLE_PROPS = ['transition', 'transform', 'translate', 'rotate', 'scale', 'opacity', 'clip-path', 'transform-origin'];

let gsap: Gsap | null = null;
let loading: Promise<void> | null = null;
const running = new Map<Element, Running>();

/**
 * Load GSAP. Everything in this module works without it: surfaces then
 * simply appear and disappear. The apps call `startMotion()` once, which
 * waits for the first paint and an idle moment.
 */
export function loadMotion(): Promise<void> {
  loading ??= import('gsap').then((m) => {
    gsap = m.gsap;
    // Wall-clock timing: on a busy machine a motion shows fewer frames, it
    // never takes longer.
    gsap.ticker.lagSmoothing(0);
    gsap.config({ nullTargetWarn: false });
    gsap.ticker.sleep();
    document.addEventListener('visibilitychange', onVisibility);
  });
  return loading;
}

export function startMotion(): void {
  const load = () => void loadMotion().catch(() => (loading = null));
  const idle = () =>
    typeof requestIdleCallback === 'function' ? requestIdleCallback(load, { timeout: 3000 }) : setTimeout(load, 500);
  requestAnimationFrame(() => setTimeout(idle, 0));
}

/** Back to "not loaded" — tests only. */
export function resetMotion(): void {
  settleAll();
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  gsap = null;
  loading = null;
}

function onVisibility() {
  if (document.hidden) settleAll();
}

/** Whether a motion started now would play. */
export function motionReady(): boolean {
  return gsap !== null && !document.hidden;
}

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Terminals never move: a transform on an ancestor of a live xterm breaks
 * its cell measurement and WebGL output.
 */
export function holdsTerminal(el: Element): boolean {
  return el.classList.contains('xterm') || el.querySelector('.xterm') !== null;
}

export function isMoving(el: Element): boolean {
  return running.has(el);
}

/** End the motion on `el`, leaving it in its resting place. */
export function settle(el: Element): void {
  running.get(el)?.settle();
}

export function settleAll(): void {
  for (const r of [...running.values()]) r.settle();
}

/**
 * Play one motion on `el`, from `from` (or where it is) to `to`. The end
 * always arrives — by completing, by `settle()`, by the window being hidden,
 * or by a timer when animation frames stop coming — and always leaves the
 * element without inline motion styles. A new motion on the same element
 * replaces the running one.
 *
 * Under `prefers-reduced-motion` only opacity changes, in 120 ms.
 */
export function play(
  el: HTMLElement | SVGElement,
  { from, to, duration, delay = 0, origin, onEnd }: {
    from?: Pose;
    to: Pose;
    duration: number;
    delay?: number;
    /** `transform-origin` while it plays. */
    origin?: string;
    onEnd?: () => void;
  },
): void {
  settle(el);
  const reduced = prefersReducedMotion();
  const start = reduced ? fadeOnly(from) : from;
  const end = reduced ? fadeOnly(to) : to;
  if (!gsap || document.hidden || !end || Object.keys(end).length === 0) {
    onEnd?.();
    return;
  }
  const g = gsap;
  const time = reduced ? DUR_1 : duration;
  const wait = reduced ? 0 : delay;
  // Inline values the component set itself come back afterwards.
  const own = STYLE_PROPS.map((p) => [p, el.style.getPropertyValue(p)] as const);

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    tween.kill();
    g.set(el, { clearProps: 'transform,opacity,clipPath' });
    for (const [p, value] of own) {
      if (value) el.style.setProperty(p, value);
      else el.style.removeProperty(p);
    }
    running.delete(el);
    onEnd?.();
    // GSAP keeps ticking for about two seconds after its last tween.
    if (running.size === 0) g.ticker.sleep();
  };
  // A CSS transition on the element would chase every frame.
  el.style.transition = 'none';
  if (origin && !reduced) el.style.transformOrigin = origin;
  const vars = { ...end, duration: time, delay: wait, ease: easeOut, overwrite: true, onComplete: finish };
  const tween = start ? g.fromTo(el, { ...start }, { ...vars, immediateRender: true }) : g.to(el, vars);
  const timer = setTimeout(finish, (time + wait) * 1000 + DEADLINE_MS);
  running.set(el, { settle: finish });
}

function fadeOnly(pose: Pose | undefined): Pose | undefined {
  if (!pose) return undefined;
  return pose.opacity === undefined ? undefined : { opacity: pose.opacity };
}

/** Settle whatever moves inside `el`, so nested motions do not add up. */
export function settleInside(el: Element): void {
  for (const other of [...running.keys()]) {
    if (other !== el && el.contains(other)) settle(other);
  }
}

/** Opacity right now, mid-motion included. */
export function currentOpacity(el: Element): number {
  const value = Number.parseFloat(getComputedStyle(el).opacity);
  return Number.isFinite(value) ? value : 1;
}
