/**
 * Press physics for Liquid Glass controls, ported from glisse (github.com/0kzh/glisse,
 * src/internal/press.ts + spring.ts, MIT licence).
 *
 * A pressed piece of glass grows (a finger: its longer side ~15px bigger, a mouse: 6px), stretches
 * along the direction the pointer is dragged while squashing across it, follows the pointer a few
 * px, and on release springs back with an underdamped spring that overshoots rest slightly.
 * The light under the finger is the element's `::after`, positioned through --glass-x / --glass-y.
 *
 * One delegated listener drives every `.notion-glass`, `.notion-glass-subtle`, `.notion-glass-ring`
 * and `[data-glass-press]` element. It writes the individual CSS `scale` / `translate` properties,
 * which compose with any `transform` a parent or motion component sets, and never touches React.
 * Add `data-glass-static` to glass that should not move when pressed (text fields, cards).
 */

const SELECTOR = '.notion-glass, .notion-glass-subtle, .notion-glass-ring, [data-glass-press]';

interface Feel {
  /** Pixels the longer side grows while pressed. */
  grow: number;
  press: readonly [stiffness: number, damping: number];
  release: readonly [stiffness: number, damping: number];
}

const POINTER: Feel = { grow: 6, press: [417.6, 29.2], release: [230, 23.7] };
const TOUCH: Feel = { grow: 15, press: [515, 27.3], release: [250, 11.8] };

interface Spring {
  value: number;
  target: number;
  velocity: number;
  stiffness: number;
  damping: number;
}

interface GlassState {
  el: HTMLElement;
  springs: Spring[]; // scaleX, scaleY, translateX, translateY
  pointerId: number | null;
  x0: number;
  y0: number;
  box: DOMRect | null;
  feel: Feel;
}

const states = new WeakMap<HTMLElement, GlassState>();
const moving = new Set<GlassState>();
let frame = 0;
let last = 0;

/** Closed-form damped spring step (unit mass), exact for any dt. */
function advance(s: Spring, dt: number) {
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
  const dt = Math.min(0.064, Math.max(0, (time - last) / 1000));
  last = time;
  for (const st of moving) {
    let done = true;
    for (const s of st.springs) {
      advance(s, dt);
      if (Math.abs(s.value - s.target) < 1e-4 && Math.abs(s.velocity) < 1e-3) {
        s.value = s.target;
        s.velocity = 0;
      } else done = false;
    }
    if (done && st.pointerId === null) {
      moving.delete(st);
      settle(st);
    } else paint(st);
  }
  if (moving.size) frame = requestAnimationFrame(tick);
}

let reduced = false;

function aim(st: GlassState, targets: number[], [stiffness, damping]: readonly [number, number]) {
  if (reduced) return;
  st.springs.forEach((s, i) => {
    s.stiffness = stiffness;
    s.damping = damping;
    s.target = targets[i];
  });
  moving.add(st);
  if (!frame) {
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
}

function track(st: GlassState, clientX: number, clientY: number) {
  const box = st.box!;
  st.el.style.setProperty('--glass-x', `${((clientX - box.left) / box.width) * 100}%`);
  st.el.style.setProperty('--glass-y', `${((clientY - box.top) / box.height) * 100}%`);

  const { width, height } = box;
  const base = 1 + st.feel.grow / Math.max(width, height, 1);
  const aspect = width / Math.max(height, 1);
  const dx = (clientX - st.x0) / aspect;
  const dy = clientY - st.y0;
  const length = Math.hypot(dx, dy);
  if (!length) {
    aim(st, [base, base, 0, 0], st.feel.press);
    return;
  }
  const nx = dx / length;
  const ny = dy / length;
  const rubber = 1 - 1 / (1 + length / height / (5 * aspect));
  const stretch = 1 + (6 / height) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny));
  const horizontal = Math.abs(nx) > Math.abs(ny);
  aim(
    st,
    [
      base * (horizontal ? stretch : 1 / stretch),
      base * (horizontal ? 1 / stretch : stretch),
      nx * 8 * rubber,
      ny * 8 * rubber,
    ],
    st.feel.press
  );
}

function stateFor(el: HTMLElement): GlassState {
  let st = states.get(el);
  if (!st) {
    const spring = (value: number): Spring => ({ value, target: value, velocity: 0, stiffness: 0, damping: 0 });
    st = {
      el,
      springs: [spring(1), spring(1), spring(0), spring(0)],
      pointerId: null,
      x0: 0,
      y0: 0,
      box: null,
      feel: POINTER,
    };
    states.set(el, st);
  }
  return st;
}

let active: GlassState | null = null;

function release() {
  const st = active;
  active = null;
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onUp);
  if (!st) return;
  st.pointerId = null;
  delete st.el.dataset.pressed;
  aim(st, [1, 1, 0, 0], st.feel.release);
}

function onMove(e: PointerEvent) {
  if (active && e.pointerId === active.pointerId) track(active, e.clientX, e.clientY);
}

function onUp(e: PointerEvent) {
  if (active && e.pointerId === active.pointerId) release();
}

function onDown(e: PointerEvent) {
  if (!e.isPrimary || e.button !== 0) return;
  const el = (e.target as Element | null)?.closest?.(SELECTOR) as HTMLElement | null;
  if (!el || el.hasAttribute('data-glass-static') || el.hasAttribute('data-glass-host')) return;
  if (el.matches(':disabled, [aria-disabled="true"]')) return;
  if (active) release();

  const st = stateFor(el);
  st.pointerId = e.pointerId;
  st.x0 = e.clientX;
  st.y0 = e.clientY;
  // Measure without our own scale so repeated taps don't compound.
  const prevScale = el.style.scale;
  const prevTranslate = el.style.translate;
  el.style.scale = '';
  el.style.translate = '';
  st.box = el.getBoundingClientRect();
  el.style.scale = prevScale;
  el.style.translate = prevTranslate;
  st.feel = e.pointerType === 'mouse' ? POINTER : TOUCH;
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
  // Reduced motion keeps the light under the finger but not the movement.
  reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  document.addEventListener('pointerdown', onDown, { capture: true, passive: true });
  window.addEventListener('blur', release);
}
