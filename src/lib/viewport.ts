import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let keyboardOpen = false;
let probeEl: HTMLDivElement | null = null;

export interface IOSDeviceEnv {
  ua: string;
  maxTouchPoints: number;
  screenWidth: number;
  screenHeight: number;
  standalone: boolean;
  portrait: boolean;
  envTop: number;
  envBottom: number;
}

export interface SafeAreaComputation {
  isStandaloneFaceIdIPhone: boolean;
  safeTopFallback: number;
  safeBottomFallback: number;
  effectiveSafeTop: number;
  effectiveSafeBottom: number;
}

/**
 * Pure safe-area resolver for Face ID / Dynamic Island iPhones running in Standalone PWA mode.
 * Use native insets whenever available. Some standalone launches report zero at startup.
 */
export function computeSafeAreaInsets(env: IOSDeviceEnv): SafeAreaComputation {
  const shortSide = Math.min(env.screenWidth, env.screenHeight);
  const longSide = Math.max(env.screenWidth, env.screenHeight);
  const isIPhone =
    /iPhone|iPod/.test(env.ua) ||
    (/Macintosh/.test(env.ua) && env.maxTouchPoints > 2 && shortSide > 0 && shortSide < 500);
  const isStandaloneFaceIdIPhone = isIPhone && env.standalone && longSide >= 812;

  if (!isStandaloneFaceIdIPhone || !env.portrait) {
    return {
      isStandaloneFaceIdIPhone,
      safeTopFallback: 0,
      safeBottomFallback: 0,
      effectiveSafeTop: env.envTop,
      effectiveSafeBottom: env.envBottom,
    };
  }

  // Dynamic Island models: 14 Pro/15/15 Pro/16 (393x852, 430x932 -> 59px), 16 Pro/16 Pro Max (402x874, 440x956 -> 62px)
  const isDynamicIsland =
    longSide === 852 ||
    longSide === 874 ||
    longSide === 932 ||
    longSide === 956 ||
    (longSide >= 852 && shortSide >= 393 && longSide !== 896 && longSide !== 926);

  const minTop = isDynamicIsland ? (longSide === 874 || longSide >= 956 ? 62 : 59) : 47;
  const minBottom = 34;

  const safeTopFallback = env.envTop === 0 ? minTop : 0;
  const safeBottomFallback = env.envBottom === 0 ? minBottom : 0;

  return {
    isStandaloneFaceIdIPhone: true,
    safeTopFallback,
    safeBottomFallback,
    effectiveSafeTop: Math.max(env.envTop, safeTopFallback),
    effectiveSafeBottom: Math.max(env.envBottom, safeBottomFallback),
  };
}

/**
 * Pure keyboard visibility state machine.
 * Prevents sticky keyboard-open states when focus leaves an input and properly tracks resting height.
 */
export function computeKeyboardState(params: {
  restingHeight: number;
  visualHeight: number;
  layoutHeight: number;
  isEditableFocused: boolean;
  wasOpen: boolean;
}): { open: boolean; nextRestingHeight: number } {
  const { restingHeight, visualHeight, layoutHeight, isEditableFocused, wasOpen } = params;
  // Safari can pan the visible rectangle while the keyboard is still covering the same height.
  const covered = Math.max(layoutHeight, restingHeight) - visualHeight;
  const open = (isEditableFocused || wasOpen) && covered > (wasOpen ? 72 : 108);
  const nextRestingHeight = open
    ? Math.max(layoutHeight, restingHeight)
    : isEditableFocused && !wasOpen ? Math.max(visualHeight, restingHeight) : visualHeight;
  return { open, nextRestingHeight };
}

/**
 * Floating controls sit snugly above the 13px Home Indicator when the keyboard is closed.
 * Matches CSS `--dock-bottom: max(10px, calc(var(--safe-bottom) - 20px))`.
 */
export function computeDockBottomPx(safeBottom: number, isKeyboardOpen: boolean): number {
  if (isKeyboardOpen) return 6;
  return Math.max(10, Math.round(safeBottom) - 20);
}

export function useKeyboardOpen(): boolean {
  return useSyncExternalStore(subscribe, () => keyboardOpen, () => false);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function ensureProbe(): HTMLDivElement | null {
  if (typeof document === 'undefined') return null;
  if (probeEl && probeEl.isConnected) return probeEl;
  if (!document.body) return null;
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('data-glass-skip', '');
  el.style.cssText =
    'position:fixed;inset:0;width:0;pointer-events:none;visibility:hidden;z-index:-1;' +
    'padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
  document.body.appendChild(el);
  probeEl = el;
  return el;
}

function readCurrentEnv(probe: HTMLDivElement | null): IOSDeviceEnv {
  const cs = probe ? window.getComputedStyle(probe) : null;
  const envTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;
  const envBottom = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const standalone =
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone) ||
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches);

  return {
    ua: navigator.userAgent || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    screenWidth: window.screen?.width || w,
    screenHeight: window.screen?.height || h,
    standalone,
    portrait: window.screen.orientation?.type.startsWith('portrait') ?? !window.matchMedia('(orientation: landscape)').matches,
    envTop,
    envBottom,
  };
}

