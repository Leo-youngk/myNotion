import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { animate, motion, motionValue, useMotionValue, useTransform, type MotionValue } from 'motion/react';
import { NOTION_SPRINGS } from '../lib/motion';
import { computeDockBottomPx, getViewportRect } from '../lib/viewport';

/** Progress of the overlay layer a screen is rendered in (null outside the mobile stack). */
const OverlayProgressContext = createContext<MotionValue<number> | null>(null);

/**
 * True once the enclosing overlay has finished presenting (always true outside an overlay).
 * Lets screens defer heavy mounts until the JS-driven slide/zoom is done, so the main thread
 * isn't busy during the animation's last frames. `fallbackMs` bounds the wait.
 */
export function useOverlayPresented(fallbackMs = 700): boolean {
  const progress = useContext(OverlayProgressContext);
  const [presented, setPresented] = useState(() => !progress || progress.get() >= 0.999);
  useEffect(() => {
    if (presented || !progress) return;
    let frame = 0;
    const finish = () => {
      // One extra frame so the final transform paints before the heavy work starts.
      if (!frame) frame = requestAnimationFrame(() => setPresented(true));
    };
    if (progress.get() >= 0.999) {
      finish();
      return () => cancelAnimationFrame(frame);
    }
    const unsubscribe = progress.on('change', (v) => {
      if (v >= 0.999) finish();
    });
    const timer = window.setTimeout(finish, fallbackMs);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [presented, progress, fallbackMs]);
  return presented;
}

export interface ModalPullHandlers {
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
  onTouchCancel: (e: React.TouchEvent) => void;
}

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Presentation = 'push' | 'modal';

/**
 * Motion state of one navigation layer (the home shell or a pushed/modal overlay).
 * Every visual — slide, zoom, parallax and dimming of the layer underneath — is derived from
 * these values, so gestures, programmatic transitions and the layer below never fight.
 */
export interface LayerMotion {
  /** 0 = dismissed, 1 = fully presented. */
  progress: MotionValue<number>;
  /** How much this layer currently covers the one beneath (shrinks while a modal is dragged). */
  coverage: MotionValue<number>;
  /** Written by the layer above: a pushed layer parallaxes this one, a modal dims it. */
  coveredByPush: MotionValue<number>;
  coveredByModal: MotionValue<number>;
}

export function createLayerMotion(initialProgress = 0): LayerMotion {
  return {
    progress: motionValue(initialProgress),
    coverage: motionValue(initialProgress),
    coveredByPush: motionValue(0),
    coveredByModal: motionValue(0),
  };
}

export function presentLayer(layer: LayerMotion, presentation: Presentation): Promise<void> {
  if (layer.progress.get() >= 0.998) {
    layer.progress.set(1);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    animate(layer.progress, 1, {
      ...(presentation === 'modal' ? NOTION_SPRINGS.iosZoom : NOTION_SPRINGS.iosPush),
      onComplete: done,
      onStop: done,
    });
  });
}

export function dismissLayer(layer: LayerMotion, presentation: Presentation): Promise<void> {
  if (layer.progress.get() <= 0.002) {
    layer.progress.set(0);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    animate(layer.progress, 0, {
      ...(presentation === 'modal' ? NOTION_SPRINGS.iosZoom : NOTION_SPRINGS.iosPush),
      restDelta: 0.002,
      onComplete: done,
      onStop: done,
    });
  });
}

/** Dimming scrim + parallax a layer receives from whatever is presented above it. */
export const COVER_PARALLAX_PERCENT = 24;
export function coveredScrimOpacity([push, modal]: number[]): number {
  return push * 0.12 + modal * 0.24;
}

interface MobileOverlayShellProps {
  presentation: Presentation;
  layer: LayerMotion;
  /** Source rect of the control that opened a modal (zoom transition origin & destination). */
  origin?: RectLike | null;
  isTop: boolean;
  /** Animate from dismissed to presented on mount (false when re-mounting an already-open layer). */
  animateIn: boolean;
  zIndex: number;
  /** Called after an interactive dismiss gesture has finished animating out. */
  onGestureDismissed: () => void;
  children: (modalPullHandlers: ModalPullHandlers) => React.ReactNode;
}

const EDGE_ZONE_PX = 38;
const SHEET_RADIUS = 32;
const SHEET_CONTENT_INSET = 10;

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v));
}

