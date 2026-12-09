import { SseDataDecoder } from '../../src/lib/sse';
export class ProviderStreamError extends Error {
  constructor(message: string, readonly partial = false) { super(message); }
}

export function requestWithTimeout<T>(promise: Promise<T>, signal: AbortSignal, ms: number, message: string, partial = false): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? new Error('请求已停止')); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const timer = setTimeout(() => { cleanup(); reject(new ProviderStreamError(message, partial)); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

export async function* iterateSse(response: Response, signal: AbortSignal, options: { firstEventTimeoutMs?: number; maxQueueWaitMs?: number; idleTimeoutMs?: number } = {}): AsyncGenerator<string> {
  if (!response.body) throw new ProviderStreamError('模型接口未返回内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const frames = new SseDataDecoder();
  let firstEvent = true;
  const started = Date.now();
  const firstWait = options.firstEventTimeoutMs ?? 125_000;
  // A genuine SSE comment keeps a queued request alive, with a separate hard ceiling. Arbitrary bytes do not.
  const queueDeadline = started + (options.maxQueueWaitMs ?? 10 * 60_000);
  let deadline = Math.min(queueDeadline, started + firstWait);
  let commentTail = '';
  try {
    while (!signal.aborted) {
      const chunk = await requestWithTimeout(reader.read(), signal, firstEvent ? Math.max(1, deadline - Date.now()) : options.idleTimeoutMs ?? 95_000,
        firstEvent ? '等待模型首个响应超时' : '模型流式连接长时间无响应', !firstEvent);
      let payloads: string[];
      try {
        const decoded = decoder.decode(chunk.value, { stream: !chunk.done });
        if (firstEvent) {
          const lines = (commentTail + decoded).split(/\r\n|\n|\r/);
          commentTail = lines.pop()!.slice(-1024);
          if (lines.some((line) => line.startsWith(':'))) deadline = Math.min(queueDeadline, Date.now() + firstWait);
        }
        payloads = frames.push(decoded, chunk.done);
      }
      catch (error) { throw new ProviderStreamError(error instanceof Error ? error.message : '模型流解码失败', !firstEvent); }
      for (const payload of payloads) { firstEvent = false; yield payload; }
      if (chunk.done) break;
    }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function parseSseJson<T>(payload: string): T {
  try { return JSON.parse(payload) as T; }
  catch { throw new ProviderStreamError('模型流包含无法解析的事件', true); }
}

export function parseToolArguments(raw: unknown): Record<string, unknown> {
  const data = typeof raw === 'string' ? parseSseJson<unknown>(raw.trim() || '{}') : raw ?? {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ProviderStreamError('模型返回的工具参数无效', true);
  return data as Record<string, unknown>;
}
