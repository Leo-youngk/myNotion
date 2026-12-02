import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let keyboardOpen = false;

export function useKeyboardOpen(): boolean {
  return useSyncExternalStore(subscribe, () => keyboardOpen, () => false);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function installViewportController(): void {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let frame = 0;
  let fullHeight = window.innerHeight;
  let width = window.innerWidth;

  const update = () => {
    frame = 0;
    const editable = document.activeElement?.closest('textarea, input, [contenteditable="true"]');
    const height = Math.round(viewport?.height ?? window.innerHeight);
    const top = Math.max(0, Math.round(viewport?.offsetTop ?? 0));
    const zoomed = Math.abs((viewport?.scale ?? 1) - 1) > 0.02;
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      fullHeight = window.innerHeight;
    }
    if (!editable && !keyboardOpen && !zoomed) fullHeight = window.innerHeight;
    // During user zoom the browser owns panning and scaling. Keep the original layout.
    if (zoomed) return;
    const covered = Math.max(fullHeight, window.innerHeight) - height - top;
    const open = covered > (keyboardOpen ? 70 : 115) && Boolean(editable || keyboardOpen);
    const setPixelVariable = (key: string, value: number) => {
      const px = value + 'px';
      if (root.style.getPropertyValue(key) !== px) root.style.setProperty(key, px);
    };
    setPixelVariable('--viewport-height', height);
    setPixelVariable('--viewport-offset-top', top);
    if (keyboardOpen !== open) {
      keyboardOpen = open;
      root.toggleAttribute('data-keyboard-open', open);
      listeners.forEach((listener) => listener());
    }
  };
  const schedule = () => {
    if (!frame) frame = window.requestAnimationFrame(update);
  };

  update();
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('orientationchange', schedule, { passive: true });
  window.addEventListener('pageshow', schedule);
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('focusin', schedule);
  document.addEventListener('focusout', schedule);
  viewport?.addEventListener('resize', schedule, { passive: true });
  viewport?.addEventListener('scroll', schedule, { passive: true });
}
