/** A bounded, content-free trace. Never log keys, headers, payloads, deltas or thought signatures. */
export interface ProviderTraceContext { id: string; kind: 'app' | 'direct' | 'provider-test' | 'inline' }
export interface ProviderTraceEvent {
  id: string; kind: ProviderTraceContext['kind']; provider: string; model: string; endpoint: string;
  stage: string; elapsedMs: number; status?: number; code?: string; category?: string; upstreamStatus?: number;
}
export class ProviderRequestTrace {
  readonly started = Date.now();
  status?: number;
  headersMs?: number;
  firstEventMs?: number;
  firstTextMs?: number;
  stage = 'await_headers';
  constructor(readonly context: ProviderTraceContext, readonly provider: string, readonly model: string, readonly endpoint: string,
    private readonly sink: (event: ProviderTraceEvent) => void = (event) => console.info('provider_trace', JSON.stringify(event))) {
    this.emit('request');
  }
  emit(stage: string, extra: Pick<ProviderTraceEvent, 'status' | 'code' | 'category' | 'upstreamStatus'> = {}) {
    this.sink({ ...this.context, provider: this.provider, model: this.model, endpoint: this.endpoint, stage, elapsedMs: Date.now() - this.started, ...extra });
  }
  headers(status: number) { this.status = status; this.headersMs = Date.now() - this.started; this.stage = 'await_first_event'; this.emit('headers', { status }); }
  event() { if (this.firstEventMs === undefined) { this.firstEventMs = Date.now() - this.started; this.stage = 'stream'; this.emit('first_event'); } }
  text() { if (this.firstTextMs === undefined) { this.firstTextMs = Date.now() - this.started; this.emit('first_text'); } }
  error(code?: string, category?: string, upstreamStatus?: number) { this.emit('error:' + this.stage, { status: this.status, code, category, upstreamStatus }); }
}
export function safeProviderEndpoint(raw: string) {
  const url = new URL(raw); url.username = ''; url.password = ''; url.search = ''; url.hash = '';
  return url.href;
}
export function safeUpstreamError(raw: unknown) {
  const error = raw && typeof raw === 'object' && 'error' in raw ? (raw as { error: unknown }).error : raw;
  if (!error || typeof error !== 'object') return {};
  const item = error as { status?: unknown; code?: unknown; message?: unknown };
  const code = typeof item.status === 'string' && /^[A-Z_]{1,64}$/.test(item.status) ? item.status : undefined;
  const message = typeof item.message === 'string' ? item.message : '';
  const category = /schedul|调度/i.test(message) && /timeout|timed out|deadline|超时/i.test(message) ? 'upstream_schedule_timeout'
    : /quota|rate limit|resource.exhausted/i.test(message) ? 'upstream_quota'
    : /deadline|timed out|timeout/i.test(message) ? 'upstream_timeout' : undefined;
  return { code, category, upstreamStatus: typeof item.code === 'number' ? item.code : undefined };
}
