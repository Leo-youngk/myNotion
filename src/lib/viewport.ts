import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let keyboardOpen = false;
let probeEl: HTMLDivElement | null = null;
let cachedViewportRect: { width: number; height: number; safeTop: number; safeBottom: number } | null = null;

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
 * Some iOS WebClip launches report 0px or under-reported env(safe-area-inset-top) (e.g. 47px on a
 * 59px/62px Dynamic Island screen), which causes headers to collide with the Dynamic Island.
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

  const safeTopFallback = env.envTop < minTop ? minTop : 0;
  const safeBottomFallback = env.envBottom < 20 ? minBottom : 0;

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
  offsetTop: number;
  isEditableFocused: boolean;
  wasOpen: boolean;
}): { open: boolean; nextRestingHeight: number } {
  const { visualHeight, offsetTop, isEditableFocused, wasOpen } = params;
  let nextRestingHeight = params.restingHeight;

  if (!isEditableFocused && !wasOpen) {
    nextRestingHeight = Math.max(nextRestingHeight, visualHeight);
    if (visualHeight >= nextRestingHeight - 4) nextRestingHeight = visualHeight;
  }

  const covered = nextRestingHeight - visualHeight - offsetTop;
  let open: boolean;
  if (isEditableFocused) {
    open = covered > (wasOpen ? 72 : 108);
  } else {
    // Only stay open briefly if visualViewport is still heavily compressed (e.g. closing animation)
    open = wasOpen && covered > 130;
  }

  if (!open && wasOpen) {
    nextRestingHeight = Math.max(visualHeight, nextRestingHeight - (covered > 0 ? 0 : Math.abs(covered)));
    if (Math.abs(visualHeight - nextRestingHeight) <= 16) nextRestingHeight = visualHeight;
  }

  return { open, nextRestingHeight };
}

/**
 * Snug iOS 26 floating dock bottom offset: clears the 5px home indicator pill cleanly
 * without creating an oversized dead void in the bottom safe area.
 */
export function computeDockBottomPx(safeBottom: number, isKeyboardOpen: boolean): number {
  if (isKeyboardOpen) return 6;
  return Math.max(10, Math.round(safeBottom - 20));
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
  const probeRect = probe?.getBoundingClientRect();
  const w = probeRect?.width || window.innerWidth || 390;
  const h = probeRect?.height || window.innerHeight || 844;
  const standalone =
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone) ||
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches);

  return {
    ua: navigator.userAgent || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    screenWidth: window.screen?.width || w,
    screenHeight: window.screen?.height || h,
    standalone,
    portrait: h >= w,
    envTop,
    envBottom,
  };
}

function measureViewportRect(): { width: number; height: number; safeTop: number; safeBottom: number } {
  if (typeof window === 'undefined') {
    return { width: 390, height: 844, safeTop: 0, safeBottom: 0 };
  }
  const rootEl = document.getElementById('root');
  const probe = ensureProbe();
  const rect = (!keyboardOpen && rootEl?.getBoundingClientRect()) || probe?.getBoundingClientRect();
  const width = Math.round(rect?.width || window.innerWidth || 390);
  const height = Math.round(rect?.height || window.innerHeight || 844);

  const env = readCurrentEnv(probe);
  const computed = computeSafeAreaInsets(env);

  // Also respect any explicit CSS fallback variables already applied on :root
  const rootCs = window.getComputedStyle(document.documentElement);
  const cssFallbackTop = parseFloat(rootCs.getPropertyValue('--safe-top-fallback')) || 0;
  const cssFallbackBottom = parseFloat(rootCs.getPropertyValue('--safe-bottom-fallback')) || 0;

  cachedViewportRect = {
    width,
    height,
    safeTop: Math.max(computed.effectiveSafeTop, cssFallbackTop),
    safeBottom: Math.max(computed.effectiveSafeBottom, cssFallbackBottom),
  };
  return cachedViewportRect;
}

/**
 * True full-screen viewport metrics (unaffected by iOS Standalone WebClip's truncated window.innerHeight).
 * Reads from the controller's cached measurement to avoid forced synchronous reflows during navigation mounts.
 */
export function getViewportRect(): { width: number; height: number; safeTop: number; safeBottom: number } {
  if (typeof window === 'undefined') {
    return { width: 390, height: 844, safeTop: 0, safeBottom: 0 };
  }
  return cachedViewportRect ?? measureViewportRect();
}

export function installViewportController(): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;
  let restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
  let width = window.innerWidth;
  let managedIOSFallback = false;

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

    if (computed.isStandaloneFaceIdIPhone) {
      managedIOSFallback = true;
      setPixelVariable('--safe-top-fallback', computed.safeTopFallback);
      setPixelVariable('--safe-bottom-fallback', computed.safeBottomFallback);

      // Guard against iOS Standalone WebClip truncating #root height by the status-bar/home-bar offset.
      if (!keyboardOpen && env.portrait) {
        const expectedHeight = Math.max(env.screenWidth, env.screenHeight);
        const rootEl = document.getElementById('root');
        const currentH = rootEl?.getBoundingClientRect().height || window.innerHeight;
        if (expectedHeight >= 812 && currentH < expectedHeight - 20) {
          root.style.setProperty('--app-height', `${expectedHeight}px`);
        } else if (root.style.getPropertyValue('--app-height')) {
          root.style.removeProperty('--app-height');
        }
      }
    } else if (managedIOSFallback) {
      managedIOSFallback = false;
      setPixelVariable('--safe-top-fallback', 0);
      setPixelVariable('--safe-bottom-fallback', 0);
      root.style.removeProperty('--app-height');
    }
  };

  const update = () => {
    frame = 0;
    syncSafeAreaFallbacks();
    measureViewportRect();

    const editable = Boolean(
      document.activeElement?.closest(
        'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), [contenteditable="true"]'
      )
    );
    const height = Math.round(viewport?.height ?? window.innerHeight);
    const top = Math.max(0, Math.round(viewport?.offsetTop ?? 0));
    const zoomed = Math.abs((viewport?.scale ?? 1) - 1) > 0.02;

    if (Math.abs(window.innerWidth - width) > 2) {
      width = window.innerWidth;
      restingVvHeight = height;
    }

    // Prevent iOS WebKit from scrolling documentElement behind the Dynamic Island when focusing inputs.
    if ((window.scrollY !== 0 || window.scrollX !== 0) && !zoomed) {
      window.scrollTo(0, 0);
    }

    if (zoomed) return;

    const next = computeKeyboardState({
      restingHeight: restingVvHeight,
      visualHeight: height,
      offsetTop: top,
      isEditableFocused: editable,
      wasOpen: keyboardOpen,
    });
    restingVvHeight = next.nextRestingHeight;

    if (next.open) {
      setPixelVariable('--viewport-height', height);
      setPixelVariable('--viewport-offset-top', top);
    } else {
      setPixelVariable('--viewport-offset-top', 0);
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

  update();
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener(
    'orientationchange',
    () => {
      restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
      schedule();
      window.setTimeout(schedule, 200);
    },
    { passive: true }
  );
  window.addEventListener('pageshow', schedule);
  document.addEventListener('visibilitychange', schedule);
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
