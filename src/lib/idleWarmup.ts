/**
 * Speculative imports run one at a time, only after the user has been quiet for a moment, and never while
 * typing. Safari has no `requestIdleCallback`, so the fallback waits for a quiet window instead of firing a
 * fixed 300 ms after first paint (when it evaluated ~1.8 MB of JavaScript during the first scroll/tap).
 */
export interface WarmupEnv {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  requestIdle?(fn: () => void, timeoutMs: number): unknown;
  cancelIdle?(handle: unknown): void;
  /** True while the user is typing or the page is hidden. */
  blocked(): boolean;
  /** Subscribes to user input; returns an unsubscribe function. */
  onInput(listener: () => void): () => void;
}

export interface WarmupOptions {
  /** Wait before the first task. */
  firstDelayMs?: number;
  /** Wait between tasks. */
  gapMs?: number;
  /** A task only starts after this long without touches, scrolling or key presses. */
  quietMs?: number;
  env?: WarmupEnv;
}

function browserEnv(): WarmupEnv {
  const idle = window.requestIdleCallback?.bind(window);
  const cancelIdle = window.cancelIdleCallback?.bind(window);
  return {
    now: () => performance.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    requestIdle: idle ? (fn, timeoutMs) => idle(fn, { timeout: timeoutMs }) : undefined,
    cancelIdle: cancelIdle ? (handle) => cancelIdle(handle as number) : undefined,
    blocked: () => {
      const active = document.activeElement;
      return document.hidden || (active instanceof HTMLElement && (active.isContentEditable || active.matches('input, textarea')));
    },
    onInput: (listener) => {
      const events = ['pointerdown', 'touchstart', 'touchmove', 'keydown', 'wheel', 'scroll'] as const;
      const options = { capture: true, passive: true } as const;
      for (const type of events) window.addEventListener(type, listener, options);
      return () => { for (const type of events) window.removeEventListener(type, listener, options); };
    },
  };
}

export function warmWhenIdle(tasks: Array<() => Promise<unknown>>, options: WarmupOptions = {}): () => void {
  const { firstDelayMs = 1500, gapMs = 1200, quietMs = 600 } = options;
  const env = options.env ?? browserEnv();
  let cancelled = false;
  let timer: unknown;
  let idleHandle: unknown;
  let next = 0;
  let lastInputAt = -Infinity;
  const stopInput = env.onInput(() => { lastInputAt = env.now(); });

  const schedule = (delayMs: number) => {
    if (cancelled || next >= tasks.length) return;
    timer = env.setTimer(() => {
      timer = undefined;
      if (cancelled) return;
      if (env.requestIdle) idleHandle = env.requestIdle(run, 4000);
      else run();
    }, delayMs);
  };
  const run = () => {
    idleHandle = undefined;
    if (cancelled) return;
    const sinceInput = env.now() - lastInputAt;
    if (env.blocked() || sinceInput < quietMs) {
      schedule(Math.max(300, quietMs - sinceInput));
      return;
    }
    void tasks[next++]().catch(() => {}).finally(() => schedule(gapMs));
  };
  schedule(firstDelayMs);
  return () => {
    cancelled = true;
    stopInput();
    if (timer !== undefined) env.clearTimer(timer);
    if (idleHandle !== undefined) env.cancelIdle?.(idleHandle);
  };
}
