import { useCallback, useLayoutEffect, useRef, type RefCallback } from 'react';
import { currentOpacity, holdsTerminal, isMoving, motionReady, play, settle, settleInside, type Pose } from './engine';
import { makeGhost, pinGhost, readScroll } from './ghost';
import { DUR_1, DUR_2 } from './tokens';

/** How a surface appears and leaves. */
interface Pattern {
  enter: (el: HTMLElement, from: { opacity: number }) => void;
  /** Where the ghost goes; `null` when it leaves at once. */
  leave: ((ghost: HTMLElement) => Pose) | null;
  /**
   * Only one of these shows at a time: a new one takes over the opacity of
   * the one still fading out, so quick reopening never flickers.
   */
  single?: boolean;
  /** The next one replaces a visible one without playing (tooltips). */
  handover?: boolean;
}

/** The first child of a dialog's backdrop is its panel. */
const panelOf = (backdrop: HTMLElement) =>
  backdrop.firstElementChild instanceof HTMLElement ? backdrop.firstElementChild : null;

const isPhone = () => typeof matchMedia === 'function' && !matchMedia('(min-width: 40rem)').matches;
/** Children of new content that play; more are below the fold. */
const ARRIVING = 40;
const DRAWER_SHUT: Pose = { x: '-100%', clipPath: 'inset(0px -40px 0px 100%)' };
const DRAWER_OPEN: Pose = { x: '0%', clipPath: 'inset(0px -40px 0px 0%)' };

const patterns = {
  /** A dimmed backdrop with the panel as its first child. */
  dialog: {
    single: true,
    enter: (el, { opacity }) => {
      const panel = panelOf(el);
      if (opacity < 1) play(el, { from: { opacity }, to: { opacity: 1 }, duration: DUR_1 });
      if (panel) {
        play(panel, { from: { opacity: 0, y: 8, scale: 0.98 }, to: { opacity: 1, y: 0, scale: 1 }, duration: DUR_2 });
      }
    },
    leave: (ghost) => {
      const panel = panelOf(ghost);
      if (panel) play(panel, { to: { y: 4 }, duration: DUR_1 });
      return { opacity: 0 };
    },
  },
  /** Something in the flow of a page that takes its room at once: banners. */
  notice: {
    enter: (el) => play(el, { from: { opacity: 0, y: -6 }, to: { opacity: 1, y: 0 }, duration: DUR_2 }),
    leave: () => ({ opacity: 0, y: -4 }),
  },
  /** The session list: beside the content, or a drawer over it on phones. */
  sidePanel: {
    single: true,
    enter: (el) =>
      isPhone()
        ? play(el, { from: { ...DRAWER_SHUT, opacity: 0.6 }, to: { ...DRAWER_OPEN, opacity: 1 }, duration: DUR_2 })
        : play(el, { from: { opacity: 0, x: -16 }, to: { opacity: 1, x: 0 }, duration: DUR_2 }),
    leave: (ghost) => {
      if (!isPhone()) return { opacity: 0, x: -16 };
      if (!ghost.style.clipPath) ghost.style.clipPath = String(DRAWER_OPEN.clipPath);
      return { ...DRAWER_SHUT, opacity: 0.6 };
    },
  },
  /** A pane at the right edge: the tracker's detail. */
  rightPane: {
    single: true,
    enter: (el) => play(el, { from: { opacity: 0, x: 16 }, to: { opacity: 1, x: 0 }, duration: DUR_2 }),
    leave: () => ({ opacity: 0, x: 16 }),
  },
  /** The dimmed area behind a drawer, and other plain fades. */
  fade: {
    enter: (el, { opacity }) => play(el, { from: { opacity }, to: { opacity: 1 }, duration: DUR_1 }),
    leave: () => ({ opacity: 0 }),
  },
  /** Menus, popovers, cards: grow out of the corner at the click. */
  menu: {
    single: true,
    enter: (el, { opacity }) => popIn(el, opacity, '0 0'),
    leave: () => ({ opacity: 0 }),
  },
  /** Cards shown on hover: as menus, but several can overlap. */
  popover: {
    enter: (el, { opacity }) => popIn(el, opacity, '50% 0'),
    leave: () => ({ opacity: 0 }),
  },
  tooltip: {
    single: true,
    handover: true,
    enter: (el, { opacity }) => play(el, { from: { opacity, x: -3 }, to: { opacity: 1, x: 0 }, duration: DUR_1 }),
    leave: () => ({ opacity: 0 }),
  },
  /** A count or a dot that comes up on a button. Leaving is instant. */
  badge: {
    enter: (el) => play(el, { from: { opacity: 0, scale: 0.8 }, to: { opacity: 1, scale: 1 }, duration: DUR_2 }),
    leave: null,
  },
  /**
   * What replaces a loading state: its children play in, the first six one
   * shortly after another. Leaving is instant.
   */
  content: {
    enter: (el) => {
      [...el.children].slice(0, ARRIVING).forEach((child, i) => {
        if (!(child instanceof HTMLElement) || holdsTerminal(child)) return;
        play(child, {
          from: { opacity: 0, y: 6 },
          to: { opacity: currentOpacity(child), y: 0 },
          duration: DUR_2,
          delay: Math.min(i, 5) * 0.01,
        });
      });
    },
    leave: null,
  },
  /** A page or an empty state taking the content area. Leaving is instant. */
  page: {
    enter: (el) => play(el, { from: { opacity: 0, y: 6 }, to: { opacity: 1, y: 0 }, duration: DUR_2 }),
    leave: null,
  },
} satisfies Record<string, Pattern>;

