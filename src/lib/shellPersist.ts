/**
 * Coalesces rapid "save the latest snapshot" calls into at most one write per `intervalMs`.
 * The first call writes immediately (so a cold offline start always has data); later calls keep only
 * the newest value and write once the interval has passed. `flush` writes right away (page hidden or
 * closing), `cancel` drops the pending value (logout must never be followed by a private-data write).
 */
export interface ThrottledWriter<T> {
  schedule(value: T): void;
  flush(): void;
  cancel(): void;
  readonly pending: boolean;
}

export interface ThrottledWriterOptions<T> {
  write: (value: T) => unknown;
  intervalMs: number;
  /** Return false to drop the value at write time (for example after logout). */
  canWrite?: () => boolean;
  /** Injectable for tests. */
  timers?: {
    set: (fn: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
  };
}

export function createThrottledWriter<T>({ write, intervalMs, canWrite, timers }: ThrottledWriterOptions<T>): ThrottledWriter<T> {
  const setTimer = timers?.set ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = timers?.clear ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let hasPending = false;
  let pendingValue: T | undefined;
  let wroteOnce = false;

  const emit = () => {
    if (!hasPending) return;
    const value = pendingValue as T;
    hasPending = false;
    pendingValue = undefined;
    if (canWrite && !canWrite()) return;
    wroteOnce = true;
    try {
      const result = write(value);
      if (result && typeof (result as Promise<unknown>).catch === 'function') (result as Promise<unknown>).catch(() => {});
    } catch {
      /* A failed cache write must never break the app. */
    }
  };
  const onTimer = () => {
    timer = null;
    emit();
  };

  return {
    schedule(value) {
      hasPending = true;
      pendingValue = value;
      if (!wroteOnce && timer === null) {
        emit();
        return;
      }
      if (timer === null) timer = setTimer(onTimer, intervalMs);
    },
    flush() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      emit();
    },
    cancel() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      hasPending = false;
      pendingValue = undefined;
      wroteOnce = false;
    },
    get pending() {
      return hasPending;
    },
  };
}

/** Stable id-set key: lets a memo keep the same Set while unrelated thread fields change. */
export function joinIds(ids: Iterable<string>): string {
  let out = '';
  for (const id of ids) out += out ? `\u0000${id}` : id;
  return out;
}

export function splitIds(key: string): string[] {
  return key ? key.split('\u0000') : [];
}
