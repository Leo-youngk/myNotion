export class ProviderStreamError extends Error {
  constructor(message: string, readonly partial = false) { super(message); }
}

export function requestWithTimeout<T>(promise: Promise<T>, signal: AbortSignal, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? new Error('请求已停止')); };
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    const timer = setTimeout(() => { cleanup(); reject(new ProviderStreamError(message)); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

export async function* iterateSse(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  if (!response.body) throw new ProviderStreamError('模型接口未返回内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const seen = new Set<string>();
  let buffer = '';
  let data: string[] = [];
  let eventId = '';
  let firstEvent = true;
  try {
    while (!signal.aborted) {
      const chunk = await requestWithTimeout(reader.read(), signal, firstEvent ? 125_000 : 95_000,
        firstEvent ? '等待模型首个响应超时' : '模型流式连接长时间无响应');
      if (chunk.done) {
        decoder.decode();
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 12_000_000) throw new ProviderStreamError('单个模型流事件过大');
      while (true) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match || (match[0] === '\r' && match.index === buffer.length - 1)) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === '') {
          if (data.length && (!eventId || !seen.has(eventId))) {
            if (eventId) {
              if (seen.size >= 4096) seen.delete(seen.values().next().value!);
              seen.add(eventId);
            }
            firstEvent = false;
            yield data.join('\n');
          }
          data = [];
          eventId = '';
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        } else if (line.startsWith('id:')) {
          eventId = line.slice(3).trim();
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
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
