/**
 * The motion tokens, for GSAP. `styles.css` owns the values (`--dur-1`,
 * `--dur-2`, `--ease-out`) and CSS transitions use them directly; these are
 * the same numbers in seconds, and `motion.test.tsx` fails when the two
 * differ.
 */
export const DUR_1 = 0.12;
export const DUR_2 = 0.2;
export const EASE_OUT = [0.2, 0.7, 0.2, 1] as const;

/** A CSS `cubic-bezier()` as an easing function (GSAP's own needs a plugin). */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const at = (a: number, b: number, t: number) =>
    ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    // x(t) is monotonic for valid control points: bisect for t.
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 20; i++) {
      if (at(x1, x2, t) < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return at(y1, y2, t);
  };
}

export const easeOut = cubicBezier(...EASE_OUT);
