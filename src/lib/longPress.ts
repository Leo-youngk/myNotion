import { useCallback, useEffect, useRef } from 'react';

const LONG_PRESS_MS = 460;
const MOVE_TOLERANCE_PX = 10;

/**
 * Long press (touch) and secondary click (desktop) for list rows. Scrolling past the tolerance cancels it,
 * and the click that ends a long press is swallowed so the row isn't also opened.
 */
export function useLongPress<T>(onLongPress: (target: T) => void) {
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;

  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  return useCallback((target: T) => ({
    onTouchStart: (event: React.TouchEvent) => {
      cancel();
      fired.current = false;
      if (event.touches.length !== 1) return;
      origin.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      timer.current = window.setTimeout(() => {
        timer.current = null;
        origin.current = null;
        fired.current = true;
        navigator.vibrate?.(10);
        callback.current(target);
      }, LONG_PRESS_MS);
    },
    onTouchMove: (event: React.TouchEvent) => {
      const start = origin.current;
      if (!start || event.touches.length !== 1) return cancel();
      if (Math.hypot(event.touches[0].clientX - start.x, event.touches[0].clientY - start.y) > MOVE_TOLERANCE_PX) cancel();
    },
    onTouchEnd: cancel,
    onTouchCancel: cancel,
    onContextMenu: (event: React.MouseEvent) => {
      event.preventDefault();
      cancel();
      if (fired.current) return;
      callback.current(target);
    },
    onClickCapture: (event: React.MouseEvent) => {
      if (!fired.current) return;
      fired.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  }), [cancel]);
}
