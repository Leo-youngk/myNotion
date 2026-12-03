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

export async function* iterateSse(response: Response, signal: AbortSignal, options: { firstEventTimeoutMs?: number } = {}): AsyncGenerator<string> {
  if (!response.body) throw new ProviderStreamError('模型接口未返回内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let buffer = '';
  let data: string[] = [];
  let firstEvent = true;
  const firstEventDeadline = Date.now() + (options.firstEventTimeoutMs ?? 125_000);

  const consumeLine = (line: string): string | null => {
    if (line === '') {
      if (data.length) {
        const out = data.join('\n');
        data = [];
        firstEvent = false;
        return out;
      }
      data = [];
      return null;
    }
    if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    }
    return null;
  };

  try {
    while (!signal.aborted) {
      const chunk = await requestWithTimeout(
        reader.read(),
        signal,
        firstEvent ? Math.max(1, firstEventDeadline - Date.now()) : 95_000,
        firstEvent ? '等待模型首个响应超时' : '模型流式连接长时间无响应',
        !firstEvent,
      );
      if (chunk.done) {
        buffer += decoder.decode();
        while (buffer.length > 0) {
          const match = /\r\n|\n|\r/.exec(buffer);
          const line = match ? buffer.slice(0, match.index) : buffer;
          buffer = match ? buffer.slice(match.index + match[0].length) : '';
          const emitted = consumeLine(line);
          if (emitted !== null) yield emitted;
        }
        if (data.length) {
          firstEvent = false;
          yield data.join('\n');
          data = [];
        }
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 12_000_000) throw new ProviderStreamError('单个模型流事件过大', !firstEvent);
      while (true) {
        const match = /\r\n|\n|\r/.exec(buffer);
        if (!match || (match[0] === '\r' && match.index === buffer.length - 1)) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const emitted = consumeLine(line);
        if (emitted !== null) yield emitted;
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
