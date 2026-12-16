// JS-side Material 3 motion tokens, mirroring the --ease-* / --duration-*
// custom properties in src/app.css (:root). Use these instead of hard-coding
// milliseconds and curves in components, canvas code and Svelte transitions.
// https://m3.material.io/styles/motion/easing-and-duration/tokens-specs

export type Bezier = readonly [number, number, number, number];

/** cubic-bezier control points (x1, y1, x2, y2). */
export const EASE = {
  /** Big, expressive moves (slow start, fast middle, long settle). */
  emphasized: [0.2, 0, 0, 1],
  /** Things entering / being revealed. */
  emphasizedDecelerate: [0.05, 0.7, 0.1, 1],
  /** Things leaving the screen. */
  emphasizedAccelerate: [0.3, 0, 0.8, 0.15],
  /** Small utility moves. */
  standard: [0.2, 0, 0, 1],
  standardDecelerate: [0, 0, 0, 1],
  standardAccelerate: [0.3, 0, 1, 1],
} as const satisfies Record<string, Bezier>;

/** Durations in ms. */
export const DURATION = {
  short4: 200,
  medium2: 300,
  medium4: 400,
  long2: 500,
  long4: 600,
  extraLong1: 700,
  extraLong4: 1000,
} as const;

/**
 * CSS-style cubic-bezier evaluated at progress x (0–1): bisection on the x
 * curve, then evaluate y. (ParticleMap's GLSL bezierEase() mirrors this.)
 */
export function cubicBezier([x1, y1, x2, y2]: Bezier, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bez = (a: number, b: number, t: number) =>
    3 * a * (1 - t) * (1 - t) * t + 3 * b * (1 - t) * t * t + t * t * t;
  let lo = 0;
  let hi = 1;
  let t = x;
  for (let i = 0; i < 16; i++) {
    t = (lo + hi) / 2;
    if (bez(x1, x2, t) < x) lo = t;
    else hi = t;
  }
  return bez(y1, y2, t);
}

/** An easing function for Svelte transitions (`easing: ease(EASE.standard)`). */
export const ease = (curve: Bezier) => (t: number) => cubicBezier(curve, t);
