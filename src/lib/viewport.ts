import { useEffect, useState } from 'react';

export interface ViewportMetrics {
  height: number;
  offsetTop: number;
  keyboardHeight: number;
  isKeyboardOpen: boolean;
}

/**
 * Shared VisualViewport hook following iPhone PWA layout contract:
 * coalesces resize/scroll via rAF, derives visible bottom once without double-insetting.
 */
export function useVisualViewport(): ViewportMetrics {
  const [metrics, setMetrics] = useState<ViewportMetrics>(() => ({
    height: typeof window !== 'undefined' ? Math.round(window.visualViewport?.height || window.innerHeight) : 844,
    offsetTop: 0,
    keyboardHeight: 0,
    isKeyboardOpen: false,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let rafId: number | null = null;
    let lastAppliedHeight = -1;
    let lastAppliedKb = -1;

    const update = () => {
      rafId = null;
      const vv = window.visualViewport;
      const innerH = window.innerHeight;
      const height = vv ? Math.round(vv.height) : innerH;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const keyboardHeight = Math.max(0, Math.round(innerH - height - offsetTop));
      const isKeyboardOpen = keyboardHeight > 120;

      // Ignore 1px iOS Safari rubber-band subpixel jitter to avoid full-tree relayout
      if (lastAppliedHeight !== -1 && Math.abs(height - lastAppliedHeight) <= 1 && Math.abs(keyboardHeight - lastAppliedKb) <= 1) {
        return;
      }

      if (height !== lastAppliedHeight) {
        lastAppliedHeight = height;
        document.documentElement.style.setProperty('--app-height', `${height}px`);
      }
      if (keyboardHeight !== lastAppliedKb) {
        lastAppliedKb = keyboardHeight;
        document.documentElement.style.setProperty('--keyboard-offset', `${keyboardHeight}px`);
      }

      setMetrics((prev) => {
        if (
          prev.height === height &&
          prev.offsetTop === offsetTop &&
          prev.keyboardHeight === keyboardHeight &&
          prev.isKeyboardOpen === isKeyboardOpen
        ) {
          return prev;
        }
        return { height, offsetTop, keyboardHeight, isKeyboardOpen };
      });
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(update);
    };

    update();
    window.addEventListener('resize', schedule, { passive: true });
    window.visualViewport?.addEventListener('resize', schedule, { passive: true });
    window.visualViewport?.addEventListener('scroll', schedule, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, []);

  return metrics;
}
