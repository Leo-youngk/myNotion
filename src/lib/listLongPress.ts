import { useEffect, useMemo, type TouchEvent } from 'react';
import { useStableCallback } from './hooks';

interface TouchPoint {
  clientX: number;
  clientY: number;
}
interface TouchLike {
  touches: ArrayLike<TouchPoint>;
}

export interface LongPressController {
  start(event: TouchLike): void;
  move(event: TouchLike): void;
  cancel(): void;
  /** True once after a long press fired, so the click that ends the gesture can be swallowed. */
  consumeFired(): boolean;
}

const MOVE_TOLERANCE_PX = 10;

/** Touch long-press with a movement tolerance. Framework-free so it can be tested with fake timers. */
export function createLongPress(
  onFire: () => void,
  delayMs: number,
  timers: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): LongPressController {
  let timer: unknown = null;
  let origin: { x: number; y: number } | null = null;
  let fired = false;
  const cancel = () => {
    if (timer !== null) {
      timers.clear(timer);
      timer = null;
    }
    origin = null;
  };
  return {
    start(event) {
      cancel();
      if (event.touches.length !== 1) return;
      fired = false;
      origin = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      timer = timers.set(() => {
        timer = null;
        origin = null;
        fired = true;
        onFire();
      }, delayMs);
    },
    move(event) {
      if (!origin || event.touches.length !== 1) {
        cancel();
        return;
      }
      const dx = event.touches[0].clientX - origin.x;
      const dy = event.touches[0].clientY - origin.y;
      if (Math.hypot(dx, dy) > MOVE_TOLERANCE_PX) cancel();
    },
    cancel,
    consumeFired() {
      const was = fired;
      fired = false;
      return was;
    },
  };
}

/** One long-press implementation for every list row (Home pages, Chats threads). */
export function useLongPress(onFire: () => void, delayMs: number) {
  const fire = useStableCallback(onFire);
  const controller = useMemo(() => createLongPress(fire, delayMs), [fire, delayMs]);
  useEffect(() => controller.cancel, [controller]);
  return useMemo(
    () => ({
      onTouchStart: (event: TouchEvent) => controller.start(event),
      onTouchMove: (event: TouchEvent) => controller.move(event),
      onTouchEnd: controller.cancel,
      onTouchCancel: controller.cancel,
      consumeFired: controller.consumeFired,
    }),
    [controller],
  );
}
