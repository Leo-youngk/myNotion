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
  blurSettled?: boolean;
}): { open: boolean; nextRestingHeight: number } {
  const { restingHeight, visualHeight, layoutHeight, isEditableFocused, wasOpen, blurSettled } = params;
  // Once focus has left editable elements and either the visual viewport matches layoutHeight
  // (no overlay keyboard remains — e.g. Safari chrome expanded or WebClip truncated height)
  // or the post-blur settle window elapsed, release keyboardOpen and re-baseline restingHeight.
  if (!isEditableFocused && wasOpen && (blurSettled || layoutHeight - visualHeight <= 16)) {
    return { open: false, nextRestingHeight: visualHeight };
  }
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
 * Matches CSS `--dock-bottom: max(8px, calc(var(--safe-bottom) - 22px))`.
 */
export function computeDockBottomPx(safeBottom: number, isKeyboardOpen: boolean): number {
  if (isKeyboardOpen) return 6;
  return Math.max(8, Math.round(safeBottom) - 22);
}

/**
 * Detects the iOS Standalone WebClip bug where `innerHeight` / `#root` height is truncated by
 * the status bar height (~47-62pt) on cold launch or after dismissing the software keyboard.
 * Returns the physical portrait screen height in px when an explicit `--app-height` override
 * is needed, or `null` to let CSS `100vh`/`100dvh` drive the height naturally.
 */
export function computeStandaloneAppHeight(
  env: IOSDeviceEnv,
  measuredHeight: number,
  isKeyboardOpen: boolean,
): number | null {
  if (isKeyboardOpen || !env.portrait) return null;
  const { isStandaloneFaceIdIPhone } = computeSafeAreaInsets(env);
  if (!isStandaloneFaceIdIPhone) return null;
  const expectedHeight = Math.max(env.screenWidth, env.screenHeight);
  if (expectedHeight < 812) return null;
  const deficit = expectedHeight - measuredHeight;
  if (deficit > 10 && deficit <= 110) {
    return expectedHeight;
  }
  return null;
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
    safeTop: computed.effectiveSafeTop,
    safeBottom: keyboardOpen ? 0 : computed.effectiveSafeBottom,
  };
}

export function installViewportController(): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;
  let needsSafeAreaSync = true;
  let blurAt = 0;
  let blurTimer1 = 0;
  let blurTimer2 = 0;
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
    const env = readCurrentEnv(probe);
    const computed = computeSafeAreaInsets(env);

    setPixelVariable('--safe-top-fallback', computed.safeTopFallback);
    setPixelVariable('--safe-bottom-fallback', computed.safeBottomFallback);

    const rootHeight = document.getElementById('root')?.getBoundingClientRect().height || window.innerHeight;
    const measured = Math.min(window.innerHeight, Math.round(rootHeight));
    const lockedHeight = computeStandaloneAppHeight(env, measured, keyboardOpen);
    if (lockedHeight !== null) {
      setPixelVariable('--app-height', lockedHeight);
    } else if (!keyboardOpen) {
      root.style.removeProperty('--app-height');
    }
  };

  const update = () => {
    frame = 0;
    const shouldSyncSafeArea = needsSafeAreaSync;
    needsSafeAreaSync = false;

    const focused = document.activeElement;
    const editable = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches(
      'textarea:not([readonly]), input:not([readonly]):is(:not([type]), [type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="number"], [type="password"])'
    ));
    if (editable) blurAt = 0;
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

    const blurSettled = !editable && blurAt > 0 && performance.now() - blurAt >= 320;
    const next = computeKeyboardState({
      restingHeight: restingVvHeight,
      visualHeight: height,
      layoutHeight: window.innerHeight,
      isEditableFocused: editable,
      wasOpen: keyboardOpen,
      blurSettled,
    });
    restingVvHeight = next.nextRestingHeight;

    if (next.open) {
      setPixelVariable('--viewport-height', height);
      setPixelVariable('--viewport-offset-top', top);
    } else {
      root.style.removeProperty('--viewport-height');
      root.style.removeProperty('--viewport-offset-top');
    }

    const wasOpen = keyboardOpen;
    if (wasOpen !== next.open) {
      keyboardOpen = next.open;
      root.toggleAttribute('data-keyboard-open', next.open);
      listeners.forEach((listener) => listener());
    }

    // Re-sync standalone full-screen height only when needed (never on every visualViewport scroll frame).
    if (!next.open && (wasOpen || shouldSyncSafeArea)) {
      syncSafeAreaFallbacks();
      if (wasOpen) {
        window.clearTimeout(blurTimer1);
        window.clearTimeout(blurTimer2);
        blurTimer1 = window.setTimeout(() => {
          window.scrollTo(0, 0);
          syncSafeAreaFallbacks();
        }, 160);
        blurTimer2 = window.setTimeout(() => {
          window.scrollTo(0, 0);
          syncSafeAreaFallbacks();
        }, 340);
      }
    }
  };

  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  const refresh = () => {
    needsSafeAreaSync = true;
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
  document.addEventListener('focusin', () => {
    blurAt = 0;
    schedule();
  });
  document.addEventListener('focusout', () => {
    blurAt = performance.now();
    schedule();
    window.clearTimeout(blurTimer1);
    window.clearTimeout(blurTimer2);
    blurTimer1 = window.setTimeout(refresh, 160);
    blurTimer2 = window.setTimeout(refresh, 340);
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

  // Only attach a non-passive touchmove listener while 2+ fingers are down so single-finger scrolling
  // stays on the compositor's passive fast path at 120Hz.
  let pinchBlocking = false;
  const blockPinchTouchMove = (event: TouchEvent) => {
    if (event.touches.length > 1 && !isZoomAllowedTarget(event.target)) {
      event.preventDefault();
    }
  };
  const detachPinchBlocker = (event: TouchEvent) => {
    if (pinchBlocking && event.touches.length <= 1) {
      pinchBlocking = false;
      document.removeEventListener('touchmove', blockPinchTouchMove);
    }
  };
  document.addEventListener(
    'touchstart',
    (event: TouchEvent) => {
      if (!pinchBlocking && event.touches.length > 1) {
        pinchBlocking = true;
        document.addEventListener('touchmove', blockPinchTouchMove, { passive: false });
      }
    },
    { passive: true },
  );
  document.addEventListener('touchend', detachPinchBlocker, { passive: true });
  document.addEventListener('touchcancel', detachPinchBlocker, { passive: true });

  // Also block accidental trackpad pinch-zoom when launched as an installed standalone PWA
  window.addEventListener(
    'wheel',
    (event: WheelEvent) => {
      if (!event.ctrlKey || isZoomAllowedTarget(event.target)) return;
      const isStandalone =
        Boolean((navigator as Navigator & { standalone?: boolean }).standalone) ||
        Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
      if (isStandalone) {
        event.preventDefault();
      }
    },
    { passive: false }
  );
}
