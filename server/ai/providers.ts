import { GoogleGenAI, type Content, type Part } from '@google/genai';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import type {
  ModelOption,
  ProviderMetadata,
  ProviderProtocol,
  ToolReceipt,
} from '../../src/types/workspace';
import { validateSafeExternalUrl } from '../../src/lib/workspaceLogic';
import type { WorkspaceStore } from '../db/store';
import {
  ANTHROPIC_TOOLS_SCHEMA,
  executeWorkspaceTool,
  GEMINI_TOOL_DECLARATIONS,
  OPENAI_TOOLS_SCHEMA,
} from './tools';

export interface ProviderTestResult {
  ok: boolean;
  protocol: ProviderProtocol;
  latencyMs: number;
  message: string;
  detectedModels?: string[];
  capabilities?: {
    streaming: boolean;
    tools: boolean;
    vision: boolean;
  };
}

// ---------------------------------------------------------------------------
// Provider registry
// ---------------------------------------------------------------------------

interface ProviderDef {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  envVarHint: string;
  apiKey: () => string | undefined;
  baseUrl: () => string;
  models: () => string[];
  vision: boolean;
  contextWindow: number;
  /** Route through the local HTTP proxy (MYNOTION_PROXY / HTTPS_PROXY) when one is set. */
  proxied?: boolean;
}

let proxyAgent: ProxyAgent | null | undefined;
function getProxyAgent(): ProxyAgent | null {
  if (proxyAgent !== undefined) return proxyAgent;
  const url = env('MYNOTION_PROXY') || env('HTTPS_PROXY') || env('https_proxy') || env('HTTP_PROXY') || env('http_proxy');
  proxyAgent = url ? new ProxyAgent(url) : null;
  return proxyAgent;
}

/** fetch() that honours the provider's proxy setting. Domestic providers stay direct for lower latency. */
function providerFetch(def: ProviderDef, url: string, init: RequestInit): Promise<Response> {
  const agent = def.proxied ? getProxyAgent() : null;
  if (!agent) return fetch(url, init);
  return undiciFetch(url, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent }) as unknown as Promise<Response>;
}

function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

