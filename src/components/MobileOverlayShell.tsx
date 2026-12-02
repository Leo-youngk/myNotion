import React, { useEffect, useRef, useState } from 'react';
import { animate, motion, motionValue, useMotionValue, useTransform, type MotionValue } from 'motion/react';
import { NOTION_SPRINGS } from '../lib/motion';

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
  return new Promise((resolve) => {
    animate(layer.progress, 1, {
      ...(presentation === 'modal' ? NOTION_SPRINGS.iosZoom : NOTION_SPRINGS.iosPush),
      onComplete: () => resolve(),
    });
  });
}

export function dismissLayer(layer: LayerMotion, presentation: Presentation): Promise<void> {
  return new Promise((resolve) => {
    animate(layer.progress, 0, {
      ...(presentation === 'modal' ? NOTION_SPRINGS.iosZoom : NOTION_SPRINGS.iosPush),
      restDelta: 0.002,
      onComplete: () => resolve(),
    });
  });
}

/** Dimming scrim + parallax a layer receives from whatever is presented above it. */
export const COVER_PARALLAX_PERCENT = 24;
export function coveredScrimOpacity([push, modal]: number[]): number {
  return push * 0.12 + modal * 0.22;
}

interface MobileOverlayShellProps {
  presentation: Presentation;
  layer: LayerMotion;
  /** Source rect of the control that opened a modal (zoom transition origin & destination). */
  origin?: RectLike | null;
  isTop: boolean;
  /** Animate from dismissed to presented on mount (false when re-mounting an already-open layer). */
  animateIn: boolean;
  /** Mount heavy content a beat later (layer revealed while another transition is still running). */
  deferContent?: boolean;
  zIndex: number;
  /** Called after an interactive dismiss gesture has finished animating out. */
  onGestureDismissed: () => void;
  children: (modalPullHandlers: ModalPullHandlers) => React.ReactNode;
}

const EDGE_ZONE_PX = 36;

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
      const dt = Math.max(16, b.t - a.t);
      return { vx: ((b.x - a.x) / dt) * 1000, vy: ((b.y - a.y) / dt) * 1000 };
    },
  };
}

function defaultModalOrigin(): RectLike {
  const vw = window.innerWidth || 390;
  const vh = window.innerHeight || 844;
  const side = 16 + 46 + 10;
  return { x: side, y: vh - 34 - 12 - 46, width: Math.max(120, vw - side * 2), height: 46 };
}

/** Corner radius of the resting AI sheet's top edge (Video 00:18: ~38 px at the recording's scale). */
const SHEET_RADIUS = 34;
/** Space between the sheet's top edge and its header (Video 00:18: header capsule ~18 pt below). */
const SHEET_CONTENT_INSET = 8;

/**
 * Where the sheet's top edge rests: 6 px into the status-bar inset (Notion's card sits just under
 * the Dynamic Island), at least 12 px when there is no inset (Safari tab, desktop emulation).
 */
function measureSheetTop(): number {
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;left:0;width:0;height:0;visibility:hidden;pointer-events:none;top:max(12px, calc(env(safe-area-inset-top, 0px) - 6px))';
  document.body.appendChild(probe);
  const top = probe.getBoundingClientRect().top;
  probe.remove();
  return Number.isFinite(top) && top > 0 ? top : 12;
}

/**
 * Native iOS navigation layer.
 * - 'push': slides in from the right; 1:1 left-edge swipe-back with live parallax of the layer below.
 * - 'modal': iOS zoom transition out of the dock pill; drag the card in any direction to shrink it,
 *   release to fly back into the pill or spring back (Video 02:01-02:07).
 */
