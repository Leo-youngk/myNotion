import { useSyncExternalStore } from 'react';

export interface ViewportMetrics {
  height: number;
  offsetTop: number;
  keyboardHeight: number;
  keyboardOpen: boolean;
  safeTop: number;
  safeBottom: number;
}

const listeners = new Set<() => void>();
let keyboardOpen = false;
let currentMetrics: ViewportMetrics = {
  height: typeof window !== 'undefined' ? Math.round(window.visualViewport?.height ?? window.innerHeight) : 844,
  offsetTop: 0,
  keyboardHeight: 0,
  keyboardOpen: false,
  safeTop: 0,
  safeBottom: 0,
};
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
  /**
   * The Home Screen app draws under a translucent status bar (it was installed while the page
   * still asked for black-translucent). Inferred from a non-zero top inset when omitted.
   */
  translucent?: boolean;
}

export interface SafeAreaComputation {
  isStandaloneFaceIdIPhone: boolean;
  safeTopFallback: number;
  safeBottomFallback: number;
  effectiveSafeTop: number;
  effectiveSafeBottom: number;
}

function isTranslucentStandalone(env: IOSDeviceEnv): boolean {
  return env.translucent ?? env.envTop > 20;
}

/**
 * Pure safe-area resolver for Face ID / Dynamic Island iPhones running in Standalone PWA mode.
 * Use native insets whenever available. Translucent installs can report zero at startup; opaque
 * installs (no black-translucent key) start below the status bar and genuinely have no top inset.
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

  const safeTopFallback = env.envTop === 0 && isTranslucentStandalone(env) ? minTop : 0;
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
 * Computes full keyboard + VisualViewport metrics used by sheets, modals, and composers.
 */
export function computeKeyboardMetrics(params: {
  restingHeight: number;
  visualHeight: number;
  layoutHeight: number;
  offsetTop: number;
  isEditableFocused: boolean;
  wasOpen: boolean;
  blurSettled?: boolean;
}): {
  open: boolean;
  nextRestingHeight: number;
  keyboardHeight: number;
  viewportHeight: number;
  viewportOffsetTop: number;
} {
  const state = computeKeyboardState(params);
  const viewportHeight = Math.max(160, Math.round(params.visualHeight));
  const viewportOffsetTop = state.open ? Math.max(0, Math.round(params.offsetTop)) : 0;
  const keyboardHeight = state.open
    ? Math.max(0, Math.round(Math.max(params.layoutHeight, state.nextRestingHeight) - viewportHeight))
    : 0;
  return {
    open: state.open,
    nextRestingHeight: state.nextRestingHeight,
    keyboardHeight,
    viewportHeight,
    viewportOffsetTop,
  };
}

/**
 * Computes the maximum safe height for a modal/sheet inside the current visual viewport,
 * guaranteeing Dynamic Island / status-bar clearance at top and full visibility above the keyboard.
 */
export function computeSheetMaxHeight(params: {
  viewportHeight: number;
  safeTop: number;
  keyboardOpen: boolean;
  isDesktop?: boolean;
  preferredRatio?: number;
}): number {
  const { viewportHeight, safeTop, keyboardOpen, isDesktop = false, preferredRatio = 0.88 } = params;
  const topClearance = isDesktop ? 32 : Math.max(12, Math.round(safeTop) + 8);
  const available = Math.max(180, Math.round(viewportHeight) - topClearance);
  if (keyboardOpen) {
    // When keyboard is open, use nearly all available visual height above keyboard so header + input + CTA stay visible.
    return Math.max(180, available - 4);
  }
  const capped = Math.round(Math.min(available, viewportHeight * preferredRatio));
  return Math.max(220, capped);
}

/**
 * Ensures the currently focused input/textarea stays visible inside a scrollable sheet container
 * without interrupting IME composition or jittering when already comfortably in view.
 */
export function scrollFocusedFieldIntoView(
  scrollContainer: HTMLElement | null,
  field: HTMLElement | null,
  isComposing = false,
): void {
  if (!scrollContainer || !field || isComposing) return;
  if (!scrollContainer.contains(field)) return;
  const containerRect = scrollContainer.getBoundingClientRect();
  const fieldRect = field.getBoundingClientRect();
  const padding = 20;
  if (fieldRect.top >= containerRect.top + padding && fieldRect.bottom <= containerRect.bottom - padding) {
    return;
  }
  const deltaBottom = fieldRect.bottom - (containerRect.bottom - padding);
  const deltaTop = fieldRect.top - (containerRect.top + padding);
  if (deltaBottom > 0) {
    scrollContainer.scrollTop += deltaBottom;
  } else if (deltaTop < 0) {
    scrollContainer.scrollTop += deltaTop;
  }
}