export type SurfaceKind = keyof typeof patterns;

function popIn(el: HTMLElement, opacity: number, origin: string) {
  play(el, { from: { opacity, scale: 0.96 }, to: { opacity: 1, scale: 1 }, duration: DUR_1, origin });
}

/** Ghosts on screen, and elements whose removal has not reached the DOM yet. */
const fading = new Map<SurfaceKind, Set<HTMLElement>>();
const leaving = new Map<SurfaceKind, Set<{ el: HTMLElement; opacity: number; cancelled: boolean }>>();

function bucket<T>(map: Map<SurfaceKind, Set<T>>, kind: SurfaceKind): Set<T> {
  let set = map.get(kind);
  if (!set) map.set(kind, (set = new Set()));
  return set;
}

/** Remove what still fades of `kind`; returns the highest opacity it had. */
function takeOver(kind: SurfaceKind): number {
  let opacity = 0;
  for (const ghost of [...bucket(fading, kind)]) {
    opacity = Math.max(opacity, currentOpacity(ghost));
    settle(ghost);
  }
  for (const item of bucket(leaving, kind)) {
    item.cancelled = true;
    opacity = Math.max(opacity, item.opacity);
  }
  return opacity;
}

/** Play a surface in. For elements that are placed first; others use `surfaceRef`. */
export function enterSurface(el: HTMLElement, kind: SurfaceKind, origin?: string): void {
  if (!motionReady() || holdsTerminal(el)) return;
  const pattern: Pattern = patterns[kind];
  // React StrictMode detaches and reattaches refs of an element that stays.
  for (const item of bucket(leaving, kind)) if (item.el === el) return void (item.cancelled = true);
  const opacity = pattern.single ? takeOver(kind) : 0;
  if (pattern.handover && opacity > 0) return;
  // One motion per surface: the page brings its content along.
  settleInside(el);
  if (hasMovingAncestor(el)) return;
  if (origin && kind === 'menu') popIn(el, opacity, origin);
  else pattern.enter(el, { opacity });
}

function hasMovingAncestor(el: Element): boolean {
  for (let p = el.parentElement; p; p = p.parentElement) if (isMoving(p)) return true;
  return false;
}

/** Play a surface out. Call while it is still in the document. */
export function leaveSurface(el: HTMLElement, kind: SurfaceKind): void {
  const { leave }: Pattern = patterns[kind];
  if (!leave || !motionReady() || !el.isConnected) return;
  const ghost = makeGhost(el);
  if (!ghost) return;
  const parent = el.parentNode;
  const next = el.nextSibling;
  const inFlow = !['fixed', 'absolute'].includes(getComputedStyle(el).position);
  const rect = el.getBoundingClientRect();
  const size = { width: el.offsetWidth, height: el.offsetHeight };
  const restoreScroll = readScroll(el);
  const item = { el, opacity: currentOpacity(el), cancelled: false };
  bucket(leaving, kind).add(item);
  // React removes the element later in this commit. Only its own removal
  // plays: when a whole view goes, or the element stays (StrictMode), no
  // ghost belongs on screen.
  queueMicrotask(() => {
    bucket(leaving, kind).delete(item);
    if (item.cancelled || el.parentNode || !parent?.isConnected || !motionReady()) return;
    parent.insertBefore(ghost, next?.parentNode === parent ? next : null);
    if (inFlow) {
      pinGhost(ghost, rect, size);
      // Over what took its place.
      ghost.style.zIndex ||= '1';
    }
    restoreScroll(ghost);
    const set = bucket(fading, kind);
    set.add(ghost);
    play(ghost, {
      to: leave(ghost),
      duration: DUR_1,
      onEnd: () => {
        ghost.remove();
        set.delete(ghost);
      },
    });
  });
}

