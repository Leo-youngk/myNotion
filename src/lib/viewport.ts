import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let keyboardOpen = false;
let probeEl: HTMLDivElement | null = null;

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

function isStandaloneIOSWithNotch(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIPhone = /iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 2 && Math.min(window.screen.width, window.screen.height) < 500);
  if (!isIPhone) return false;
  const standalone =
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone) ||
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
  const longestSide = Math.max(window.screen.width, window.screen.height);
  return standalone && longestSide >= 812;
}

/**
 * True full-screen viewport metrics (unaffected by iOS Standalone WebClip's truncated window.innerHeight).
 */
export function getViewportRect(): { width: number; height: number; safeTop: number; safeBottom: number } {
  if (typeof window === 'undefined') {
    return { width: 390, height: 844, safeTop: 0, safeBottom: 0 };
  }
  const rootEl = document.getElementById('root');
  const probe = ensureProbe();
  const rect = (!keyboardOpen && rootEl?.getBoundingClientRect()) || probe?.getBoundingClientRect();
  const width = Math.round(rect?.width || window.innerWidth || 390);
  const height = Math.round(rect?.height || window.innerHeight || 844);

  let safeTop = 0;
  let safeBottom = 0;
  if (probe) {
    const cs = window.getComputedStyle(probe);
    safeTop = parseFloat(cs.paddingTop) || 0;
    safeBottom = parseFloat(cs.paddingBottom) || 0;
  }
  const portrait = height >= width;
  if (portrait && isStandaloneIOSWithNotch()) {
    if (safeTop < 44) safeTop = 54;
    if (safeBottom < 20) safeBottom = 34;
  }
  return { width, height, safeTop, safeBottom };
}

export function installViewportController(): void {
  if (typeof window === 'undefined') return;
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;
  let restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
  let width = window.innerWidth;

  const setPixelVariable = (key: string, value: number) => {
    const px = `${Math.round(value)}px`;
    if (root.style.getPropertyValue(key) !== px) {
      root.style.setProperty(key, px);
    }
  };

  const syncSafeAreaFallbacks = () => {
    const probe = ensureProbe();
    if (!probe) return;
    const cs = window.getComputedStyle(probe);
    const envTop = parseFloat(cs.paddingTop) || 0;
    const envBottom = parseFloat(cs.paddingBottom) || 0;
    const probeRect = probe.getBoundingClientRect();
    const portrait = probeRect.height >= probeRect.width;

    if (portrait && isStandaloneIOSWithNotch()) {
      setPixelVariable('--safe-top-fallback', envTop < 44 ? 54 : 0);
      setPixelVariable('--safe-bottom-fallback', envBottom < 20 ? 34 : 0);
    } else {
      setPixelVariable('--safe-top-fallback', 0);
      setPixelVariable('--safe-bottom-fallback', 0);
    }
  };

  const update = () => {
    frame = 0;
    syncSafeAreaFallbacks();

    const editable = document.activeElement?.closest(
      'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), [contenteditable="true"]'
    );
    const height = Math.round(viewport?.height ?? window.innerHeight);
    const top = Math.max(0, Math.round(viewport?.offsetTop ?? 0));
    const zoomed = Math.abs((viewport?.scale ?? 1) - 1) > 0.02;

    if (Math.abs(window.innerWidth - width) > 2) {
      width = window.innerWidth;
      restingVvHeight = height;
    }
    if (!editable && !keyboardOpen && !zoomed) {
      restingVvHeight = Math.max(restingVvHeight, height);
      if (height >= restingVvHeight - 4) restingVvHeight = height;
    }

    // Prevent iOS WebKit from scrolling documentElement behind the Dynamic Island when focusing inputs.
    if ((window.scrollY !== 0 || window.scrollX !== 0) && !zoomed) {
      window.scrollTo(0, 0);
    }

    if (zoomed) return;

    const covered = restingVvHeight - height - top;
    const open = covered > (keyboardOpen ? 72 : 112) && Boolean(editable || keyboardOpen);

    if (open) {
      setPixelVariable('--viewport-height', height);
      setPixelVariable('--viewport-offset-top', top);
    } else {
      setPixelVariable('--viewport-offset-top', 0);
    }

    if (keyboardOpen !== open) {
      keyboardOpen = open;
      root.toggleAttribute('data-keyboard-open', open);
      if (!open) {
        restingVvHeight = height;
      }
      listeners.forEach((listener) => listener());
    }
  };

  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  update();
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('orientationchange', () => {
    restingVvHeight = Math.round(viewport?.height ?? window.innerHeight);
    schedule();
  }, { passive: true });
  window.addEventListener('pageshow', schedule);
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', () => {
    schedule();
    window.setTimeout(schedule, 120);
  });
  viewport?.addEventListener('resize', schedule, { passive: true });
  viewport?.addEventListener('scroll', schedule, { passive: true });
}
