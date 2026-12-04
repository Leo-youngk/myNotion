/** Opt-in measurements only: no DOM scans, text, input values, keys, prompts, IDs or URLs. */
export function installPerformanceDiagnostics() {
  if (typeof PerformanceObserver === 'undefined') return;
  const log = (value: object) => console.info('ui_latency', JSON.stringify(value));
  for (const type of ['event', 'longtask']) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (type === 'event') {
          const event = entry as PerformanceEventTiming;
          if (!event.interactionId) continue;
          log({ kind: 'interaction', event: event.name, durationMs: event.duration,
            inputDelayMs: event.processingStart - event.startTime,
            processingMs: event.processingEnd - event.processingStart,
            presentationMs: Math.max(0, event.startTime + event.duration - event.processingEnd) });
        } else log({ kind: 'longtask', durationMs: entry.duration });
      }
    }).observe({ type, durationThreshold: 16 } as PerformanceObserverInit);
  }
}