function parseModelList(envVal: string | undefined, fallback: string[]): string[] {
  if (!envVal || !envVal.trim()) return fallback;
  return envVal
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const PROVIDERS: ProviderDef[] = [
  {
    id: 'opencode_go',
    name: 'OpenCode Go',
    protocol: 'openai_compatible',
    envVarHint: 'OPENCODE_GO_API_KEY',
    apiKey: () => env('OPENCODE_GO_API_KEY'),
    baseUrl: () => env('OPENCODE_GO_BASE_URL') || 'https://opencode.ai/zen/go/v1',
    models: () =>
      parseModelList(process.env.OPENCODE_GO_MODELS, [
        'deepseek-v4.1-flash',
        'deepseek-v4-pro',
        'kimi-k3',
        'glm-5.3',
        'glm-5.3-flash',
      ]),
    vision: true,
    contextWindow: 1000000,
    proxied: true,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai_compatible',
    envVarHint: 'DEEPSEEK_API_KEY',
    apiKey: () => env('DEEPSEEK_API_KEY'),
    baseUrl: () => env('DEEPSEEK_BASE_URL') || 'https://api.deepseek.com/v1',
    models: () => parseModelList(process.env.DEEPSEEK_MODELS, ['deepseek-chat', 'deepseek-reasoner']),
    vision: false,
    contextWindow: 128000,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai_compatible',
    envVarHint: 'OPENROUTER_API_KEY',
    apiKey: () => env('OPENROUTER_API_KEY'),
    baseUrl: () => env('OPENROUTER_BASE_URL') || 'https://openrouter.ai/api/v1',
    models: () =>
      parseModelList(process.env.OPENROUTER_MODELS, [
        'anthropic/claude-sonnet-4.5',
        'google/gemini-2.5-flash',
        'openai/gpt-4.1-mini',
      ]),
    vision: true,
    contextWindow: 200000,
    proxied: true,
  },
  {
    id: 'gemini',
    name: 'Gemini 原生协议',
    protocol: 'gemini',
    envVarHint: 'GEMINI_API_KEY',
    apiKey: () => {
      const k = env('GEMINI_API_KEY');
      return k && k !== 'MY_GEMINI_API_KEY' ? k : undefined;
    },
    baseUrl: () => 'generativelanguage.googleapis.com (服务端内置)',
    models: () => parseModelList(process.env.GEMINI_MODELS, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']),
    vision: true,
    contextWindow: 1000000,
  },
  {
    id: 'openai',
    name: 'OpenAI 原生协议',
    protocol: 'openai',
    envVarHint: 'OPENAI_API_KEY',
    apiKey: () => env('OPENAI_API_KEY'),
    baseUrl: () => env('OPENAI_BASE_URL') || 'https://api.openai.com/v1',
    models: () => parseModelList(process.env.OPENAI_MODELS, ['gpt-4o', 'gpt-4o-mini']),
    vision: true,
    contextWindow: 128000,
    proxied: true,
  },
  {
    id: 'openai_compatible',
    name: 'OpenAI Compatible 网关',
    protocol: 'openai_compatible',
    envVarHint: 'OPENAI_COMPAT_API_KEY / OPENAI_COMPAT_BASE_URL',
    apiKey: () => (env('OPENAI_COMPAT_BASE_URL') ? env('OPENAI_COMPAT_API_KEY') : undefined),
    baseUrl: () => env('OPENAI_COMPAT_BASE_URL') || '',
    models: () => parseModelList(process.env.OPENAI_COMPAT_MODELS, ['deepseek-chat', 'qwen-max']),
    vision: false,
    contextWindow: 64000,
  },
  {
    id: 'anthropic',
    name: 'Anthropic Messages 协议',
    protocol: 'anthropic',
    envVarHint: 'ANTHROPIC_API_KEY',
    apiKey: () => env('ANTHROPIC_API_KEY'),
    baseUrl: () => env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com',
    models: () =>
      parseModelList(process.env.ANTHROPIC_MODELS, ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022']),
    vision: true,
    contextWindow: 200000,
    proxied: true,
  },
];

function getProviderDef(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

function isConfigured(p: ProviderDef): boolean {
  return Boolean(p.apiKey());
}

/**
 * Returns non-secret provider metadata for /api/bootstrap and /settings.
 * Configured providers are listed first. Never returns API keys.
 */
export function getProvidersMetadata(): ProviderMetadata[] {
  const list = PROVIDERS.map((p): ProviderMetadata => {
    const models: ModelOption[] = p.models().map((m) => ({
      id: `${p.id}:${m}`,
      providerId: p.id,
      protocol: p.protocol,
      modelName: m,
      label: m,
      capabilities: {
        streaming: true,
        tools: true,
        structuredOutput: p.protocol !== 'openai_compatible',
        vision: p.vision,
        contextWindow: p.contextWindow,
      },
    }));
    return {
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      configured: isConfigured(p),
      baseUrlDisplay: p.baseUrl() || '未配置服务端网关地址',
      models,
      envVarHint: p.envVarHint,
    };
  });
  return list.sort((a, b) => Number(b.configured) - Number(a.configured));
}

export function resolveModelRef(
  modelRef: string
): { providerId: string; protocol: ProviderProtocol; modelName: string } | null {
  if (!modelRef || !modelRef.includes(':')) return null;
  const idx = modelRef.indexOf(':');
  const providerId = modelRef.slice(0, idx);
  const modelName = modelRef.slice(idx + 1).trim();
  const def = getProviderDef(providerId);
  if (!def || !modelName) return null;
  return { providerId, protocol: def.protocol, modelName };
}

/**
 * Returns the preferred modelRef if its provider is configured; otherwise the first
 * model of the first configured provider. Avoids "default model not configured" errors
 * on a fresh install without ever switching away from a working user choice.
 */
export function pickEffectiveModelRef(preferred: string | null | undefined): string {
  const resolved = preferred ? resolveModelRef(preferred) : null;
  if (resolved) {
    const def = getProviderDef(resolved.providerId);
    if (def && isConfigured(def)) return preferred as string;
  }
  for (const p of PROVIDERS) {
    if (isConfigured(p)) {
      const first = p.models()[0];
      if (first) return `${p.id}:${first}`;
    }
  }
  return preferred || 'deepseek:deepseek-chat';
}

interface ResolvedEndpoint {
  def: ProviderDef;
  modelName: string;
  apiKey: string;
  baseUrl: string; // validated + normalized (no trailing slash); empty for gemini
}

function resolveEndpoint(modelRef: string): ResolvedEndpoint {
  const resolved = resolveModelRef(modelRef);
  if (!resolved) {
    throw new Error('请先选择一个有效模型后再发送。');
  }
  const def = getProviderDef(resolved.providerId)!;
  const apiKey = def.apiKey();
  if (!apiKey) {
    throw new Error(`当前选择的「${def.name}」尚未在服务端配置 ${def.envVarHint}，不会静默切换模型。请配置密钥或切换到已就绪的模型。`);
  }
  if (def.protocol === 'gemini') {
    return { def, modelName: resolved.modelName, apiKey, baseUrl: '' };
  }
  const urlCheck = validateSafeExternalUrl(def.baseUrl());
  if (!urlCheck.ok || !urlCheck.normalized) {
    throw new Error(`服务端网关地址不合法：${urlCheck.reason}`);
  }
  return { def, modelName: resolved.modelName, apiKey, baseUrl: urlCheck.normalized };
}

const geminiClients = new Map<string, GoogleGenAI>();
function getGeminiClient(apiKey: string): GoogleGenAI {
  let client = geminiClients.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({ apiKey, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
    geminiClients.set(apiKey, client);
  }
  return client;
}

const PROCESS_SESSION_ID = `mynotion-${Math.random().toString(36).slice(2, 10)}`;
const USER_AGENT = 'myNotion/1.0';

function openAiHeaders(ep: ResolvedEndpoint, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${ep.apiKey}`,
    'User-Agent': USER_AGENT,
  };
  if (ep.def.id === 'openrouter') {
    headers['HTTP-Referer'] = 'http://localhost';
    headers['X-Title'] = 'myNotion';
  }
  if (ep.def.id === 'opencode_go') {
    // OpenCode Go routes and caches prompts per conversation; it rejects requests without this.
    headers['x-opencode-session'] = sessionId || PROCESS_SESSION_ID;
  }
  return headers;
}

function anthropicHeaders(ep: ResolvedEndpoint, sessionId?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-api-key': ep.apiKey,
    'anthropic-version': '2023-06-01',
    'User-Agent': USER_AGENT,
    ...(ep.def.id === 'opencode_go' ? { 'x-opencode-session': sessionId || PROCESS_SESSION_ID } : {}),
  };
}

// ---------------------------------------------------------------------------
// Connection test
// ---------------------------------------------------------------------------

export async function testProviderConnection(providerId: string): Promise<ProviderTestResult> {
  const start = Date.now();
  const def = getProviderDef(providerId);
  if (!def) {
    return { ok: false, protocol: 'openai_compatible', latencyMs: 0, message: '不支持的服务商' };
  }
  const apiKey = def.apiKey();
  if (!apiKey) {
    return {
      ok: false,
      protocol: def.protocol,
      latencyMs: 0,
      message: `服务端未检测到 ${def.envVarHint}`,
    };
  }
  try {
    if (def.protocol === 'gemini') {
      const ai = getGeminiClient(apiKey);
      const model = def.models()[0];
      const res = await ai.models.generateContent({ model, contents: 'Reply with OK only.' });
      return {
        ok: Boolean(res.text),
        protocol: 'gemini',
        latencyMs: Date.now() - start,
        message: 'Gemini 原生协议连接成功',
        detectedModels: def.models(),
        capabilities: { streaming: true, tools: true, vision: true },
      };
    }
    const ep = resolveEndpoint(`${def.id}:${def.models()[0] || 'test'}`);
    const url = def.protocol === 'anthropic' ? `${ep.baseUrl}/v1/models` : `${ep.baseUrl}/models`;
    const resp = await providerFetch(def, url, {
      method: 'GET',
      headers: def.protocol === 'anthropic' ? anthropicHeaders(ep) : openAiHeaders(ep),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      return {
        ok: false,
        protocol: def.protocol,
        latencyMs: Date.now() - start,
        message: `接口返回 HTTP ${resp.status}（请检查密钥或接口地址）`,
      };
    }
    const json = (await resp.json().catch(() => ({}))) as { data?: { id: string }[] };
    const models = Array.isArray(json.data) ? json.data.slice(0, 12).map((m) => m.id) : [];
    return {
      ok: true,
      protocol: def.protocol,
      latencyMs: Date.now() - start,
      message: models.length > 0 ? `连接成功，探测到 ${models.length}+ 个模型` : '连接成功',
      detectedModels: models,
      capabilities: { streaming: true, tools: true, vision: def.vision },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '网络请求失败';
    return { ok: false, protocol: def.protocol, latencyMs: Date.now() - start, message: `连接失败：${msg}` };
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function isRetryableUpstreamError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const status = (err as { status?: number })?.status;
  if (status === 429 || (typeof status === 'number' && status >= 500 && status < 600)) {
    return true;
  }
  return /\b(429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|ECONNRESET|ETIMEDOUT|fetch failed)\b/i.test(msg);
}

/**
 * Bounded exponential backoff retry BEFORE first token/tool execution only.
 * Never replays after any chunk or tool mutation has started.
 */
async function withPreFirstTokenRetry<T>(fn: () => Promise<T>, signal: AbortSignal, maxRetries = 2): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || attempt >= maxRetries || !isRetryableUpstreamError(err)) {
        throw err;
      }
      const delayMs = 500 * Math.pow(2, attempt);
      attempt += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('请求已取消'));
          },
          { once: true }
        );
      });
    }
  }
}

async function postStreaming(ep: ResolvedEndpoint, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<Response> {
  const r = await providerFetch(ep.def, url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  });
  if (!r.ok || !r.body) {
    const errText = await r.text().catch(() => '');
    const e = new Error(`上游模型接口返回 HTTP ${r.status}${errText ? `: ${errText.slice(0, 240)}` : ''}`) as Error & {
      status?: number;
    };
    e.status = r.status;
    throw e;
  }
  return r;
}

/** Iterates `data:` payloads of an SSE response body. */
async function* iterateSseData(resp: Response, signal: AbortSignal): AsyncGenerator<string> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        yield payload;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Plain streaming completion (no tools) — used by inline AI editing
// ---------------------------------------------------------------------------

export interface StreamCompletionParams {
  modelRef: string;
  system: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  signal: AbortSignal;
  /** Prefer latency over depth: turns off "thinking" on models that support toggling it. */
  fast?: boolean;
  /** Stable per-conversation id (used by OpenCode Go for routing/caching). */
  sessionId?: string;
  onDelta: (chunk: string) => void;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Extra request fields that skip the reasoning phase. Measured on OpenCode Go deepseek-v4.1-flash:
 * first token ~1.6s with thinking disabled vs ~2.6-3.5s with it on.
 */
function fastModeBody(ep: ResolvedEndpoint): Record<string, unknown> {
  if (/deepseek|glm|kimi/i.test(ep.modelName) && ep.def.id !== 'deepseek') {
    return { thinking: { type: 'disabled' } };
  }
  return {};
}

export async function streamCompletion(params: StreamCompletionParams): Promise<string> {
  const ep = resolveEndpoint(params.modelRef);
  let full = '';
  const emit = (t: string) => {
    if (!t) return;
    full += t;
    params.onDelta(t);
  };

  if (ep.def.protocol === 'gemini') {
    const ai = getGeminiClient(ep.apiKey);
    const stream = await withPreFirstTokenRetry(
      () =>
        ai.models.generateContentStream({
          model: ep.modelName,
          contents: params.messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          config: {
            systemInstruction: params.system,
            temperature: params.temperature,
            maxOutputTokens: params.maxTokens,
            abortSignal: params.signal,
          },
        }),
      params.signal
    );
    for await (const chunk of stream) {
      if (params.signal.aborted) break;
      if (chunk.text) emit(chunk.text);
    }
    return full;
  }

  if (ep.def.protocol === 'anthropic') {
    const resp = await withPreFirstTokenRetry(
      () =>
        postStreaming(
          ep,
          `${ep.baseUrl}/v1/messages`,
          anthropicHeaders(ep, params.sessionId),
          {
            model: ep.modelName,
            max_tokens: params.maxTokens ?? 2048,
            temperature: params.temperature,
            system: params.system,
            messages: params.messages,
            stream: true,
          },
          params.signal
        ),
      params.signal
    );
    for await (const payload of iterateSseData(resp, params.signal)) {
      try {
        const ev = JSON.parse(payload) as { type?: string; delta?: { type?: string; text?: string }; error?: { message?: string } };
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) emit(ev.delta.text);
        if (ev.type === 'error') throw new Error(ev.error?.message || 'Anthropic 流式输出错误');
      } catch (err) {
        if (err instanceof SyntaxError) continue;
        throw err;
      }
    }
    return full;
  }

  // OpenAI / OpenAI-compatible
  const resp = await withPreFirstTokenRetry(
    () =>
      postStreaming(
        ep,
        `${ep.baseUrl}/chat/completions`,
        openAiHeaders(ep, params.sessionId),
        {
          model: ep.modelName,
          messages: [{ role: 'system', content: params.system }, ...params.messages],
          stream: true,
          ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
          ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
          ...(params.fast ? fastModeBody(ep) : {}),
        },
        params.signal
      ),
    params.signal
  );
  for await (const payload of iterateSseData(resp, params.signal)) {
    try {
      const parsed = JSON.parse(payload) as { choices?: { delta?: { content?: string } }[] };
      const text = parsed.choices?.[0]?.delta?.content;
      if (text) emit(text);
    } catch {
      // ignore keepalive / malformed chunk
    }
  }
  return full;
}

// ---------------------------------------------------------------------------
// Agent turn (streaming + multi-step tool calling)
// ---------------------------------------------------------------------------

export interface AgentRunCallbacks {
  onDelta: (chunk: string) => void;
  onToolStart: (toolName: string) => void;
  onToolResult: (receipt: ToolReceipt) => void;
  onConfirmationRequired: (receipt: ToolReceipt) => void;
}

export interface RunAgentTurnParams {
  store: WorkspaceStore;
  runId: string;
  modelRef: string;
  systemInstruction: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  signal: AbortSignal;
  sessionId?: string;
  callbacks: AgentRunCallbacks;
}

const MAX_TOOL_ROUNDS = 8;

export async function runAgentTurn(params: RunAgentTurnParams): Promise<{ fullText: string; receipts: ToolReceipt[] }> {
  const ep = resolveEndpoint(params.modelRef);
  if (ep.def.protocol === 'gemini') return runGeminiTurn(params, ep);
  if (ep.def.protocol === 'anthropic') return runAnthropicTurn(params, ep);
  return runOpenAICompatibleTurn(params, ep);
}

function execTool(params: RunAgentTurnParams, name: string, args: Record<string, unknown>, receipts: ToolReceipt[]) {
  params.callbacks.onToolStart(name);
  const exec = executeWorkspaceTool(params.store, name, args, { runId: params.runId });
  receipts.push(exec.receipt);
  if (exec.receipt.status === 'pending_confirmation') {
    params.callbacks.onConfirmationRequired(exec.receipt);
  } else {
    params.callbacks.onToolResult(exec.receipt);
  }
  return exec;
}

async function runGeminiTurn(params: RunAgentTurnParams, ep: ResolvedEndpoint) {
  const ai = getGeminiClient(ep.apiKey);
  const contents: Content[] = params.history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const receipts: ToolReceipt[] = [];
  let fullText = '';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (params.signal.aborted) break;
    const stream = await withPreFirstTokenRetry(
      () =>
        ai.models.generateContentStream({
          model: ep.modelName,
          contents,
          config: {
            systemInstruction: params.systemInstruction,
            tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
            abortSignal: params.signal,
          },
        }),
      params.signal,
      round === 0 ? 2 : 0
    );

    const modelParts: Part[] = [];
    const functionCalls: { id?: string; name: string; args: Record<string, unknown> }[] = [];
    for await (const chunk of stream) {
      if (params.signal.aborted) break;
      const candidateParts = chunk.candidates?.[0]?.content?.parts;
      if (candidateParts) {
        for (const p of candidateParts) {
          modelParts.push(p);
          if (p.functionCall?.name) {
            functionCalls.push({
              id: p.functionCall.id,
              name: p.functionCall.name,
              args: (p.functionCall.args as Record<string, unknown>) || {},
            });
          }
        }
      }
      if (chunk.text) {
        fullText += chunk.text;
        params.callbacks.onDelta(chunk.text);
      }
    }
    if (params.signal.aborted || functionCalls.length === 0) break;

    contents.push({ role: 'model', parts: modelParts });
    const responseParts: Part[] = [];
    for (const fc of functionCalls) {
      const exec = execTool(params, fc.name, fc.args, receipts);
      responseParts.push({ functionResponse: { id: fc.id, name: fc.name, response: exec.modelOutput } });
    }
    contents.push({ role: 'user', parts: responseParts });
  }
  return { fullText, receipts };
}

async function runOpenAICompatibleTurn(params: RunAgentTurnParams, ep: ResolvedEndpoint) {
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: params.systemInstruction },
    ...params.history.map((m) => ({ role: m.role, content: m.content })),
  ];
  const receipts: ToolReceipt[] = [];
  let fullText = '';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (params.signal.aborted) break;
    const resp = await withPreFirstTokenRetry(
      () =>
        postStreaming(
          ep,
          `${ep.baseUrl}/chat/completions`,
          openAiHeaders(ep, params.sessionId),
          { model: ep.modelName, messages, tools: OPENAI_TOOLS_SCHEMA, stream: true },
          params.signal
        ),
      params.signal,
      round === 0 ? 2 : 0
    );

    let roundText = '';
    let roundReasoning = '';
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();
    for await (const payload of iterateSseData(resp, params.signal)) {
      try {
        const parsed = JSON.parse(payload) as {
          choices?: {
            delta?: {
              content?: string;
              reasoning_content?: string;
              tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
          }[];
        };
        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) {
          roundText += delta.content;
          fullText += delta.content;
          params.callbacks.onDelta(delta.content);
        }
        if (delta?.reasoning_content) roundReasoning += delta.reasoning_content;
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const curr = toolCallMap.get(tc.index) || { id: tc.id || `call_${tc.index}`, name: '', arguments: '' };
            if (tc.id) curr.id = tc.id;
            if (tc.function?.name) curr.name += tc.function.name;
            if (tc.function?.arguments) curr.arguments += tc.function.arguments;
            toolCallMap.set(tc.index, curr);
          }
        }
      } catch {
        // ignore keepalive / malformed chunk
      }
    }

    if (toolCallMap.size === 0 || params.signal.aborted) break;

    const toolCalls = Array.from(toolCallMap.values());
    messages.push({
      role: 'assistant',
      content: roundText || null,
      // DeepSeek thinking mode requires reasoning_content to be echoed back inside a tool-call turn.
      ...(roundReasoning ? { reasoning_content: roundReasoning } : {}),
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });
    if (roundText && !roundText.endsWith('\n')) {
      fullText += '\n\n';
      params.callbacks.onDelta('\n\n');
    }

    for (const tc of toolCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      const exec = execTool(params, tc.name, parsedArgs, receipts);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(exec.modelOutput) });
    }
  }
  return { fullText, receipts };
}

async function runAnthropicTurn(params: RunAgentTurnParams, ep: ResolvedEndpoint) {
  const messages: Record<string, unknown>[] = params.history.map((m) => ({ role: m.role, content: m.content }));
  const receipts: ToolReceipt[] = [];
  let fullText = '';

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (params.signal.aborted) break;
    const resp = await withPreFirstTokenRetry(
      () =>
        postStreaming(
          ep,
          `${ep.baseUrl}/v1/messages`,
          anthropicHeaders(ep, params.sessionId),
          {
            model: ep.modelName,
            max_tokens: 8192,
            system: params.systemInstruction,
            tools: ANTHROPIC_TOOLS_SCHEMA,
            messages,
            stream: true,
          },
          params.signal
        ),
      params.signal,
      round === 0 ? 2 : 0
    );

    // Rebuild content blocks from the event stream
    const blocks: { type: string; text?: string; id?: string; name?: string; input?: unknown; json?: string }[] = [];
    for await (const payload of iterateSseData(resp, params.signal)) {
      let ev: {
        type?: string;
        index?: number;
        content_block?: { type: string; text?: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string };
        error?: { message?: string };
      };
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }
      if (ev.type === 'error') throw new Error(ev.error?.message || 'Anthropic 流式输出错误');
      if (ev.type === 'content_block_start' && typeof ev.index === 'number' && ev.content_block) {
        blocks[ev.index] = { ...ev.content_block, json: '' };
      } else if (ev.type === 'content_block_delta' && typeof ev.index === 'number') {
        const b = blocks[ev.index];
        if (!b) continue;
        if (ev.delta?.type === 'text_delta' && ev.delta.text) {
          b.text = (b.text || '') + ev.delta.text;
          fullText += ev.delta.text;
          params.callbacks.onDelta(ev.delta.text);
        } else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json) {
          b.json = (b.json || '') + ev.delta.partial_json;
        }
      }
    }

    const toolUses = blocks.filter((b) => b && b.type === 'tool_use' && b.id && b.name);
    if (toolUses.length === 0 || params.signal.aborted) break;

    const assistantContent = blocks
      .filter(Boolean)
      .map((b) => {
        if (b.type === 'tool_use') {
          let input: unknown = {};
          try {
            input = b.json ? JSON.parse(b.json) : {};
          } catch {
            input = {};
          }
          b.input = input;
          return { type: 'tool_use', id: b.id, name: b.name, input };
        }
        return { type: 'text', text: b.text || '' };
      })
      .filter((b) => b.type !== 'text' || (b as { text: string }).text);
    messages.push({ role: 'assistant', content: assistantContent });

    const toolResults: Record<string, unknown>[] = [];
    for (const tu of toolUses) {
      const exec = execTool(params, tu.name!, (tu.input as Record<string, unknown>) || {}, receipts);
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(exec.modelOutput) });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return { fullText, receipts };
}
