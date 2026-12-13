/**
 * Concentric-ring "sunburst" layout for map-style plugin views: nodes with a
 * `value` share the full circle on ring 0, every node's children split that
 * node's slice across the next ring. Pure geometry — no React, no backend;
 * the map components render the returned angles as arcs or dots.
 * (Same layout the RAM view's map uses; generic here so every plugin shares
 * the one implementation.)
 */

export interface SunburstNode {
  id: string;
  label: string;
  /** Weight of the node's slice — its children split it further. */
  value: number;
  /** Index picking the arc hue (e.g. repo or session index; -1 = grey). */
  hue: number;
  children: SunburstNode[];
}

export interface SunburstArc<T extends SunburstNode = SunburstNode> {
  node: T;
  depth: number;
  /** Radians, 0 = 12 o'clock, clockwise — the node's true share. */
  a0: number;
  a1: number;
  /** Too narrow for a label: drawn (at least `MIN_DRAWN`), explained on hover or click only. */
  tiny: boolean;
}

/** Arcs narrower than this (radians, ~0.6°) get no text. */
export const MIN_ARC = 0.01;
/** Every arc is drawn at least this wide (~1.4°), so even a sliver can be hovered and tapped. */
export const MIN_DRAWN = 0.025;

/** A node's colour on the map — `hue` picks a colour per top-level group, -1 is grey. */
export function hueColor(hue: number, depth = 0, dark = false): string {
  if (hue < 0) return `hsl(215 8% ${50 + depth * 8}%)`;
  const h = (hue * 47 + 205) % 360;
  return `hsl(${h} ${dark ? 62 : 52}% ${(dark ? 36 : 56) + depth * 7}%)`;
}

/** The angles an arc is drawn with: its own, widened around its centre to `MIN_DRAWN` when narrower. */
export function drawnAngles(a: Pick<SunburstArc, 'a0' | 'a1'>): [number, number] {
  const span = a.a1 - a.a0;
  if (span >= MIN_DRAWN) return [a.a0, a.a1];
  const mid = (a.a0 + a.a1) / 2;
  return [mid - MIN_DRAWN / 2, mid + MIN_DRAWN / 2];
}

/**
 * Lay out `nodes` as concentric rings: ring `depth` 0 shares the full circle
 * by value, every node's children share that node's slice. At most `rings`
 * rings deep. Every node with a positive value gets an arc; the narrow ones
 * are flagged `tiny` (no label) rather than left out.
 */
export function layoutSunburst<T extends SunburstNode>(nodes: T[], rings: number): { arcs: SunburstArc<T>[] } {
  const arcs: SunburstArc<T>[] = [];
  const place = (list: T[], depth: number, from: number, to: number) => {
    const total = list.reduce((n, x) => n + x.value, 0);
    if (total <= 0) return;
    let a = from;
    for (const node of [...list].sort((x, y) => y.value - x.value)) {
      if (node.value <= 0) continue;
      const span = ((to - from) * node.value) / total;
      arcs.push({ node, depth, a0: a, a1: a + span, tiny: span < MIN_ARC });
      if (depth + 1 < rings && node.children.length > 0) place(node.children as T[], depth + 1, a, a + span);
      a += span;
    }
  };
  place(nodes, 0, 0, Math.PI * 2);
  return { arcs };
}

/** SVG path of the ring segment between radii `r0`..`r1` and angles `a0`..`a1`, centred on (cx, cy). */
export function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const pt = (r: number, a: number) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  // a full circle needs two half arcs
  if (a1 - a0 >= Math.PI * 2 - 1e-6) {
    const mid = a0 + Math.PI;
    return `${arcPath(cx, cy, r0, r1, a0, mid)} ${arcPath(cx, cy, r0, r1, mid, a1)}`;
  }
  return `M ${pt(r1, a0)} A ${r1} ${r1} 0 ${large} 1 ${pt(r1, a1)} L ${pt(r0, a1)} A ${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)} Z`;
}

/**
 * Centre line of a ring segment at radius `r`, for text to follow. Clockwise
 * from `a0` to `a1`; `reverse` runs it counter-clockwise (from `a1` back to
 * `a0`) so text on the lower half of the circle reads left to right.
 */
export function arcLine(cx: number, cy: number, r: number, a0: number, a1: number, reverse = false): string {
  const pt = (a: number) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return reverse ? `M ${pt(a1)} A ${r} ${r} 0 ${large} 0 ${pt(a0)}` : `M ${pt(a0)} A ${r} ${r} 0 ${large} 1 ${pt(a1)}`;
}

/** Point on the circle of radius `r` at angle `a` (0 = 12 o'clock, clockwise), centred on (cx, cy). */
export function arcPoint(cx: number, cy: number, r: number, a: number): { x: number; y: number } {
  return { x: cx + r * Math.sin(a), y: cy - r * Math.cos(a) };
}

/** Whether text at angle `a` (0 = 12 o'clock, clockwise) would read upside down if it ran clockwise. */
export const onLowerHalf = (a: number) => a > Math.PI / 2 && a < (3 * Math.PI) / 2;
