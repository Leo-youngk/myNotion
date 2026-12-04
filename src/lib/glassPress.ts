/**
 * Apple iOS 26 Liquid Glass jelly-press engine.
 *
 * One delegated pointer listener drives every `.notion-glass`, `.notion-glass-subtle`,
 * `.notion-glass-ring`, and `[data-glass-press]` control without touching React:
 * - Outward droplet swell while pressed + volume-preserving squash & stretch on drag
 * - Quick-tap velocity impulse so fast (< 160ms) clicks still pop & rebound like iOS 26 jelly
 * - Luminous finger-follow specular sheen via `--glass-x` / `--glass-y`
 * - Respects `prefers-reduced-motion: reduce` (keeps specular sheen, disables spatial bounce)
 */

import {
  advanceSpring,
  computeGelDeformation,
  computeTapImpulseVelocity,
  deriveUnscaledRect,
  GEL_FEELS,
  type GelFeel,
  type GelSpring,
  type RectBounds,
} from './gelPhysics';

const SELECTOR = '.notion-glass, .notion-glass-subtle, .notion-glass-ring, [data-glass-press]';
const SHEEN_SELECTOR = '.notion-glass, .notion-glass-subtle, .notion-glass-ring';

interface GlassState {
  el: HTMLElement;
  hasSheen: boolean;
  springs: [GelSpring, GelSpring, GelSpring, GelSpring]; // scaleX, scaleY, translateX, translateY
  pointerId: number | null;
  downTime: number;
  x0: number;
  y0: number;
  lastGlowX: number;
  lastGlowY: number;
  box: RectBounds | null;
  feel: GelFeel;
}

const states = new WeakMap<HTMLElement, GlassState>();
const moving = new Set<GlassState>();
let frame = 0;
let last = 0;

function paint(st: GlassState) {
  const [sx, sy, tx, ty] = st.springs.map((s) => s.value);
  st.el.style.scale = `${sx.toFixed(4)} ${sy.toFixed(4)}`;
  st.el.style.translate = `${tx.toFixed(2)}px ${ty.toFixed(2)}px`;
}

function settle(st: GlassState) {
  st.el.style.removeProperty('scale');
  st.el.style.removeProperty('translate');
}

function tick(time: number) {
  frame = 0;
  const dt = Math.min(0.05, Math.max(0, (time - last) / 1000));
  last = time;
  for (const st of moving) {
    if (!st.el.isConnected) {
      moving.delete(st);
      continue;
    }
    let done = true;
    for (const s of st.springs) {
      advanceSpring(s, dt);
      if (Math.abs(s.value - s.target) < 1e-4 && Math.abs(s.velocity) < 1e-3) {
        s.value = s.target;
        s.velocity = 0;
      } else {
        done = false;
      }
    }
    if (done) {
      moving.delete(st);
      if (st.pointerId === null) {
        settle(st);
      } else {
        paint(st);
      }
    } else {
      paint(st);
    }
  }
  if (moving.size) frame = requestAnimationFrame(tick);
}

let reduced = false;