const refs = new Map<SurfaceKind, RefCallback<HTMLElement>>();

/**
 * `ref={surfaceRef('dialog')}` — the element plays in when it mounts and
 * leaves a fading ghost when it unmounts. The callback is stable per kind.
 */
export function surfaceRef(kind: SurfaceKind): RefCallback<HTMLElement> {
  let ref = refs.get(kind);
  if (!ref) {
    ref = (el) => {
      if (!el) return;
      enterSurface(el, kind);
      return () => leaveSurface(el, kind);
    };
    refs.set(kind, ref);
  }
  return ref;
}

/**
 * For surfaces measured before they are shown: plays `ref.current` in once
 * `placed` is true, and out when the component unmounts.
 */
export function useSurface(
  ref: { readonly current: HTMLElement | null },
  kind: SurfaceKind,
  placed: boolean,
  origin?: string,
): void {
  const originRef = useRef(origin);
  originRef.current = origin;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!placed || !el) return;
    enterSurface(el, kind, originRef.current);
    return () => leaveSurface(el, kind);
  }, [ref, kind, placed]);
}

/**
 * Plays the element in as a page whenever `view` changes, including on
 * mount; `null` means "nothing to play" (a terminal is showing).
 */
export function usePageEnter(view: string | null): RefCallback<HTMLElement> {
  const el = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (view !== null && el.current) enterSurface(el.current, 'page');
  }, [view]);
  return useCallback((node: HTMLElement | null) => {
    el.current = node;
  }, []);
}

/**
 * A single small pop when `value` changes to something while the element is
 * on screen — a status that turns, a flag that is raised. `null` and `false`
 * mean "nothing to announce". Never on first render, so a list that opens
 * does not twinkle.
 */
export function usePop<T extends HTMLElement | SVGElement>(value: unknown): RefCallback<T> {
  const el = useRef<T | null>(null);
  const last = useRef(value);
  useLayoutEffect(() => {
    if (Object.is(last.current, value)) return;
    last.current = value;
    const node = el.current;
    if (value == null || value === false || !node || !motionReady() || hasMovingAncestor(node)) return;
    play(node, { from: { opacity: 0, scale: 0.8 }, to: { opacity: 1, scale: 1 }, duration: DUR_2 });
  }, [value]);
  return useCallback((node: T | null) => {
    el.current = node;
  }, []);
}

const markers = new Map<string, DOMRect>();

/**
 * One marker shared by several items (the rail's "this is open" mark): the
 * item that gets it plays it over from the item that lost it in the same
 * update, or fades it in when none did.
 */
export function markerRef(group: string): RefCallback<HTMLElement> {
  let ref = markerRefs.get(group);
  if (!ref) {
    ref = (el) => {
      if (!el) return;
      const from = markers.get(group);
      if (from && motionReady()) {
        const to = el.getBoundingClientRect();
        const zoom = el.offsetWidth > 0 ? to.width / el.offsetWidth || 1 : 1;
        const x = (from.left - to.left) / zoom;
        const y = (from.top - to.top) / zoom;
        if (x || y) play(el, { from: { x, y }, to: { x: 0, y: 0 }, duration: DUR_2 });
      } else if (motionReady() && !hasMovingAncestor(el)) {
        play(el, { from: { opacity: 0 }, to: { opacity: 1 }, duration: DUR_1 });
      }
      return () => {
        if (!motionReady() || !el.isConnected) return;
        markers.set(group, el.getBoundingClientRect());
        queueMicrotask(() => markers.delete(group));
      };
    };
    markerRefs.set(group, ref);
  }
  return ref;
}
const markerRefs = new Map<string, RefCallback<HTMLElement>>();