export const MobileOverlayShell: React.FC<MobileOverlayShellProps> = ({
  presentation,
  layer,
  origin,
  isTop,
  animateIn,
  deferContent = false,
  zIndex,
  onGestureDismissed,
  children,
}) => {
  const { progress, coverage, coveredByPush, coveredByModal } = layer;
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const dragShrink = useMotionValue(0);
  const dismissingRef = useRef(false);
  const tracker = useVelocityTracker();
  const [contentReady, setContentReady] = useState(!deferContent || isTop);
  const onGestureDismissedRef = useRef(onGestureDismissed);
  onGestureDismissedRef.current = onGestureDismissed;

  // Zoom geometry is captured once per layer; the viewport doesn't change mid-transition.
  // The card rests as an iOS sheet: just under the status bar, the dimmed layer showing above it
  // (Video 00:16-00:18, 02:01).
  const geometryRef = useRef<{ vw: number; vh: number; top: number; ox: number; oy: number; s0: number } | null>(null);
  if (!geometryRef.current) {
    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const top = presentation === 'modal' ? measureSheetTop() : 0;
    const o = origin || defaultModalOrigin();
    geometryRef.current = {
      vw,
      vh,
      top,
      ox: o.x + o.width / 2 - vw / 2,
      oy: o.y + o.height / 2 - (top + (vh - top) / 2),
      s0: clamp(o.width / vw, 0.22, 0.92),
    };
  }

  useEffect(() => {
    if (contentReady) return;
    if (isTop) {
      setContentReady(true);
      return;
    }
    const t = window.setTimeout(() => setContentReady(true), 420);
    return () => window.clearTimeout(t);
  }, [contentReady, isTop]);

  useEffect(() => {
    if (animateIn && progress.get() < 1) void presentLayer(layer, presentation);
    // Mount-only: the entry decides once whether it animates in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // coverage = how opaque this layer is for the one underneath.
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
  const pushX = useTransform(
    [progress, coveredByPush],
    ([p, c]: number[]) => `${(1 - p) * 100 - c * COVER_PARALLAX_PERCENT}%`
  );

  // ---- modal (zoom) ----
  const g = geometryRef.current;
  const modalX = useTransform(
    [progress, dragX, coveredByPush],
    ([p, dx, c]: number[]) => (1 - p) * g.ox + p * dx - (c * COVER_PARALLAX_PERCENT * g.vw) / 100
  );
  const modalY = useTransform([progress, dragY], ([p, dy]: number[]) => (1 - p) * g.oy + p * dy);
  const modalScale = useTransform(
    [progress, dragShrink],
    ([p, k]: number[]) => (g.s0 + (1 - g.s0) * p) * (1 - k * p)
  );
  const modalOpacity = useTransform(progress, (p) => clamp(p / 0.28, 0, 1));
  const modalRadius = useTransform([progress, dragShrink], ([p, k]: number[]) => {
    const r = clamp((1 - p) * 5 + k * 10, 0, 1) * 42;
    const t = Math.max(SHEET_RADIUS, r);
    return `${t}px ${t}px ${r}px ${r}px`;
  });

  // ---- push: left-edge swipe-back ----
  const edgeRef = useRef<{ startX: number; startY: number; active: boolean; lockedOut: boolean } | null>(null);

  const onPushTouchStart = (e: React.TouchEvent) => {
    // A second finger (or a lost touchend) must never leave the layer stuck half-way.
    if (edgeRef.current?.active) onPushTouchEnd();
    if (presentation !== 'push' || !isTop || dismissingRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX > EDGE_ZONE_PX) {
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
    progress.set(1 - clamp(dx, 0, g.vw) / g.vw);
  };

  const onPushTouchEnd = () => {
    const st = edgeRef.current;
    edgeRef.current = null;
    if (!st || !st.active || dismissingRef.current) return;
    const { vx } = tracker.velocity();
    const travelled = 1 - progress.get();
    const shouldDismiss = vx > 480 || (travelled > 0.33 && vx > -240);
    if (shouldDismiss) {
      dismissingRef.current = true;
      animate(progress, 0, {
        ...NOTION_SPRINGS.iosPush,
        velocity: -vx / g.vw,
        restDelta: 0.002,
        onComplete: () => onGestureDismissedRef.current(),
      });
    } else {
      animate(progress, 1, { ...NOTION_SPRINGS.iosSnapBack, velocity: -vx / g.vw });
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
    if (vy > 560 || (pulled > 96 && vy > -200)) {
      dismissingRef.current = true;
      animate(progress, 0, {
        ...NOTION_SPRINGS.iosZoom,
        velocity: -Math.max(0, vy) / g.vh,
        restDelta: 0.002,
        onComplete: () => onGestureDismissedRef.current(),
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
      dragX.set(dx * 0.9);
      dragY.set(down * 0.82 + Math.min(0, dy) * 0.12);
      dragShrink.set(Math.min(0.62, (down / g.vh) * 0.85));
    },
    onTouchEnd: settlePull,
    onTouchCancel: settlePull,
  };

  const scrim = (
    <motion.div
      aria-hidden="true"
      style={{ opacity: scrimOpacity }}
      className="pointer-events-none absolute inset-0 z-[70] bg-black"
    />
  );

  const content = contentReady ? children(modalPullHandlers) : null;

  if (presentation === 'modal') {
    return (
      <motion.div
        inert={!isTop}
        style={{
          zIndex,
          top: g.top,
          height: `calc(var(--app-height, 100dvh) - ${g.top}px)`,
          x: modalX,
          y: modalY,
          scale: modalScale,
          opacity: modalOpacity,
          borderRadius: modalRadius,
          // Content inside the sheet starts below its own rounded top, not below the status bar.
          ['--safe-top' as string]: `${SHEET_CONTENT_INSET}px`,
        }}
        className="fixed inset-x-0 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#191919] shadow-[0_24px_64px_rgba(0,0,0,0.20)] will-change-transform"
      >
        {content}
        {scrim}
      </motion.div>
    );
  }

  return (
    <motion.div
      inert={!isTop}
      onTouchStart={onPushTouchStart}
      onTouchMove={onPushTouchMove}
      onTouchEnd={onPushTouchEnd}
      onTouchCancel={onPushTouchEnd}
      style={{ zIndex, height: 'var(--app-height, 100dvh)', x: pushX }}
      className="fixed inset-x-0 top-0 flex flex-col bg-[#FFFFFF] dark:bg-[#191919] shadow-[-10px_0_30px_rgba(0,0,0,0.14)] dark:shadow-[-12px_0_36px_rgba(0,0,0,0.5)] will-change-transform"
    >
      {content}
      {scrim}
    </motion.div>
  );
};
