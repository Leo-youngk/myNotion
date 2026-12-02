/**
 * Pure Apple iOS 26 Liquid Glass gel-press spring physics.
 *
 * Models the tactile "jelly" signature of native iOS 26 / Notion controls:
 * 1. Outward swell on press (water-droplet compression, not inward shrink)
 * 2. Volume-preserving squash & stretch along drag direction (sx * sy === base^2)
 * 3. Tap impulse on quick taps (< 140ms) so fast clicks still visibly pop & rebound
 * 4. Crisp underdamped spring release with controlled overshoot (~0.96 -> 1.01 -> 1.0)
 */

export interface GelSpring {
  value: number;
  target: number;
  velocity: number;
  stiffness: number;
  damping: number;
}

export interface GelFeel {
  /** Pixels the longer side grows while pressed. */
  grow: number;
  /** Maximum directional stretch pixels during finger drag. */
  stretchPx: number;
  /** Maximum finger-follow pull in pixels. */
  pullPx: number;
  /** Minimum outward velocity impulse injected on a fast tap (< 140ms). */
  tapImpulse: number;
  /** Maximum scale cap so small icons never bloat excessively. */
  maxScale: number;
  press: readonly [stiffness: number, damping: number];
  release: readonly [stiffness: number, damping: number];
}

export const GEL_FEELS = {
  /** Liquid Glass buttons (bottom dock, header orbs, floating controls) */
  glassPointer: {
    grow: 6.5,
    stretchPx: 6,
    pullPx: 7,
    tapImpulse: 1.55,
    maxScale: 1.11,
    press: [520, 26],
    release: [360, 15.5],
  },
  glassTouch: {
    grow: 10.5,
    stretchPx: 8.5,
    pullPx: 9,
    tapImpulse: 1.9,
    maxScale: 1.14,
    press: [560, 25],
    release: [350, 14],
  },
  /** Subtle gel controls (top capsules, AI suggestion cards, segmented pills, action buttons) */
  subtlePointer: {
    grow: 4.5,
    stretchPx: 3.5,
    pullPx: 4,
    tapImpulse: 1.15,
    maxScale: 1.055,
    press: [540, 28],
    release: [400, 17.5],
  },
  subtleTouch: {
    grow: 7,
    stretchPx: 5,
    pullPx: 5.5,
    tapImpulse: 1.4,
    maxScale: 1.07,
    press: [560, 26],
    release: [390, 16],
  },
} as const satisfies Record<string, GelFeel>;

/** Closed-form exact damped harmonic oscillator step (unit mass), unconditionally stable for any dt. */
export function advanceSpring(s: GelSpring, dt: number): void {
  const x = s.value - s.target;
  const v = s.velocity;
  const half = s.damping / 2;
  const disc = half * half - s.stiffness;

  if (Math.abs(disc) < 1e-4) {
    const decay = Math.exp(-half * dt);
    const b = v + half * x;
    s.value = s.target + decay * (x + b * dt);
    s.velocity = decay * (v - half * b * dt);
  } else if (disc > 0) {
    const root = Math.sqrt(disc);
    const r1 = -half + root;
    const r2 = -half - root;
    const a = (v - r2 * x) / (r1 - r2);
    const b = x - a;
    s.value = s.target + a * Math.exp(r1 * dt) + b * Math.exp(r2 * dt);
    s.velocity = a * r1 * Math.exp(r1 * dt) + b * r2 * Math.exp(r2 * dt);
  } else {
    const omega = Math.sqrt(-disc);
    const decay = Math.exp(-half * dt);
    const cos = Math.cos(omega * dt);
    const sin = Math.sin(omega * dt);
    s.value = s.target + decay * (x * cos + ((v + half * x) / omega) * sin);
    s.velocity = decay * (v * cos - ((half * v + s.stiffness * x) / omega) * sin);
  }
}

export interface GelDeformationInput {
  width: number;
  height: number;
  dx: number;
  dy: number;
  feel: GelFeel;
}

/**
 * Computes volume-preserving target [scaleX, scaleY, translateX, translateY]
 * while a Liquid Glass element is pressed and optionally dragged.
 */
export function computeGelDeformation({
  width,
  height,
  dx,
  dy,
  feel,
}: GelDeformationInput): [sx: number, sy: number, tx: number, ty: number] {
  const safeW = Math.max(width, 20);
  const safeH = Math.max(height, 20);
  const rawBase = 1 + feel.grow / Math.max(safeW, safeH);
  const base = Math.min(feel.maxScale, rawBase);
  const aspect = safeW / safeH;

  const ndx = dx / aspect;
  const ndy = dy;
  const length = Math.hypot(ndx, ndy);
  if (length < 0.5) {
    return [base, base, 0, 0];
  }

  const nx = ndx / length;
  const ny = ndy / length;
  const rubber = 1 - 1 / (1 + length / safeH / (4.5 * aspect));
  const stretch = 1 + (feel.stretchPx / safeH) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny));
  const horizontal = Math.abs(nx) > Math.abs(ny);

  // Volume-preserving squash & stretch: (base * stretch) * (base / stretch) === base^2
  const sx = base * (horizontal ? stretch : 1 / stretch);
  const sy = base * (horizontal ? 1 / stretch : stretch);
  const tx = nx * feel.pullPx * rubber;
  const ty = ny * feel.pullPx * rubber;
  return [sx, sy, tx, ty];
}

/**
 * Computes the tap-release outward impulse velocity for quick taps (< 140ms)
 * so fast clicks still produce an unmistakable iOS 26 jelly swell-and-rebound.
 */
export function computeTapImpulseVelocity(
  currentScale: number,
  pressDurationMs: number,
  feel: GelFeel
): number {
  if (pressDurationMs > 160) return 0;
  // Faster tap -> stronger outward kick so the spring crests visibly before snapping back through 1.0
  const quickness = Math.max(0, Math.min(1, 1 - pressDurationMs / 160));
  const deficit = Math.max(0, 1.045 - currentScale);
  return feel.tapImpulse * (0.45 + 0.55 * quickness) * (1 + deficit * 8);
}

export interface RectBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Recovers an element's unscaled layout rect mathematically from its current
 * transformed getBoundingClientRect() and active center-origin [sx, sy, tx, ty] spring values.
 * Eliminates the forced synchronous layout (style clear -> measure -> restore) on pointerdown.
 */
export function deriveUnscaledRect(
  rect: RectBounds,
  sx: number,
  sy: number,
  tx: number,
  ty: number
): RectBounds {
  const safeSx = Math.max(0.25, Math.abs(sx) || 1);
  const safeSy = Math.max(0.25, Math.abs(sy) || 1);
  const width = rect.width / safeSx;
  const height = rect.height / safeSy;
  const cx = rect.left + rect.width / 2 - tx;
  const cy = rect.top + rect.height / 2 - ty;
  return {
    left: cx - width / 2,
    top: cy - height / 2,
    width,
    height,
  };
}
