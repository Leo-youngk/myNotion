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
 * Returns an abort function. Deltas are delivered as soon as they arrive.
 */
export function streamInlineAi(payload: InlineAiPayload, handlers: InlineAiHandlers): () => void {
  const controller = new AbortController();
  let full = '';
  let finished = false;

  const run = async () => {
    let res: Response;
    try {
      res = await fetch('/api/ai/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, timeZone: payload.timeZone ?? deviceTimeZone() }),
        signal: controller.signal,
      });
    } catch (err) {
      if (!controller.signal.aborted) handlers.onError(err instanceof Error ? err.message : '网络连接失败');
      return;
    }
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}) as { error?: string });
      if (!controller.signal.aborted) {
        handlers.onError((data as { error?: string }).error || `请求失败 (${res.status})`);
      }
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const processChunk = (chunk: string) => {
      if (controller.signal.aborted) return;
      const line = chunk.split(/\r?\n/).find((l) => l.startsWith('data:'));
      if (!line) return;
      let ev: { type: string; delta?: string; text?: string; error?: string; modelRef?: string; elapsedMs?: number };
      try {
        ev = JSON.parse(line.slice(5).trim());
      } catch {
        return;
      }
      if (controller.signal.aborted) return;
      if (ev.type === 'start') handlers.onStart?.(ev.modelRef || '');
      else if (ev.type === 'delta' && ev.delta) {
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
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (controller.signal.aborted) break;
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const sepLen = buffer.startsWith('\r\n\r\n', idx) ? 4 : 2;
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + sepLen);
          processChunk(chunk);
        }
      }
      if (buffer.trim() && !controller.signal.aborted) {
        processChunk(buffer);
      }
      if (!finished && !controller.signal.aborted) handlers.onError('模型流提前中断，已保留收到的文本');
    } catch (err) {
      if (!controller.signal.aborted) handlers.onError(err instanceof Error ? err.message : '流式连接中断');
    }
  };

  void run();
  return () => controller.abort();
}