export function getViewportRect(): { x: number; y: number; width: number; height: number; safeTop: number; safeBottom: number } {
  if (typeof window === 'undefined') {
    return { x: 0, y: 0, width: 390, height: 844, safeTop: 0, safeBottom: 0 };
  }
  const rect = document.getElementById('root')?.getBoundingClientRect();
  const computed = computeSafeAreaInsets(readCurrentEnv(ensureProbe()));
  return {
    x: rect?.left ?? 0,
    y: rect?.top ?? 0,
    width: rect?.width || window.innerWidth,
    height: rect?.height || window.innerHeight,
    safeTop: Math.max(0, computed.effectiveSafeTop - (keyboardOpen ? Math.max(0, window.visualViewport?.offsetTop ?? 0) : 0)),
    safeBottom: keyboardOpen ? 0 : computed.effectiveSafeBottom,
  };
}

export function installViewportController(): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;
  let restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
  let width = window.innerWidth;
  const standalone = window.matchMedia('(display-mode: standalone)');

  const setPixelVariable = (key: string, value: number) => {
    const px = `${Math.round(value)}px`;
    if (root.style.getPropertyValue(key) !== px) {
      root.style.setProperty(key, px);
    }
  };

  const syncSafeAreaFallbacks = () => {
    const probe = ensureProbe();
    if (!probe) return;
    const env = readCurrentEnv(probe);
    const computed = computeSafeAreaInsets(env);

    setPixelVariable('--safe-top-fallback', computed.safeTopFallback);
    setPixelVariable('--safe-bottom-fallback', computed.safeBottomFallback);
  };

  const update = () => {
    frame = 0;
    const focused = document.activeElement;
    const editable = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches(
      'textarea:not([readonly]), input:not([readonly]):is(:not([type]), [type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="number"], [type="password"])'
    ));
    const height = Math.round(viewport?.height ?? window.innerHeight);
    const top = Math.max(0, Math.round(viewport?.offsetTop ?? 0));
    const zoomed = Math.abs((viewport?.scale ?? 1) - 1) > 0.02;

    if (zoomed || height <= 0) return;
    if (Math.abs(window.innerWidth - width) > 2) {
      width = window.innerWidth;
      restingVvHeight = height;
    }

    // Prevent iOS WebKit from scrolling documentElement behind the Dynamic Island when focusing inputs.
    if ((window.scrollY !== 0 || window.scrollX !== 0) && !zoomed) {
      window.scrollTo(0, 0);
    }

    const next = computeKeyboardState({
      restingHeight: restingVvHeight,
      visualHeight: height,
      layoutHeight: window.innerHeight,
      isEditableFocused: editable,
      wasOpen: keyboardOpen,
    });
    restingVvHeight = next.nextRestingHeight;

    if (next.open) {
      setPixelVariable('--viewport-height', height);
      setPixelVariable('--viewport-offset-top', top);
    } else {
      root.style.removeProperty('--viewport-height');
      root.style.removeProperty('--viewport-offset-top');
    }

    if (keyboardOpen !== next.open) {
      keyboardOpen = next.open;
      root.toggleAttribute('data-keyboard-open', next.open);
      listeners.forEach((listener) => listener());
    }
  };

  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  const refresh = () => {
    syncSafeAreaFallbacks();
    schedule();
  };

  syncSafeAreaFallbacks();
  update();
  window.addEventListener('resize', refresh, { passive: true });
  window.addEventListener(
    'orientationchange',
    () => {
      restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
      refresh();
      window.setTimeout(refresh, 200);
    },
    { passive: true }
  );
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', refresh);
  standalone.addEventListener('change', refresh);
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', () => {
    schedule();
    window.setTimeout(schedule, 140);
    window.setTimeout(schedule, 320);
  });
  viewport?.addEventListener('resize', schedule, { passive: true });
  viewport?.addEventListener('scroll', schedule, { passive: true });

  // Prevent accidental pinch-to-zoom on iOS Safari / iOS Standalone PWA (iOS 10+ ignores user-scalable=no)
  const isZoomAllowedTarget = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest('[data-allow-zoom]'));

  const blockGestureZoom = (event: Event) => {
    if (isZoomAllowedTarget(event.target)) return;
    event.preventDefault();
  };
  document.addEventListener('gesturestart', blockGestureZoom, { passive: false });
  document.addEventListener('gesturechange', blockGestureZoom, { passive: false });
  document.addEventListener('gestureend', blockGestureZoom, { passive: false });

  document.addEventListener(
    'touchmove',
    (event: TouchEvent) => {
      if (event.touches.length > 1 && !isZoomAllowedTarget(event.target)) {
        event.preventDefault();
      }
    },
    { passive: false }
  );

  // Also block accidental trackpad pinch-zoom when launched as an installed standalone PWA
  window.addEventListener(
    'wheel',
    (event: WheelEvent) => {
      if (!event.ctrlKey || isZoomAllowedTarget(event.target)) return;
      const standalone =
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone) ||
        Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
      if (standalone) {
        event.preventDefault();
      }
    },
    { passive: false }
  );
}