/**
 * Native Notion iOS dock: the 48pt capsules end 29pt above the glass on Face ID iPhones.
 * Matches CSS `--dock-bottom: max(12px, calc(var(--safe-bottom) - 5px))`.
 */
export function computeDockBottomPx(safeBottom: number, isKeyboardOpen: boolean): number {
  if (isKeyboardOpen) return 6;
  return Math.max(12, Math.round(safeBottom) - 5);
}

/**
 * Detects the iOS Standalone WebClip bug where `innerHeight` / `#root` height is truncated by
 * the status bar height (~47-62pt) on cold launch or after dismissing the software keyboard.
 * Only translucent installs are affected: an opaque status bar legitimately takes that height.
 * Returns the physical portrait screen height in px when an explicit `--app-height` override
 * is needed, or `null` to let CSS drive the height naturally.
 */
export function computeStandaloneAppHeight(
  env: IOSDeviceEnv,
  measuredHeight: number,
  isKeyboardOpen: boolean,
): number | null {
  if (isKeyboardOpen || !env.portrait) return null;
  if (!isTranslucentStandalone(env)) return null;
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

/** The only place components read the visual viewport (docs/VIEWPORT.md, rule V3). */
export function readVisualViewport(): { top: number; height: number; width: number; layoutHeight: number; layoutWidth: number } {
  if (typeof window === 'undefined') return { top: 0, height: 844, width: 390, layoutHeight: 844, layoutWidth: 390 };
  const vv = window.visualViewport;
  return { top: vv?.offsetTop ?? 0, height: vv?.height ?? window.innerHeight, width: vv?.width ?? window.innerWidth,
    layoutHeight: window.innerHeight, layoutWidth: window.innerWidth };
}

/** Viewport geometry changes (resize, keyboard, visual viewport pan). Returns the unsubscribe function. */
export function subscribeVisualViewport(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const vv = window.visualViewport;
  window.addEventListener('resize', listener);
  vv?.addEventListener('resize', listener);
  vv?.addEventListener('scroll', listener);
  return () => {
    window.removeEventListener('resize', listener);
    vv?.removeEventListener('resize', listener);
    vv?.removeEventListener('scroll', listener);
  };
}

export function useKeyboardOpen(): boolean {
  return useSyncExternalStore(subscribe, () => keyboardOpen, () => false);
}

export function useViewportMetrics(): ViewportMetrics {
  return useSyncExternalStore(subscribe, () => currentMetrics, () => currentMetrics);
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

const STATUSBAR_KEY = 'mynotion_statusbar';

function rememberedTranslucent(): boolean {
  try {
    return localStorage.getItem(STATUSBAR_KEY) === 'translucent';
  } catch {
    return false;
  }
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
    translucent: standalone && (envTop > 20 || rememberedTranslucent()),
  };
}

/** iPhone Dynamic Type body size relative to the 17pt default, so lists match native Notion. */
function syncDynamicType(): void {
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 2);
  if (!isIOS || !document.body) return;
  const el = document.createElement('div');
  el.style.cssText = 'position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;font:-apple-system-body';
  document.body.appendChild(el);
  const size = parseFloat(window.getComputedStyle(el).fontSize) || 17;
  el.remove();
  const scale = Math.min(1.35, Math.max(0.82, size / 17)).toFixed(3);
  if (document.documentElement.style.getPropertyValue('--dt-scale') !== scale) {
    document.documentElement.style.setProperty('--dt-scale', scale);
  }
}

const EDITABLE_SELECTOR =
  'textarea:not([readonly]), input:not([readonly]):is(:not([type]), [type="text"], [type="search"], [type="email"], [type="url"], [type="tel"], [type="number"], [type="password"])';

/**
 * Input positioning rule (docs/VIEWPORT.md): once the keyboard has resized #root, the focused field (or the caret
 * inside a contenteditable) must be inside the frame. The window scroll is reset on purpose (see installViewportController),
 * which also undoes WebKit's own scroll-into-view, so this scrolls the nearest scrollable ancestor instead.
 * Fields that are already visible are left alone.
 */
