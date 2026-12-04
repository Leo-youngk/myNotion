/** Speculative imports yield between chunks and pause while the user types. */
export function warmWhenIdle(tasks: Array<() => Promise<unknown>>): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleId: number | undefined;
  let next = 0;
  const schedule = () => {
    if (cancelled || next >= tasks.length) return;
    if (window.requestIdleCallback) idleId = window.requestIdleCallback(run);
    else timer = setTimeout(run, 300);
  };
  const run = () => {
    if (cancelled) return;
    const active = document.activeElement;
    if (document.hidden || active instanceof HTMLElement && (active.isContentEditable || active.matches('input, textarea'))) {
      timer = setTimeout(schedule, 500);
      return;
    }
    void tasks[next++]().catch(() => {}).finally(schedule);
  };
  timer = setTimeout(schedule, 120);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idleId !== undefined) window.cancelIdleCallback?.(idleId);
  };
}