/** Velocity from the last ~90 ms of samples (whole-gesture averages feel laggy on flicks). */
function useVelocityTracker() {
  const samples = useRef<{ t: number; x: number; y: number }[]>([]);
  return {
    reset(x: number, y: number) {
      samples.current = [{ t: performance.now(), x, y }];
    },
    add(x: number, y: number) {
      const t = performance.now();
      const s = samples.current;
      s.push({ t, x, y });
      while (s.length > 2 && t - s[0].t > 90) s.shift();
    },
    velocity() {
      const s = samples.current;
      if (s.length < 2) return { vx: 0, vy: 0 };
      const a = s[0];
      const b = s[s.length - 1];
      // If the user paused their finger for >90ms before releasing, flick velocity has decayed to 0.
      if (performance.now() - b.t > 90) return { vx: 0, vy: 0 };
      const dt = Math.max(16, b.t - a.t);
      return { vx: ((b.x - a.x) / dt) * 1000, vy: ((b.y - a.y) / dt) * 1000 };
    },
  };
}

function defaultModalOrigin(vw: number, vh: number, safeBottom: number): RectLike {
  // Matches FloatingDock: 28px side margins, 48px search orb, 12px gap.
  const side = 28 + 48 + 12;
  const dockBottom = computeDockBottomPx(safeBottom, false);
  return { x: side, y: vh - dockBottom - 48, width: Math.max(120, vw - side * 2), height: 48 };
}

/**
 * Native iOS navigation layer.
 * - 'push': slides in from the right; 1:1 left-edge swipe-back with live parallax of the layer below.
 * - 'modal': iOS zoom transition out of the dock pill; rests cleanly below the Dynamic Island safe area.
 */
