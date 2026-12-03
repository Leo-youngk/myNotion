import { lazy, useCallback, useEffect, useLayoutEffect, useRef, type ComponentType } from 'react';

/**
 * Returns a function with a stable identity that always calls the latest `fn`.
 * Lets memoized children skip re-renders without stale-closure bugs.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

/**
 * Restores a scroll container's position from sessionStorage once, and saves it when scrolling
 * settles. Writing sessionStorage on every scroll event blocked the main thread during flings.
 */
export function usePersistedScroll<T extends HTMLElement>(key: string) {
  const ref = useRef<T | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    try {
      const saved = Number(sessionStorage.getItem(key) || '0');
      if (saved > 0) el.scrollTop = saved;
    } catch {
      // ignore
    }
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      try {
        sessionStorage.setItem(key, String(el.scrollTop));
      } catch {
        // ignore
      }
    };
  }, [key]);

  const onScroll = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const el = ref.current;
      if (!el) return;
      try {
        sessionStorage.setItem(key, String(el.scrollTop));
      } catch {
        // ignore
      }
    }, 140);
  }, [key]);

  return { ref, onScroll };
}

const RELOAD_FLAG = 'mynotion_chunk_reload_at';

/**
 * React.lazy that survives deploys: when an old build's chunk is gone (the PWA service worker
 * already moved to the new precache), retry once, then do a single page reload to pick up the
 * new build instead of crashing into the error boundary.
 */
export function lazyWithReload<T extends ComponentType<any>>(factory: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      return await factory();
    } catch (firstErr) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        return await factory();
      } catch {
        let last = 0;
        try {
          last = Number(sessionStorage.getItem(RELOAD_FLAG) || '0');
        } catch {
          // ignore
        }
        if (navigator.onLine !== false && Date.now() - last > 30_000) {
          try {
            sessionStorage.setItem(RELOAD_FLAG, String(Date.now()));
          } catch {
            // ignore
          }
          window.location.reload();
          // Keep Suspense pending while the reload happens.
          return new Promise<{ default: T }>(() => {});
        }
        throw firstErr;
      }
    }
  });
}