function ensureLoop() {
  if (!frame) {
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
}

function aim(st: GlassState, targets: [number, number, number, number], [stiffness, damping]: readonly [number, number]) {
  if (reduced) return;
  for (let i = 0; i < 4; i++) {
    const s = st.springs[i];
    s.stiffness = stiffness;
    s.damping = damping;
    s.target = targets[i];
  }
  moving.add(st);
  ensureLoop();
}

function track(st: GlassState, clientX: number, clientY: number) {
  const box = st.box!;
  if (st.hasSheen && Math.hypot(clientX - st.lastGlowX, clientY - st.lastGlowY) >= 2) {
    st.lastGlowX = clientX;
    st.lastGlowY = clientY;
    const px = ((clientX - box.left) / Math.max(box.width, 1)) * 100;
    const py = ((clientY - box.top) / Math.max(box.height, 1)) * 100;
    st.el.style.setProperty('--glass-x', `${px.toFixed(1)}%`);
    st.el.style.setProperty('--glass-y', `${py.toFixed(1)}%`);
  }

  const target = computeGelDeformation({
    width: box.width,
    height: box.height,
    dx: clientX - st.x0,
    dy: clientY - st.y0,
    feel: st.feel,
  });
  aim(st, target, st.feel.press);
}

function stateFor(el: HTMLElement): GlassState {
  let st = states.get(el);
  if (!st) {
    const spring = (value: number): GelSpring => ({ value, target: value, velocity: 0, stiffness: 0, damping: 0 });
    st = {
      el,
      hasSheen: el.matches(SHEEN_SELECTOR),
      springs: [spring(1), spring(1), spring(0), spring(0)],
      pointerId: null,
      downTime: 0,
      x0: 0,
      y0: 0,
      lastGlowX: -9999,
      lastGlowY: -9999,
      box: null,
      feel: GEL_FEELS.glassPointer,
    };
    states.set(el, st);
  }
  return st;
}

function resolveFeel(el: HTMLElement, pointerType: string): GelFeel {
  const isTouch = pointerType !== 'mouse';
  const isSubtle = el.getAttribute('data-glass-press') === 'subtle';
  if (isSubtle) {
    return isTouch ? GEL_FEELS.subtleTouch : GEL_FEELS.subtlePointer;
  }
  return isTouch ? GEL_FEELS.glassTouch : GEL_FEELS.glassPointer;
}

let active: GlassState | null = null;

function release(cancelled = false) {
  const st = active;
  active = null;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onUp);
  if (!st) return;

  const elapsed = performance.now() - st.downTime;
  st.pointerId = null;
  delete st.el.dataset.pressed;

  if (!reduced) {
    const currentScale = (st.springs[0].value + st.springs[1].value) / 2;
    const impulse = cancelled ? 0 : computeTapImpulseVelocity(currentScale, elapsed, st.feel);
    if (impulse > 0) {
      // Inject outward droplet pop velocity so even a 40ms tap delivers signature jelly rebound
      st.springs[0].velocity = Math.max(st.springs[0].velocity, impulse);
      st.springs[1].velocity = Math.max(st.springs[1].velocity, impulse);
    }
    aim(st, [1, 1, 0, 0], st.feel.release);
  }
}

function onMove(e: PointerEvent) {
  if (active && e.pointerId === active.pointerId) {
    if (e.pointerType !== 'mouse' && Math.abs(e.clientY - active.y0) > 10 && active.el.closest('.notion-scroll')) {
      release(true);
      return;
    }
    track(active, e.clientX, e.clientY);
  }
}

function onUp(e: PointerEvent) {
  if (active && e.pointerId === active.pointerId) release(e.type === 'pointercancel');
}

function onDown(e: PointerEvent) {
  if (!e.isPrimary || e.button !== 0) return;
  const el = (e.target as Element | null)?.closest?.(SELECTOR) as HTMLElement | null;
  if (!el || el.hasAttribute('data-glass-static')) return;
  if (el.matches(':disabled, [aria-disabled="true"]')) return;
  if (active) release();

  const st = stateFor(el);
  st.pointerId = e.pointerId;
  st.downTime = performance.now();
  st.x0 = e.clientX;
  st.y0 = e.clientY;
  st.lastGlowX = -9999;
  st.lastGlowY = -9999;

  // Recover unscaled box mathematically from current transform springs (zero forced sync reflow)
  st.box = deriveUnscaledRect(
    el.getBoundingClientRect(),
    st.springs[0].value,
    st.springs[1].value,
    st.springs[2].value,
    st.springs[3].value
  );

  st.feel = resolveFeel(el, e.pointerType);
  el.dataset.pressed = '';
  active = st;

  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerup', onUp, { passive: true });
  window.addEventListener('pointercancel', onUp, { passive: true });
  track(st, e.clientX, e.clientY);
}

let installed = false;

export function installGlassPress(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  reduced = Boolean(mq?.matches);
  mq?.addEventListener?.('change', (e) => {
    release(true);
    reduced = e.matches;
    if (reduced) {
      moving.forEach(settle);
      moving.clear();
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
  });
  document.addEventListener('pointerdown', onDown, { capture: true, passive: true });
  window.addEventListener('blur', () => release(true));
}