export const MobileOverlayShell: React.FC<MobileOverlayShellProps> = ({
  presentation,
  layer,
  origin,
  isTop,
  animateIn,
  zIndex,
  onGestureDismissed,
  children,
}) => {
  const { progress, coverage, coveredByPush, coveredByModal } = layer;
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const dragShrink = useMotionValue(0);
  const dismissingRef = useRef(false);
  const mountedRef = useRef(true);
  const tracker = useVelocityTracker();
  const onGestureDismissedRef = useRef(onGestureDismissed);
  onGestureDismissedRef.current = onGestureDismissed;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const computeGeometry = () => {
    const vp = getViewportRect();
    const vw = vp.width;
    const vh = vp.height;
    const top = presentation === 'modal' ? Math.max(12, vp.safeTop + 4) : 0;
    const o = origin
      ? { ...origin, x: origin.x - vp.x, y: origin.y - vp.y }
      : defaultModalOrigin(vw, vh, vp.safeBottom);
    return {
      vw,
      vh,
      top,
      ox: o.x + o.width / 2 - vw / 2,
      oy: o.y + o.height / 2 - (top + (vh - top) / 2),
      s0: clamp(o.width / vw, 0.24, 0.92),
    };
  };

  const geometryRef = useRef<{ vw: number; vh: number; top: number; ox: number; oy: number; s0: number } | null>(null);
  if (!geometryRef.current) {
    geometryRef.current = computeGeometry();
  }

  useEffect(() => {
    const root = document.getElementById('root');
    const update = () => {
      geometryRef.current = computeGeometry();
    };
    update();
    if (!root) return;
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presentation, origin]);

  useEffect(() => {
    if (animateIn && isTop && progress.get() < 1) void presentLayer(layer, presentation);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const update = () => {
      const p = progress.get();
      coverage.set(presentation === 'modal' ? p * (1 - dragShrink.get() * 0.85) : p);
    };
    update();
    const u1 = progress.on('change', update);
    const u2 = dragShrink.on('change', update);
    return () => {
      u1();
      u2();
    };
  }, [progress, coverage, dragShrink, presentation]);

  const scrimOpacity = useTransform([coveredByPush, coveredByModal], coveredScrimOpacity);

  // ---- push ----
  const pushX = useTransform([progress, coveredByPush], ([p, c]: number[]) => {
    const offset = (1 - p) * 100 - c * COVER_PARALLAX_PERCENT;
    return Math.abs(offset) < 0.001 ? 0 : offset + '%';
  });
  const pushScale = useTransform(coveredByModal, (v) => 1 - v * 0.05);

  // ---- modal (zoom) ----
  const modalX = useTransform([progress, dragX, coveredByPush], ([p, dx, c]: number[]) => {
    const g = geometryRef.current!;
    return (1 - p) * g.ox + p * dx - (c * COVER_PARALLAX_PERCENT * g.vw) / 100;
  });
  const modalY = useTransform([progress, dragY], ([p, dy]: number[]) => {
    const g = geometryRef.current!;
    return (1 - p) * g.oy + p * dy;
  });
  const modalScale = useTransform([progress, dragShrink], ([p, k]: number[]) => {
    const g = geometryRef.current!;
    return (g.s0 + (1 - g.s0) * p) * (1 - k * p);
  });
  const modalOpacity = useTransform(progress, (p) => clamp(p / 0.22, 0, 1));

  // ---- push: left-edge swipe-back ----
  const edgeRef = useRef<{ startX: number; startY: number; active: boolean; lockedOut: boolean } | null>(null);

  const onPushTouchStart = (e: React.TouchEvent) => {
    if (edgeRef.current?.active) onPushTouchEnd();
    if (presentation !== 'push' || !isTop || dismissingRef.current || e.touches.length !== 1) return;
    geometryRef.current = computeGeometry();
    const t = e.touches[0];
    const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
    if (
      t.clientX > EDGE_ZONE_PX ||
      targetEl?.closest('input, textarea, [contenteditable], table, pre, [draggable="true"]')
    ) {
      edgeRef.current = null;
      return;
    }
    edgeRef.current = { startX: t.clientX, startY: t.clientY, active: false, lockedOut: false };
    tracker.reset(t.clientX, t.clientY);
  };

  const onPushTouchMove = (e: React.TouchEvent) => {
    const st = edgeRef.current;
    if (!st || st.lockedOut || dismissingRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;
    tracker.add(t.clientX, t.clientY);
    if (!st.active) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > dx) {
        st.lockedOut = true;
        return;
      }
      if (dx > 6 && dx > Math.abs(dy) * 1.1) {
        st.active = true;
        progress.stop();
      } else return;
    }
    const vw = geometryRef.current!.vw;
    progress.set(1 - clamp(dx, 0, vw) / vw);
  };

  const onPushTouchEnd = () => {
    const st = edgeRef.current;
    edgeRef.current = null;
    if (!st || !st.active || dismissingRef.current) return;
    const vw = geometryRef.current!.vw;
    const { vx } = tracker.velocity();
    const travelled = 1 - progress.get();
    const shouldDismiss = vx > 460 || (travelled > 0.32 && vx > -220);
    if (shouldDismiss) {
      dismissingRef.current = true;
      let fired = false;
      const done = () => {
        if (fired || !mountedRef.current) return;
        fired = true;
        onGestureDismissedRef.current();
      };
      animate(progress, 0, {
        ...NOTION_SPRINGS.iosPush,
        velocity: -vx / vw,
        restDelta: 0.002,
        onComplete: done,
        onStop: done,
      });
    } else {
      animate(progress, 1, { ...NOTION_SPRINGS.iosSnapBack, velocity: -vx / vw });
    }
  };

  // ---- modal: free-direction pull to shrink ----
  const pullRef = useRef<{ startX: number; startY: number; active: boolean; lockedOut: boolean } | null>(null);

  const settlePull = () => {
    const st = pullRef.current;
    pullRef.current = null;
    if (!st || !st.active || dismissingRef.current) return;
    const { vy } = tracker.velocity();
    const pulled = dragY.get();
    const vh = geometryRef.current!.vh;
    if (vy > 520 || (pulled > 92 && vy > -200)) {
      dismissingRef.current = true;
      let fired = false;
      const done = () => {
        if (fired || !mountedRef.current) return;
        fired = true;
        onGestureDismissedRef.current();
      };
      animate(progress, 0, {
        ...NOTION_SPRINGS.iosZoom,
        velocity: -Math.max(0, vy) / vh,
        restDelta: 0.002,
        onComplete: done,
        onStop: done,
      });
    } else {
      animate(dragX, 0, NOTION_SPRINGS.iosZoomSnapBack);
      animate(dragY, 0, NOTION_SPRINGS.iosZoomSnapBack);
      animate(dragShrink, 0, NOTION_SPRINGS.iosZoomSnapBack);
    }
  };

  const modalPullHandlers: ModalPullHandlers = {
    onTouchStart: (e) => {
      if (pullRef.current?.active) settlePull();
      if (presentation !== 'modal' || !isTop || dismissingRef.current || e.touches.length !== 1) return;
      geometryRef.current = computeGeometry();
      const t = e.touches[0];
      pullRef.current = { startX: t.clientX, startY: t.clientY, active: false, lockedOut: false };
      tracker.reset(t.clientX, t.clientY);
    },
    onTouchMove: (e) => {
      const st = pullRef.current;
      if (!st || st.lockedOut || dismissingRef.current || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - st.startX;
      const dy = t.clientY - st.startY;
      tracker.add(t.clientX, t.clientY);
      if (!st.active) {
        if (Math.abs(dx) > 14 && Math.abs(dx) > dy) {
          st.lockedOut = true;
          return;
        }
        if (dy > 7 && dy > Math.abs(dx) * 1.05) {
          st.active = true;
          dragX.stop();
          dragY.stop();
          dragShrink.stop();
        } else return;
      }
      const down = Math.max(0, dy);
      const vh = geometryRef.current!.vh;
      dragX.set(dx * 0.9);
      dragY.set(down * 0.82 + Math.min(0, dy) * 0.12);
      dragShrink.set(Math.min(0.62, (down / vh) * 0.85));
    },
    onTouchEnd: settlePull,
    onTouchCancel: () => {
      const wasActive = Boolean(pullRef.current?.active);
      pullRef.current = null;
      if (!wasActive || dismissingRef.current || !isTop) return;
      animate(dragX, 0, NOTION_SPRINGS.iosZoomSnapBack);
      animate(dragY, 0, NOTION_SPRINGS.iosZoomSnapBack);
      animate(dragShrink, 0, NOTION_SPRINGS.iosZoomSnapBack);
    },
  };

  const scrim = (
    <motion.div
      aria-hidden="true"
      data-glass-skip=""
      style={{ opacity: scrimOpacity }}
      className="pointer-events-none absolute inset-0 z-[70] bg-black"
    />
  );

  const content = (
    <OverlayProgressContext.Provider value={progress}>{children(modalPullHandlers)}</OverlayProgressContext.Provider>
  );

  if (presentation === 'modal') {
    return (
      <motion.div
        inert={!isTop}
        data-glass-backdrop=""
        style={{
          zIndex,
          top: 'var(--modal-sheet-top)',
          bottom: 0,
          x: modalX,
          y: modalY,
          scale: modalScale,
          opacity: modalOpacity,
          borderTopLeftRadius: `${SHEET_RADIUS}px`,
          borderTopRightRadius: `${SHEET_RADIUS}px`,
          ['--safe-top' as string]: `${SHEET_CONTENT_INSET}px`,
        }}
        className="absolute inset-x-0 flex flex-col overflow-hidden will-change-transform bg-[#FFFFFF] dark:bg-[#191919] ring-1 ring-black/[0.06] dark:ring-white/[0.09] shadow-[0_-2px_20px_rgba(0,0,0,0.12)]"
      >
        {/* Subtle iOS sheet drag indicator */}
        <div
          aria-hidden="true"
          data-glass-skip=""
          className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center"
        >
          <div className="w-9 h-1 rounded-full bg-black/[0.12] dark:bg-white/[0.18]" />
        </div>
        {content}
        {scrim}
      </motion.div>
    );
  }

  return (
    <motion.div
      inert={!isTop}
      data-glass-backdrop=""
      onTouchStart={onPushTouchStart}
      onTouchMove={onPushTouchMove}
      onTouchEnd={onPushTouchEnd}
      onTouchCancel={() => {
        const wasActive = Boolean(edgeRef.current?.active);
        edgeRef.current = null;
        if (!wasActive || dismissingRef.current || !isTop) return;
        animate(progress, 1, NOTION_SPRINGS.iosSnapBack);
      }}
      style={{ zIndex, height: '100%', x: pushX, scale: pushScale }}
      className="absolute inset-x-0 top-0 flex flex-col overflow-hidden origin-top will-change-transform bg-[#FFFFFF] dark:bg-[#191919] border-l border-black/[0.05] dark:border-white/[0.06] shadow-[-6px_0_18px_rgba(0,0,0,0.09)] dark:shadow-[-8px_0_22px_rgba(0,0,0,0.38)]"
    >
      {content}
      {scrim}
    </motion.div>
  );
};
