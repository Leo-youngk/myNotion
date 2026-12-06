import { SseDataDecoder } from './sse';
export interface InlineAiPayload {
  mode: 'edit' | 'write';
  instruction: string;
  selection?: string;
  inlineOnly?: boolean;
  pageTitle?: string;
  before?: string;
  after?: string;
  history?: { role: 'user' | 'assistant'; content: string }[];
  modelRef?: string;
  sessionId?: string;
  /** Device IANA time zone so "今天" resolves correctly; the server validates it (default Asia/Shanghai). */
  timeZone?: string;
}

/** The device's IANA time zone, or undefined when the runtime can't tell. */
export function deviceTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export interface InlineAiHandlers {
  onStart?: (modelRef: string) => void;
  onDelta: (delta: string, fullText: string) => void;
  onDone: (finalText: string, elapsedMs: number) => void;
  onError: (message: string) => void;
}

/**
 * Streams an in-editor AI completion from /api/ai/complete (POST + SSE body).
 * Survives mobile/desktop app switching by seamlessly reconnecting to
 * /api/ai/complete/:jobId/events?afterOffset=... when the page returns to the foreground.
 * Returns an abort function that cancels both the client stream and the server job.
 */
export function streamInlineAi(payload: InlineAiPayload, handlers: InlineAiHandlers): () => void {
  // Stable for network retries; a deliberate retry / refinement starts a fresh invocation and ID.
  const requestId = 'inline-' + (globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
  const requestBody = JSON.stringify({ ...payload, requestId, timeZone: payload.timeZone ?? deviceTimeZone() });
  let activeController: AbortController | null = null;
  let cancelled = false;
  let full = '';
  let finished = false;
  let jobId: string | null = null;
  let resumeWaiterCleanup: (() => void) | null = null;

  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const waitUntilVisible = (): Promise<void> => {
    if (cancelled || !isHidden()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        cleanup();
        resolve();
      };
      const onVisibility = () => {
        if (!isHidden()) done();
      };
      const cleanup = () => {
        resumeWaiterCleanup = null;
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
        if (typeof window !== 'undefined') {
          window.removeEventListener('pageshow', done);
          window.removeEventListener('focus', done);
          window.removeEventListener('online', done);
        }
      };
      resumeWaiterCleanup = () => {
        cleanup();
        resolve();
      };
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pageshow', done);
      window.addEventListener('focus', done);
      window.addEventListener('online', done);
    });
  };

  const processChunk = (chunk: string) => {
    if (cancelled || finished) return;
    let ev: { type: string; jobId?: string; delta?: string; text?: string; error?: string; modelRef?: string; elapsedMs?: number };
    try {
      ev = JSON.parse(chunk);
    } catch {
      return;
    }
    if (cancelled || finished) return;
    if (ev.type === 'start') {
      if (ev.jobId) jobId = ev.jobId;
      handlers.onStart?.(ev.modelRef || '');
    } else if (ev.type === 'delta' && ev.delta) {
      full += ev.delta;
      handlers.onDelta(ev.delta, full);
    } else if (ev.type === 'done') {
      finished = true;
      handlers.onDone(ev.text ?? full, ev.elapsedMs ?? 0);
    } else if (ev.type === 'error') {
      finished = true;
      handlers.onError(ev.error || 'AI 生成失败');
    }
  };

  const consumeResponse = async (res: Response): Promise<boolean> => {
    if (!res.body) return false;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const frames = new SseDataDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (cancelled) break;
        for (const frame of frames.push(decoder.decode(value, { stream: !done }), done)) {
          if (!finished) processChunk(frame);
        }
        if (done || finished) break;
      }
      return finished;
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };

  const run = async () => {
    const startRequest = async () => {
      activeController = new AbortController();
      return fetch('/api/ai/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
        signal: activeController.signal,
      });
    };

    try {
      for (let startAttempt = 0; startAttempt < 3 && !cancelled; startAttempt++) {
        try {
          const res = await startRequest();
          if (!res.ok || !res.body) {
            const data = await res.json().catch(() => ({}) as { error?: string });
            if (!cancelled) {
              handlers.onError((data as { error?: string }).error || `请求失败 (${res.status})`);
            }
            return;
          }
          await consumeResponse(res);
          if (finished || jobId) break;
        } catch (error) {
          if (cancelled) return;
          if (jobId) break;
          if (startAttempt === 2) throw error;
        }
        // A lost start frame can be recovered by the same ID without starting another paid generation.
        if (isHidden()) await waitUntilVisible();
      }
    } catch (err) {
      if (cancelled) return;
      if (!jobId) {
        handlers.onError(err instanceof Error ? err.message : '网络连接失败');
        return;
      }
    }

    // If the stream dropped (e.g., iOS switched to another app), resume from the server-side job buffer.
    let attempt = 0;
    while (!finished && !cancelled && jobId && attempt < 6) {
      if (isHidden()) {
        await waitUntilVisible();
        if (cancelled || finished) return;
      } else if (attempt > 0) {
        await new Promise((r) => window.setTimeout(r, Math.min(4000, 350 * 2 ** (attempt - 1))));
        if (cancelled || finished) return;
      }
      attempt += 1;
      activeController = new AbortController();
      try {
        const res = await fetch(
          `/api/ai/complete/${encodeURIComponent(jobId)}/events?afterOffset=${full.length}`,
          { signal: activeController.signal }
        );
        if (res.status === 404 || res.status === 401) {
          const data = await res.json().catch(() => ({}) as { error?: string });
          if (!cancelled) handlers.onError((data as { error?: string }).error || '模型流提前中断，已保留收到的文本');
          return;
        }
        if (!res.ok || !res.body) continue;
        await consumeResponse(res);
      } catch {
        // Retry once back in foreground / online.
      }
    }

    if (!finished && !cancelled) {
      handlers.onError('模型流提前中断，已保留收到的文本');
    }
  };

  void run();
  return () => {
    cancelled = true;
    resumeWaiterCleanup?.();
    activeController?.abort();
    if (jobId && !finished) {
      void fetch(`/api/ai/complete/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        keepalive: true,
      }).catch(() => {});
    }
  };
}