export function revealFocusedField(margin = 12): number {
  if (typeof document === 'undefined') return 0;
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !(el.isContentEditable || el.matches(EDITABLE_SELECTOR))) return 0;
  const root = document.getElementById('root');
  const frame = root?.getBoundingClientRect();
  if (!root || !frame || frame.height <= 0) return 0;
  let target = el.getBoundingClientRect();
  if (el.isContentEditable) {
    const selection = window.getSelection();
    const caret = selection && selection.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
    if (caret && (caret.height || caret.width)) target = caret;
  }
  const below = target.bottom - (frame.bottom - margin);
  const above = frame.top + margin - target.top;
  const delta = below > 0 ? (target.height > frame.height ? -above : below) : above > 0 ? -above : 0;
  if (!delta) return 0;
  for (let node = el.parentElement; node && node !== root; node = node.parentElement) {
    const overflow = window.getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) {
      const before = node.scrollTop;
      node.scrollTop = before + delta;
      return node.scrollTop - before;
    }
  }
  return 0;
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
  let lastRevealHeight = -1;
  let width = window.innerWidth;
  const standalone = window.matchMedia('(display-mode: standalone)');

  const setPixelVariable = (key: string, value: number) => {
    const px = `${Math.round(value)}px`;
    if (root.style.getPropertyValue(key) !== px) {
      root.style.setProperty(key, px);
    }
  };

  let lastSafeTop = 0;
  let lastSafeBottom = 0;

  const publishMetrics = (nextMetrics: ViewportMetrics) => {
    if (
      currentMetrics.height === nextMetrics.height &&
      currentMetrics.offsetTop === nextMetrics.offsetTop &&
      currentMetrics.keyboardHeight === nextMetrics.keyboardHeight &&
      currentMetrics.keyboardOpen === nextMetrics.keyboardOpen &&
      currentMetrics.safeTop === nextMetrics.safeTop &&
      currentMetrics.safeBottom === nextMetrics.safeBottom
    ) {
      return;
    }
    currentMetrics = nextMetrics;
    listeners.forEach((listener) => listener());
  };

  const syncSafeAreaFallbacks = () => {
    const probe = ensureProbe();
    const env = readCurrentEnv(probe);
    const computed = computeSafeAreaInsets(env);
    lastSafeTop = computed.effectiveSafeTop;
    lastSafeBottom = computed.effectiveSafeBottom;
    const isIOS = /iPhone|iPad|iPod/.test(env.ua) || (/Macintosh/.test(env.ua) && env.maxTouchPoints > 2);
    root.toggleAttribute('data-ios', isIOS);

    if (env.standalone && computed.isStandaloneFaceIdIPhone) {
      if (env.envTop > 20) {
        try {
          localStorage.setItem(STATUSBAR_KEY, 'translucent');
        } catch {
          /* storage disabled */
        }
      }
      const mode = env.translucent ? 'translucent' : 'opaque';
      if (root.getAttribute('data-statusbar') !== mode) root.setAttribute('data-statusbar', mode);
    }

    setPixelVariable('--safe-top-fallback', computed.safeTopFallback);
    setPixelVariable('--safe-bottom-fallback', computed.safeBottomFallback);
    syncDynamicType();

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
    const editable = focused instanceof HTMLElement && (focused.isContentEditable || focused.matches(EDITABLE_SELECTOR));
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
    const next = computeKeyboardMetrics({
      restingHeight: restingVvHeight,
      visualHeight: height,
      layoutHeight: window.innerHeight,
      offsetTop: top,
      isEditableFocused: editable,
      wasOpen: keyboardOpen,
      blurSettled,
    });
    restingVvHeight = next.nextRestingHeight;

    if (next.open) {
      setPixelVariable('--viewport-height', next.viewportHeight);
      setPixelVariable('--viewport-offset-top', next.viewportOffsetTop);
      setPixelVariable('--keyboard-height', next.keyboardHeight);
    } else {
      root.style.removeProperty('--viewport-height');
      root.style.removeProperty('--viewport-offset-top');
      setPixelVariable('--keyboard-height', 0);
    }

    const wasOpen = keyboardOpen;
    if (wasOpen !== next.open) {
      keyboardOpen = next.open;
      root.toggleAttribute('data-keyboard-open', next.open);
    }
    // After the frame shrinks for the keyboard (or changes while it is open), keep the field being typed in visible.
    if (next.open && (!wasOpen || height !== lastRevealHeight)) {
      lastRevealHeight = height;
      window.requestAnimationFrame(() => revealFocusedField());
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

    publishMetrics({
      height: next.viewportHeight,
      offsetTop: next.viewportOffsetTop,
      keyboardHeight: next.keyboardHeight,
      keyboardOpen: next.open,
      safeTop: lastSafeTop,
      safeBottom: next.open ? 0 : lastSafeBottom,
    });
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
  // env(safe-area-inset-*) can read 0 for the first few hundred ms of a cold start (WebKit 191872).
  window.setTimeout(refresh, 350);
  window.setTimeout(refresh, 1200);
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
    // Moving between fields with the keyboard already up: the frame stays, the target moves.
    if (keyboardOpen) window.setTimeout(() => revealFocusedField(), 60);
    // #root is in normal flow (see index.css), so undo iOS's document scroll on focus right away;
    // the keyboard layout itself comes from --viewport-height / --viewport-offset-top.
    for (const delay of [0, 16, 50, 100, 200]) {
      window.setTimeout(() => {
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
      }, delay);
    }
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
