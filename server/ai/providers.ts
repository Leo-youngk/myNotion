
import type {
  AiUsage,
  ReasoningEffort,
  AgentCapabilityProfile,
  ContextScope,
  ModelOption,
  ProviderMetadata,
  ProviderProtocol,
  ToolReceipt,
  AiRunProgress,
} from '../../src/types/workspace';
import { reasoningProfile, supportsReasoningEffort } from '../../src/lib/modelReasoning';
import { reasoningParameters } from './reasoning';
import { createHash } from 'node:crypto';
import { validateSafeExternalUrl } from '../../src/lib/workspaceLogic';
import type { AttachmentService } from '../files/attachments';
import type { YoutubeService } from '../youtube/service';
import type { ProviderSetup } from '../db/seed';
import { iterateSse, parseSseJson, parseToolArguments, ProviderStreamError, requestWithTimeout } from './sse';
import type { WorkspaceStore } from '../db/store';
import { GEMINI_FIRST_RESPONSE_MS, headerWaitMs, remainingFirstEventMs } from './providerTiming';
import { ProviderRequestTrace, safeProviderEndpoint, safeUpstreamError, type ProviderTraceContext } from './providerTrace';
import { getCompactSchemasForAllowed } from './tools';
import { COMPACT_TOOLS } from './highLevelTools';
import { enrichUsageWithCost } from './telemetry';
import { CACHEABLE_READ_TOOLS, PARALLEL_READ_LIMIT, ToolReadCache, ToolResultReferences, canonicalArguments, type ToolEfficiencyMetrics } from './toolEfficiency';
import { buildToolOutcomeReply } from './toolOutcomes';
import { estimateRequestTokens, estimateTextTokens, type AiRequestBudget } from './contextBudget';
import {
  executeWorkspaceTool,
  getToolSchemasForAllowed,
  workspaceTools,
  type ToolRuleContext,
} from './tools';
import type { WebSearchService } from '../web/service';

// Lazy: tools.ts and providers.ts import each other, so workspaceTools may not be initialized at module load.
let knownToolNames: Set<string> | null = null;
const isKnownToolName = (name: string) => (knownToolNames ??= new Set([...workspaceTools.map((tool) => tool.name), ...COMPACT_TOOLS.map(t => t.name)])).has(name);

export interface RunGuardrails {
  maxToolOutputBytes: number;
  maxRunUncachedInputTokens: number;
  maxRunCostUsd: number;
  maxIdenticalCalls: number;
}

export const DEFAULT_RUN_GUARDRAILS: RunGuardrails = {
  maxToolOutputBytes: 240_000,
  maxRunUncachedInputTokens: 350_000,
  maxRunCostUsd: 2.5,
  maxIdenticalCalls: 3,
};

export const canonicalStringify = canonicalArguments;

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

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
let proxiedFetch: FetchLike | null = null;

/**
 * Node entry installs a proxy-aware fetch (local HTTP proxy for overseas providers).
 * On Cloudflare Workers no proxy is needed, so this stays unset.
 */
export function setProxiedFetch(fn: FetchLike | null): void {
  proxiedFetch = fn;
}

/** fetch() that honours the provider's proxy setting. Domestic providers stay direct for lower latency. */
function providerFetch(def: ProviderDef, url: string, init: RequestInit): Promise<Response> {
  if (def.proxied && proxiedFetch) return proxiedFetch(url, init);
  return fetch(url, init);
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
    name: 'Google Gemini',
    protocol: 'gemini',
    envVarHint: 'GEMINI_API_KEY',
    apiKey: () => {
      const k = env('GEMINI_API_KEY');
      return k && k !== 'MY_GEMINI_API_KEY' ? k : undefined;
    },
    baseUrl: () => env('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com',
    models: () => parseModelList(process.env.GEMINI_MODELS, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']),
    vision: true,
    contextWindow: 1000000,
    proxied: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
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
    name: '其他（兼容 OpenAI 接口）',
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
    name: 'Anthropic Claude',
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

export type ProviderOverrides = Record<string, ProviderSetup>;
let metadataSignature = '';
let cachedMetadata: ProviderMetadata[] = [];
const discoveryCache = new Map<string, { expires: number; promise: Promise<string[]> }>();
const processSessionId = 'mynotion-' + Math.random().toString(36).slice(2);
const getProviderDef = (id: string) => PROVIDERS.find((provider) => provider.id === id);

export function getProvidersMetadata(overrides: ProviderOverrides = {}): ProviderMetadata[] {
  const signature = JSON.stringify([overrides, PROVIDERS.map((provider) => [Boolean(provider.apiKey()), provider.baseUrl(), provider.models()])]);
  if (signature === metadataSignature) return cachedMetadata;
  const metadata = PROVIDERS.map((provider) => {
    const setup = overrides[provider.id];
    const endpoint = setup?.endpoint || provider.baseUrl();
    const names = setup?.models?.length ? setup.models : provider.models();
    return {
      id: provider.id, name: provider.name, protocol: provider.protocol,
      configured: Boolean((setup?.apiKey || provider.apiKey()) && endpoint),
      baseUrlDisplay: endpoint || '未配置服务端网关地址',
      envVarHint: provider.envVarHint,
      models: names.map((modelName): ModelOption => {
        const options = { ...setup, ...setup?.modelSettings?.[modelName] };
        return ({
        id: provider.id + ':' + modelName, providerId: provider.id, protocol: provider.protocol, modelName, label: modelName,
        reasoning: { levels: reasoningProfile(modelName, provider.protocol).levels, defaultEffort: options.reasoning && supportsReasoningEffort(modelName, provider.protocol, options.reasoning) ? options.reasoning : undefined },
        capabilities: { streaming: true, tools: options.tools !== false, structuredOutput: true,
          vision: options.vision ?? provider.vision, contextWindow: options.contextWindow || provider.contextWindow },
      }); }),
    };
  });
  metadataSignature = signature;
  cachedMetadata = metadata;
  return metadata;
}

export function resolveModelRef(modelRef: string) {
  if (typeof modelRef !== 'string') return null;
  const colon = modelRef.indexOf(':');
  if (colon < 1) return null;
  const providerId = modelRef.slice(0, colon);
  const def = getProviderDef(providerId);
  const modelName = modelRef.slice(colon + 1).trim();
  if (!def || !modelName || modelName.length > 256) return null;
  return { providerId, protocol: def.protocol, modelName };
}

/** A model ref is usable when it resolves to a known provider that currently has a key and endpoint. */
export function isModelRefUsable(modelRef: string | null | undefined, overrides: ProviderOverrides = {}): boolean {
  const resolved = typeof modelRef === 'string' ? resolveModelRef(modelRef) : null;
  if (!resolved) return false;
  return getProvidersMetadata(overrides).some((provider) => provider.id === resolved.providerId && provider.configured);
}

/**
 * Picks the model to use: the first usable candidate (e.g. requested → editor model → stored default),
 * otherwise the first model of the first connected provider (env-configured or saved in Settings), or ''.
 */
export function pickEffectiveModelRef(preferred: string | null | undefined | readonly (string | null | undefined)[], overrides: ProviderOverrides = {}): string {
  const candidates = Array.isArray(preferred) ? preferred : [preferred];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate && isModelRefUsable(candidate, overrides)) return candidate;
  }
  const connected = getProvidersMetadata(overrides).find((provider) => provider.configured && provider.models.length);
  return connected?.models[0]?.id ?? '';
}

interface Endpoint {
  def: ProviderDef;
  model: string;
  key: string;
  base: string;
  setup?: ProviderSetup;
}

function endpoint(modelRef: string, overrides: ProviderOverrides = {}, effort?: ReasoningEffort): Endpoint {
  const resolved = resolveModelRef(modelRef);
  if (!resolved) throw new Error('请先选择一个有效的 AI 模型');
  const def = getProviderDef(resolved.providerId)!;
  const setup = { ...overrides[def.id], ...overrides[def.id]?.modelSettings?.[resolved.modelName] };
  if (effort && effort !== 'auto') {
    if (!supportsReasoningEffort(resolved.modelName, def.protocol, effort)) throw new Error('当前模型不支持所选思考强度');
    setup.reasoning = effort;
  }
  const key = setup?.apiKey || def.apiKey();
  if (!key) throw new Error('「' + def.name + '」还没填 API Key');
  const config = validateSafeExternalUrl(setup?.endpoint || def.baseUrl());
  if (!config.ok || !config.normalized) throw new Error('当前模型网关地址无效');
  return { def, model: resolved.modelName.replace(/^models\//, ''), base: config.normalized, key, setup };
}

export function assertModelReady(modelRef: string, overrides?: ProviderOverrides) { endpoint(modelRef, overrides); }
export function isKnownProvider(id: string): boolean { return Boolean(getProviderDef(id)); }

function headers(ep: Endpoint, sessionId: string | undefined, isStream: boolean): Record<string, string> {
  const common: Record<string, string> = {
    Accept: isStream ? 'text/event-stream' : 'application/json',
    'User-Agent': 'myNotion/2.0',
    ...(isStream ? { 'Content-Type': 'application/json' } : {}),
  };
  if (ep.def.protocol === 'gemini') return { ...common, 'x-goog-api-key': ep.key };
  if (ep.def.protocol === 'anthropic') return { ...common, 'x-api-key': ep.key, 'anthropic-version': '2023-06-01' };
  return { ...common, Authorization: 'Bearer ' + ep.key, ...(ep.def.id === 'opencode_go' ? { 'x-opencode-session': sessionId || processSessionId } : {}) };
}

const anthropicPath = (base: string, path: string) => (base.endsWith('/v1') ? base : base + '/v1') + path;
const geminiPath = (base: string, path: string) => (/\/v1(?:beta)?$/.test(base) ? base : base + '/v1beta') + path;

// Gemini 3+ uses levels; sending these to older models is an INVALID_ARGUMENT error.
function geminiThinking(ep: Endpoint, fast = false): { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } } {
  const level = fast ? 'low' : ep.setup?.reasoning;
  return reasoningParameters(ep.model, ep.def.protocol, level);
}

async function connect(ep: Endpoint, url: string, body: unknown, signal: AbortSignal, sessionId?: string, trace?: ProviderRequestTrace, onHeaders?: () => void, budget?: AiRequestBudget): Promise<Response> {
  if (body !== undefined) budget?.reserve(body);
  const controller = new AbortController();
  const linked = AbortSignal.any([signal, controller.signal]);
  try {
    const isStream = body !== undefined;
    const response = await requestWithTimeout(providerFetch(ep.def, url, {
      method: isStream ? 'POST' : 'GET',
      body: isStream ? JSON.stringify(body) : undefined,
      headers: headers(ep, sessionId, isStream), redirect: 'manual', signal: linked,
    }), signal, headerWaitMs(ep.def.protocol, isStream), ep.def.protocol === 'gemini' && isStream ? '等待 Gemini 首次响应超时（尚未收到响应头）' : '模型接口连接超时');
    trace?.headers(response.status);
    if (!response.ok) {
      if (trace) trace.stage = 'http_error';
      const detail = await readUpstreamError(response, signal);
      const retry = response.headers.get('Retry-After');
      const retryAfter = retry ? (/^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : undefined;
      const hint = response.status === 429 ? '，请求频率已达到上游限制' : '';
      const message = response.status === 401 || response.status === 403
        ? 'API Key 无效或没有权限（HTTP ' + response.status + '）'
        : '模型接口返回 HTTP ' + response.status + hint;
      throw Object.assign(new Error(message + (detail.code ? '（' + detail.code + '）' : '')), { status: response.status, retryAfter, ...detail });
    }
    onHeaders?.();
    return response;
  } catch (error) {
    controller.abort();
    if (error instanceof ProviderStreamError) Object.assign(error, { code: 'LOCAL_HEADER_TIMEOUT', category: 'local_header_timeout' });
    throw error;
  }
}

async function readUpstreamError(response: Response, signal: AbortSignal) {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < 16_384) {
      const part = await requestWithTimeout(reader.read(), signal, 3000, '读取模型错误响应超时');
      if (part.done) break;
      text += decoder.decode(part.value.subarray(0, 16_384 - text.length), { stream: true });
    }
    text += decoder.decode();
    return safeUpstreamError(JSON.parse(text));
  } catch { return {}; }
  finally { void reader.cancel().catch(() => {}); }
}

/** Authenticated diagnostic only: fixed minimal payload, no history/tools, same saved key and endpoint. */
export async function diagnoseGemini(modelRef: string, overrides: ProviderOverrides, signal: AbortSignal,
  options: { thinkingLevel?: 'low' | 'medium' | 'high'; transport?: 'stream' | 'json' } = {}) {
  const ep = endpoint(modelRef, overrides);
  if (ep.def.protocol !== 'gemini') throw new Error('此诊断仅用于 Gemini 原生协议');
  const streaming = options.transport !== 'json';
  const url = geminiPath(ep.base, '/models/' + encodeURIComponent(ep.model) + (streaming ? ':streamGenerateContent?alt=sse' : ':generateContent'));
  const trace = new ProviderRequestTrace({ id: 'probe-' + crypto.randomUUID(), kind: 'direct' }, ep.def.id, ep.model, safeProviderEndpoint(url));
  const controller = new AbortController();
  const linked = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(110_000)]);
  let stop = '', outputChars = 0, code: string | undefined, category: string | undefined, upstreamStatus: number | undefined;
  let ok = false, failureKind: string | null = null;
  const thinking = options.thinkingLevel ? geminiThinking({ ...ep, setup: { ...ep.setup, reasoning: options.thinkingLevel } }) : geminiThinking(ep);
  try {
    const response = await requestWithTimeout(providerFetch(ep.def, url, {
      method: 'POST', headers: { ...headers(ep, undefined, true), Accept: streaming ? 'text/event-stream' : 'application/json' }, signal: linked, redirect: 'manual',
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply only OK.' }] }], generationConfig: { maxOutputTokens: 2048, ...thinking } }),
    }), linked, 90_000, '等待 Gemini 响应头超时');
    trace.headers(response.status);
    if (!response.ok) {
      trace.stage = 'http_error';
      ({ code, category, upstreamStatus } = await readUpstreamError(response, linked));
      throw new Error('upstream_http');
    }
    async function* payloads() {
      if (streaming) yield* iterateSse(response, linked);
      else yield await requestWithTimeout(response.text(), linked, 15_000, '读取 Gemini 响应超时');
    }
    for await (const payload of payloads()) {
      trace.event();
      const event = parseSseJson<GeminiEvent>(payload);
      if (event.error) { ({ code, category, upstreamStatus } = safeUpstreamError(event)); throw new Error('upstream_stream'); }
      const candidate = event.candidates?.[0];
      stop = candidate?.finishReason || stop;
      for (const part of candidate?.content?.parts || []) if (part.text && !part.thought) { trace.text(); outputChars += part.text.length; }
    }
    ok = stop === 'STOP' && outputChars > 0;
    trace.emit(ok ? 'done' : 'incomplete');
  } catch (error) {
    failureKind = code || upstreamStatus || trace.stage === 'http_error' ? 'upstream_error'
      : signal.aborted ? 'cancelled' : error instanceof ProviderStreamError || linked.aborted ? 'local_deadline' : 'transport_error';
    trace.error(code, category, upstreamStatus);
  }
  finally { controller.abort(); }
  return { ok, modelRef, endpoint: trace.endpoint, traceId: trace.context.id, httpStatus: trace.status ?? null,
    transport: streaming ? 'stream' : 'json', thinkingLevel: thinking.thinkingConfig?.thinkingLevel ?? 'model-default', failureKind,
    headersMs: trace.headersMs ?? null, firstEventMs: trace.firstEventMs ?? null, firstTextMs: trace.firstTextMs ?? null,
    totalMs: Date.now() - trace.started, failureStage: ok ? null : trace.stage, code: code ?? null, category: category ?? null, upstreamStatus: upstreamStatus ?? null, finishReason: stop || null, outputChars };
}

async function retryConnect(request: () => Promise<Response>, signal: AbortSignal, retries: number): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try { return await request(); }
    catch (error) {
      const { status, retryAfter } = error as { status?: number; retryAfter?: number };
      const delay = retryAfter === undefined || !Number.isFinite(retryAfter) ? (500 + Math.random() * 200) * 2 ** attempt : Math.max(0, retryAfter);
      const transient = status === 429 || (status !== undefined && status >= 500) || error instanceof TypeError;
      if (signal.aborted || !transient || attempt >= retries || delay > 45_000) throw error;
      await requestWithTimeout(new Promise<void>((resolve) => setTimeout(resolve, delay)), signal, delay + 1000, '等待重试超时');
    }
  }
}

export async function listProviderModels(providerId: string, overrides: ProviderOverrides = {}): Promise<string[]> {
  const ep = endpoint(providerId + ':discovery', overrides);
  const key = createHash('sha256').update(JSON.stringify([ep.def.id, ep.base, ep.key])).digest('hex');
  const cached = discoveryCache.get(key);
  if (cached && cached.expires > Date.now()) return (await cached.promise).slice();
  const promise = discoverProviderModels(ep).catch((error) => { if (discoveryCache.get(key)?.promise === promise) discoveryCache.delete(key); throw error; });
  if (discoveryCache.size >= 24) discoveryCache.clear();
  discoveryCache.set(key, { expires: Date.now() + 60_000, promise });
  return (await promise).slice();
}

async function discoverProviderModels(ep: Endpoint): Promise<string[]> {
  const url = ep.def.protocol === 'gemini' ? geminiPath(ep.base, '/models?pageSize=100')
    : ep.def.protocol === 'anthropic' ? anthropicPath(ep.base, '/models?limit=100') : ep.base + '/models';
  const signal = AbortSignal.timeout(20_000);
  const response = await connect(ep, url, undefined, signal);
  const data = await requestWithTimeout(response.json(), signal, 15_000, '获取模型列表超时') as {
    data?: { id?: string }[]; models?: { name?: string; supportedGenerationMethods?: string[] }[];
  };
  return [...new Set(ep.def.protocol === 'gemini'
    ? (data.models || []).filter((model) => model.supportedGenerationMethods?.includes('generateContent')).map((model) => model.name?.replace(/^models\//, ''))
    : (data.data || []).map((model) => model.id))].filter((value): value is string => Boolean(value));
}

export async function testProviderConnection(providerId: string, overrides: ProviderOverrides = {}, modelRef?: string): Promise<ProviderTestResult> {
  const def = getProviderDef(providerId);
  const start = Date.now();
  const protocol = def?.protocol || 'openai_compatible';
  try {
    const detectedModels = await listProviderModels(providerId, overrides).catch(() => []);
    const selected = modelRef || providerId + ':' + (overrides[providerId]?.models?.[0] || detectedModels[0] || def?.models()[0] || '');
    if (resolveModelRef(selected)?.providerId !== providerId) throw new Error('请选择要验证的服务商模型');
    await streamCompletion({
      modelRef: selected, overrides, system: 'Reply with OK.',
      messages: [{ role: 'user', content: 'OK?' }], signal: AbortSignal.timeout(protocol === 'gemini' ? GEMINI_FIRST_RESPONSE_MS + 5000 : 35_000),
      maxTokens: protocol === 'gemini' ? 2048 : 512, onDelta: () => {}, fast: true,
    });
    return { ok: true, protocol, latencyMs: Date.now() - start, message: '已收到所选模型的完整流式回复', detectedModels };
  } catch (error) {
    return { ok: false, protocol, latencyMs: Date.now() - start, message: error instanceof Error ? error.message : '模型验证失败' };
  }
}

export interface ProviderQuickTest {
  ok: boolean;
  latencyMs: number;
  message: string;
  modelRef?: string;
}

/** Short connectivity check run right after a key is saved ("已连接 · 0.8 秒" / "Key 无效"). */
export async function quickTestProvider(providerId: string, overrides: ProviderOverrides = {}, timeoutMs = 9_000): Promise<ProviderQuickTest> {
  const def = getProviderDef(providerId);
  const start = Date.now();
  const model = overrides[providerId]?.models?.[0] || def?.models()[0] || '';
  const modelRef = providerId + ':' + model;
  try {
    if (!def || !model) throw new Error('没有可测试的模型');
    const ep = endpoint(modelRef, overrides);
    if (def.protocol === 'gemini') {
      // Key-save checks validate authentication and model availability, without starting a billed generation.
      // A slow first inference must not be reported as an invalid key or failed network connection.
      const response = await connect(ep, geminiPath(ep.base, '/models/' + encodeURIComponent(ep.model)), undefined, AbortSignal.timeout(timeoutMs));
      await response.body?.cancel();
      return { ok: true, latencyMs: Date.now() - start, message: 'Key 与模型已验证', modelRef };
    }
    const send = protocol(ep, {
      system: 'Reply with OK.', history: [{ role: 'user', content: 'OK?' }], signal: AbortSignal.timeout(timeoutMs),
      maxTokens: 32, fast: true, tools: false, onDelta: () => {},
    });
    // Any complete streamed answer proves the key, endpoint and model work; the text itself doesn't matter.
    await send(0);
    return { ok: true, latencyMs: Date.now() - start, message: '已连接', modelRef };
  } catch (error) {
    const status = (error as { status?: number }).status;
    const raw = error instanceof Error ? error.message : '';
    const message = status === 401 || status === 403 ? 'Key 无效或没有权限'
      : status === 404 ? '接口地址或模型不存在'
        : status === 429 ? '服务繁忙或额度不足（HTTP 429）'
          : /timeout|超时|aborted/i.test(raw) || (error as { name?: string }).name === 'TimeoutError' ? '连接超时，请检查网络或代理'
            : raw || '连接失败';
    return { ok: false, latencyMs: Date.now() - start, message, modelRef };
  }
}

export interface ModelImage { mimeType: string; base64: string }
interface ModelMessage { role: 'user' | 'assistant'; content: string; images?: ModelImage[] }
export interface StreamCompletionParams {
  modelRef: string;
  reasoningEffort?: ReasoningEffort;
  overrides?: ProviderOverrides;
  system: string;
  messages: ModelMessage[];
  signal: AbortSignal;
  fast?: boolean;
  sessionId?: string;
  onDelta: (chunk: string) => void;
  maxTokens?: number;
  temperature?: number;
  budget?: AiRequestBudget;
  onUsage?: (usage: AiUsage) => void;
}

interface AgentRunCallbacks {
  onDelta: (text: string) => void;
  onToolStart: (name: string) => void;
  onToolResult: (receipt: ToolReceipt) => void;
  onUsage?: (usage: AiUsage) => void;
  /** Heartbeat (~1.5 s) while the model streams hidden reasoning; elapsed ms since the round started. */
  onThinking?: (elapsedMs: number) => void;
  onProgress?: (phase: AiRunProgress['phase'], round?: number) => void;
}

export interface RunAgentTurnParams {
  reasoningEffort?: ReasoningEffort;
  budget?: AiRequestBudget;
  store: WorkspaceStore;
  runId: string;
  modelRef: string;
  overrides?: ProviderOverrides;
  systemInstruction: string;
  history: ModelMessage[];
  userInstruction: string;
  scope: ContextScope;
  threadId: string;
  signal: AbortSignal;
  sessionId?: string;
  callbacks: AgentRunCallbacks;
  toolRoundBudget?: number;
  resumeFrom?: string;
  attachments?: AttachmentService;
  youtube?: YoutubeService;
  webSearch?: WebSearchService;
  ruleContext?: ToolRuleContext;
  timeZone?: string;
  allowedTools?: ReadonlySet<string> | null;
  cancelThread?: (threadId: string) => void;
  /** Destructive tools always ask for confirmation in this run. */
  forceConfirm?: boolean;
  capabilityProfile?: AgentCapabilityProfile;
  useCompactTools?: boolean;
  enableProtocolCaching?: boolean;
  enableRunReadDedup?: boolean;
  enableTerminalCardShortCircuit?: boolean;
  guardrails?: Partial<RunGuardrails>;
  knownContextPageRevisions?: Record<string, number>;
}

type Json = Record<string, unknown>;
interface ToolCall { id: string; name: string; args: Record<string, unknown> }
interface Round {
  text: string;
  calls: ToolCall[];
  appendResults: (outputs: Json[]) => void;
  usage?: AiUsage;
}

interface ProtocolOptions {
  useCompactTools?: boolean;
  enableProtocolCaching?: boolean;
  trace?: ProviderTraceContext;
  system: string;
  history: ModelMessage[];
  signal: AbortSignal;
  sessionId?: string;
  maxTokens?: number;
  temperature?: number;
  fast?: boolean;
  tools: boolean;
  allowedTools?: ReadonlySet<string> | null;
  onDelta: (text: string) => void;
  /** Called as soon as a tool call's name is known, before its (possibly long) arguments finish streaming. */
  onToolStart?: (name: string) => void;
  onThinking?: (elapsedMs: number) => void;
  onProgress?: (phase: AiRunProgress['phase'], round?: number) => void;
  budget?: AiRequestBudget;
}

const THINKING_BEAT_MS = 1_500;

/** Throttles reasoning-token callbacks into a ~1.5 s heartbeat carrying elapsed time. */
function thinkingBeat(opts: Pick<ProtocolOptions, 'onThinking'>, startedAt: number) {
  let last = 0;
  return () => {
    if (!opts.onThinking) return;
    const now = Date.now();
    if (now - last < THINKING_BEAT_MS) return;
    last = now;
    opts.onThinking(now - startedAt);
  };
}

export async function streamCompletionWithUsage(params: StreamCompletionParams): Promise<{text: string; usage?: AiUsage}> {
  const ep = endpoint(params.modelRef, params.overrides, params.reasoningEffort);
  const round = await protocol(ep, { ...params, history: params.messages, tools: false })(0);
  params.budget?.observe(round.usage);
  const usage = round.usage ? enrichUsageWithCost(params.modelRef, { ...round.usage, modelCalls: 1, toolCalls: 0, usageSource: round.usage.usageSource || 'provider' }) : undefined;
  if (usage) params.onUsage?.(usage);
  if (!round.text.trim()) throw new ProviderStreamError('模型返回了空白回复');
  return {text: round.text, usage};
}
export async function streamCompletion(params: StreamCompletionParams): Promise<string> {
  return (await streamCompletionWithUsage(params)).text;
}

export function computeReadDedupKey(store: WorkspaceStore, name: string, args: Record<string, unknown>): string | null {
  if (name === 'get_page' && typeof args.page_id === 'string') {
    const page = store.getPage(args.page_id);
    if (!page) return null;
    return `page:${page.id}:r${page.revision}:${args.block_id ?? ''}:${args.heading_id ?? ''}:${args.offset ?? 0}:${args.limit ?? 80}`;
  }
  if (name === 'batch_get_pages' && Array.isArray(args.page_ids) && args.page_ids.length > 0) {
    const ids = (args.page_ids as unknown[]).filter((x): x is string => typeof x === 'string').slice().sort();
    const parts: string[] = [];
    for (const id of ids) {
      const p = store.getPage(id);
      if (!p) return null;
      parts.push(`${p.id}@r${p.revision}`);
    }
    return `batch:${parts.join(',')}:${args.limit ?? 80}`;
  }
  if (name === 'workspace_query' && args.action === 'get_pages') {
    const rawIds = Array.isArray(args.page_ids)
      ? (args.page_ids as unknown[]).filter((x): x is string => typeof x === 'string')
      : typeof args.page_id === 'string'
        ? [args.page_id]
        : [];
    if (!rawIds.length) return null;
    const parts: string[] = [];
    for (const id of rawIds.slice().sort()) {
      const p = store.getPage(id);
      if (!p) return null;
      parts.push(`${p.id}@r${p.revision}`);
    }
    return `wq_pages:${parts.join(',')}:${args.block_id ?? ''}:${args.heading_id ?? ''}:${args.offset ?? 0}:${args.limit ?? 80}`;
  }
  if (name === 'read_attachment' && typeof args.attachment_id === 'string') {
    const att = store.getAttachment(args.attachment_id);
    if (!att) return null;
    return `att:${att.id}:${att.hash}:${args.offset ?? 0}:${args.limit ?? 20000}`;
  }
  return null;
}

function accountedUsage(usage: AiUsage | undefined, request: unknown, text: string): AiUsage {
  const estimated = usage?.inputTokens === undefined || usage?.outputTokens === undefined;
  return { ...usage, inputTokens: usage?.inputTokens ?? estimateRequestTokens(request),
    outputTokens: usage?.outputTokens ?? estimateTextTokens(text),usageSource:estimated ? 'estimated' : 'provider' };
}

function addUsage(total: AiUsage | undefined, usage: AiUsage): AiUsage {
  const merged: AiUsage = { ...total, usageSource: total?.usageSource === 'estimated' || usage.usageSource === 'estimated' ? 'estimated' : 'provider' };
  for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (usage[key] !== undefined) merged[key] = (merged[key] ?? 0) + usage[key]!;
  }
  return merged;
}

export async function runAgentTurn(params: RunAgentTurnParams): Promise<{ fullText: string; receipts: ToolReceipt[]; usage?: AiUsage; efficiency: ToolEfficiencyMetrics }> {
  const ep = endpoint(params.modelRef, params.overrides, params.reasoningEffort);
  const efficiency: ToolEfficiencyMetrics = { modelRequests: 0, toolCalls: 0, readCacheHits: 0, parallelReadBatches: 0, reusedResultChars: 0 };
  const guardrails = { ...DEFAULT_RUN_GUARDRAILS, ...params.guardrails };
  const reads = new ToolReadCache(params.store, efficiency);
  const references = new ToolResultReferences(efficiency);
  // Tools announced early (name seen in the stream) aren't announced again right before they execute.
  let announced = 0;
  const send = protocol(ep, {
    ...params, trace: { id: params.runId, kind: 'app' }, system: params.systemInstruction, tools: ep.setup?.tools !== false, onDelta: params.callbacks.onDelta,
    onToolStart: (name) => { announced += 1; params.callbacks.onToolStart(name); },
    onThinking: params.callbacks.onThinking,
    onProgress: params.callbacks.onProgress,
  });
  const receipts: ToolReceipt[] = [];
  const attempts = new Map<string, number>();
  const budget = Math.min(100, Math.max(1, params.toolRoundBudget ?? 36));
  let fullText = '';
  let usage: AiUsage | undefined;
  let calls = 0;
  let outputBytes = 0;
  const finalUsage = () => enrichUsageWithCost(params.modelRef, { ...usage, modelCalls: efficiency.modelRequests, toolCalls: calls,
    callsAvoided: receipts.some(r => r.status === 'pending_confirmation' || r.choices?.options.length) ? 1 : 0, usageSource: usage?.usageSource || (usage?.inputTokens === undefined ? 'estimated' : 'provider') });
  const interactiveSignatures = new Set<string>();
  for (let round = 0; round < budget; round++) {
    params.signal.throwIfAborted();
    announced = 0;
    efficiency.modelRequests++;
    const result = await send(round);
    params.budget?.observe(result.usage);
    fullText += result.text;
    if (result.usage) {
      usage = addUsage(usage, result.usage);
      params.callbacks.onUsage?.(finalUsage());
    }
    if (result.calls.length && ((finalUsage().uncachedInputTokens ?? 0) > guardrails.maxRunUncachedInputTokens || (finalUsage().costUsd ?? 0) > guardrails.maxRunCostUsd)) throw new ProviderStreamError('本次任务达到 Token/费用熔断上限，已保存进度，可继续任务', true);
    if (!result.calls.length) {
      // Some providers end with an empty text turn after a successful edit. Never leave only an action card.
      if (!result.text.trim() && receipts.some(receipt => receipt.status === 'success' && (receipt.workspaceChanged || receipt.clientAction))) {
        const outcome = buildToolOutcomeReply(receipts);
        const suffix = (fullText.trim() ? '\n\n' : '') + outcome;
        fullText += suffix;
        params.callbacks.onDelta(suffix);
      }
      const hasInteractiveOrActionCard = receipts.some(
        (r) => Boolean(r.choices?.options?.length) || r.status === 'pending_confirmation' || r.workspaceChanged || Boolean(r.clientAction),
      );
      if (!fullText.trim() && !hasInteractiveOrActionCard) {
        throw new ProviderStreamError('模型返回了空白的最终回复', Boolean(fullText));
      }
      return { fullText: fullText.trimEnd(), receipts, usage: finalUsage(), efficiency };
    }
    if (result.text && !result.text.endsWith('\n')) {
      fullText += '\n\n';
      params.callbacks.onDelta('\n\n');
    }
    const results: Json[] = [];
    const execute = async (call: ToolCall, index: number) => {
      params.signal.throwIfAborted();
      const signature = canonicalArguments([call.name, call.args]);
      if (interactiveSignatures.has(signature)) return null;
      const repeated = (attempts.get(signature) ?? 0) + 1;
      attempts.set(signature, repeated);
      calls += 1;
      efficiency.toolCalls++;
      if (repeated > guardrails.maxIdenticalCalls || calls > budget * 5) throw new ProviderStreamError('任务已保存进度，重复调用或工具预算达到上限', true);
      if (index >= announced) params.callbacks.onToolStart(call.name);
      const invoke = () => executeWorkspaceTool(params.store, call.name, call.args, {
        runId: params.runId, toolCallId: round + ':' + call.id,
        userInstruction: params.userInstruction, scope: params.scope, threadId: params.threadId, resumeFrom: params.resumeFrom, attachments: params.attachments, youtube: params.youtube, webSearch: params.webSearch, ruleContext: params.ruleContext, signal: params.signal, timeZone: params.timeZone,
        allowedTools: params.allowedTools, cancelThread: params.cancelThread, forceConfirm: params.forceConfirm, capabilityProfile: params.capabilityProfile,
      });
      const opId = params.runId + ':' + round + ':' + call.id;
      const output = params.enableRunReadDedup !== false && (CACHEABLE_READ_TOOLS.has(call.name) || call.name === 'workspace_query')
        ? await reads.read(call.name, call.args, opId, invoke) : await invoke();
      if (output.receipt.status === 'pending_confirmation' || output.receipt.choices?.options.length) interactiveSignatures.add(signature);
      return { call, output };
    };
    const isParallelReadTool = (toolName: string) =>
      CACHEABLE_READ_TOOLS.has(toolName) || toolName === 'workspace_query' || toolName === 'web_search' || toolName === 'web_fetch';
    for (let index = 0; index < result.calls.length;) {
      // Consecutive pure reads overlap; every write / card / unknown tool is an ordering barrier.
      let end = index + 1;
      if (isParallelReadTool(result.calls[index].name)) {
        while (end < result.calls.length && end - index < PARALLEL_READ_LIMIT && isParallelReadTool(result.calls[end].name)) end++;
      }
      if (end - index > 1) efficiency.parallelReadBatches++;
      const batch = await Promise.all(result.calls.slice(index, end).map((call, offset) => execute(call, index + offset)));
      // Publish in provider order so IDs, receipts and all three wire protocols stay aligned.
      for (const item of batch) {
        if (!item) continue;
        const { call, output } = item;
        receipts.push(output.receipt);
        params.callbacks.onToolResult(output.receipt);
        if (output.receipt.status === 'success' && call.name === 'delete_threads' && Array.isArray(output.modelOutput.thread_ids)
          && output.modelOutput.thread_ids.includes(params.threadId)) return { fullText, receipts, usage: finalUsage(), efficiency };
        const encoded = references.encode(call.name, output.modelOutput);
        outputBytes += new TextEncoder().encode(JSON.stringify(encoded)).byteLength;
        if (outputBytes > guardrails.maxToolOutputBytes) throw new ProviderStreamError('工具累计返回内容达到任务预算，已保存进度，可继续任务', true);
        results.push(encoded);
      }
      index = end;
    }
    // The card itself is the response: no second model round to ask the same question again.
    if (receipts.some(r => r.status === 'pending_confirmation' || r.choices?.options.length)) {
      const outcome = buildToolOutcomeReply(receipts);
      if (outcome) {
        const suffix = (fullText.trim() ? '\n\n' : '') + outcome;
        fullText += suffix;
        params.callbacks.onDelta(suffix);
      }
      return { fullText: fullText.trimEnd(), receipts, usage: finalUsage(), efficiency };
    }
    result.appendResults(results);
  }
  throw new ProviderStreamError('工具轮次预算用完，已记录执行进度，可继续任务', true);
}

interface OpenAiEvent {
  error?: { message?: string };
  choices?: Array<{
    finish_reason?: string | null;
    delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{
      index: number; id?: string; function?: { name?: string; arguments?: string };
    }> };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number };
}
interface GeminiPart {
  text?: string; thought?: boolean; thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Json };
}
interface GeminiEvent {
  error?: { message?: string };
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: GeminiPart[] } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
}
interface AnthropicPart extends Json {
  type: string;
  id?: string; name?: string; input?: Json; text?: string; thinking?: string; signature?: string;
}
interface AnthropicEvent {
  type: string; index?: number;
  message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
  content_block?: AnthropicPart;
  delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; signature?: string; stop_reason?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
}

function protocol(ep: Endpoint, opts: ProtocolOptions): (round: number) => Promise<Round> {
  if (ep.def.protocol === 'gemini') return geminiProtocol(ep, opts);
  if (ep.def.protocol === 'anthropic') return anthropicProtocol(ep, opts);
  return openAiProtocol(ep, opts);
}

function openAiProtocol(ep: Endpoint, opts: ProtocolOptions) {
  const messages: Json[] = [{ role: 'system', content: opts.system }, ...opts.history.map((message) => ({
    role: message.role,
    content: message.images?.length ? [
      { type: 'text', text: message.content },
      ...message.images.map(({ mimeType, base64 }) => ({ type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + base64 } })),
    ] : message.content,
  }))];
  const schemas = opts.tools ? (opts.useCompactTools ? getCompactSchemasForAllowed(opts.allowedTools) : getToolSchemasForAllowed(opts.allowedTools)) : null;
  return async (round: number): Promise<Round> => {
    const max = opts.maxTokens ?? ep.setup?.maxOutput;
    const body: Json = {
      model: ep.model, messages, stream: true,
      ...(max ? { [ep.def.protocol === 'openai' ? 'max_completion_tokens' : 'max_tokens']: max } : {}),
      ...(opts.temperature !== undefined && !reasoningProfile(ep.model, ep.def.protocol).mode ? { temperature: opts.temperature } : {}),
      ...(schemas?.openai.length ? { tools: schemas.openai } : {}),
      ...(ep.def.id === 'openai' || ep.def.id === 'openrouter' ? { stream_options: { include_usage: true } } : {}),
      ...reasoningParameters(ep.model, ep.def.protocol, ep.setup?.reasoning),
      ...(opts.fast && !ep.setup?.reasoning && !/kimi.*k3/i.test(ep.model) && /deepseek|glm|kimi/i.test(ep.model) && ep.def.id === 'opencode_go' ? { thinking: { type: 'disabled' } } : {}),
    };
    const roundStartedAt = Date.now();
    const response = await retryConnect(() => {
      opts.onProgress?.('connecting', round + 1);
      return connect(ep, ep.base + '/chat/completions', body, opts.signal, opts.sessionId, undefined, () => opts.onProgress?.('waiting', round + 1), opts.budget);
    }, opts.signal, 2);
    const beat = thinkingBeat(opts, roundStartedAt);
    const calls = new Map<number, { id: string; name: string; raw: string; announced?: boolean }>();
    const idToIdx = new Map<string, number>();
    let text = '', reasoning = '', stop = '', done = false;
    let usage: AiUsage | undefined;
    for await (const payload of iterateSse(response, opts.signal)) {
      if (payload === '[DONE]') { done = true; break; }
      const event = parseSseJson<OpenAiEvent>(payload);
      if (event.error) throw new ProviderStreamError('兼容协议模型返回流式错误', Boolean(text));
      if (event.usage) usage = {
        inputTokens: event.usage.prompt_tokens, outputTokens: event.usage.completion_tokens,
        cachedTokens: event.usage.prompt_tokens_details?.cached_tokens ?? event.usage.prompt_cache_hit_tokens,
      };
      const choice = event.choices?.[0];
      if (choice?.finish_reason) stop = choice.finish_reason;
      if (choice?.delta?.content) { text += choice.delta.content; opts.onDelta(choice.delta.content); }
      const reasoningChunk = choice?.delta?.reasoning_content ?? (choice?.delta as { reasoning?: string } | undefined)?.reasoning;
      if (reasoningChunk) {
        reasoning += reasoningChunk;
        beat();
      }
      for (const fragment of choice?.delta?.tool_calls || []) {
        let idx: number;
        if (typeof fragment.index === 'number') {
          idx = fragment.index;
        } else if (fragment.id && idToIdx.has(fragment.id)) {
          idx = idToIdx.get(fragment.id)!;
        } else if (fragment.id) {
          idx = calls.size;
        } else {
          idx = calls.size > 0 ? calls.size - 1 : 0;
        }
        const call = calls.get(idx) || { id: 'call_' + idx, name: '', raw: '' };
        if (fragment.id) {
          call.id = fragment.id;
          idToIdx.set(fragment.id, idx);
        }
        if (fragment.function?.name) call.name += fragment.function.name;
        if (fragment.function?.arguments) call.raw += fragment.function.arguments;
        calls.set(idx, call);
        if (!call.announced && call.name.trim() && opts.onToolStart && (call.raw.length > 0 || isKnownToolName(call.name.trim()))) {
          // Announce in index order so the runner can skip re-announcing these calls before execution.
          const earlier = [...calls.entries()].filter(([key]) => key < idx).every(([, entry]) => entry.announced);
          if (earlier) {
            call.announced = true;
            opts.onToolStart(call.name.trim());
          }
        }
      }
    }
    opts.signal.throwIfAborted();
    if (stop === 'length') throw new ProviderStreamError('已达到模型输出长度上限，可继续生成', true);
    if (stop && stop !== 'stop' && stop !== 'tool_calls' && stop !== 'function_call') throw new ProviderStreamError('模型提前结束（' + stop + '）', Boolean(text));
    if (!stop && !done) throw new ProviderStreamError('模型流在收到完成标记前断开', Boolean(text));
    if (!calls.size && (stop === 'tool_calls' || stop === 'function_call')) throw new ProviderStreamError('模型未返回有效的工具请求', Boolean(text));
    const toolCalls = [...calls.values()];
    if (toolCalls.some((call) => !call.name.trim())) throw new ProviderStreamError('模型返回了不完整的工具名称', Boolean(text));
    return {
      text, usage: accountedUsage(usage, body, text + toolCalls.map(c => c.raw).join('')), calls: toolCalls.map((call) => ({ id: call.id, name: call.name.trim(), args: parseToolArguments(call.raw) })),
      appendResults(outputs) {
        messages.push({ role: 'assistant', content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}),
          tool_calls: toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name.trim(), arguments: call.raw.trim() || '{}' } })) });
        messages.push(...outputs.map((output, index) => ({ role: 'tool', tool_call_id: toolCalls[index].id, content: JSON.stringify(output) })));
      },
    };
  };
}

function geminiProtocol(ep: Endpoint, opts: ProtocolOptions) {
  const contents: Json[] = opts.history.map((message) => ({
    role: message.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: message.content }, ...(message.images || []).map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.base64 } }))],
  }));
  const schemas = opts.tools ? (opts.useCompactTools ? getCompactSchemasForAllowed(opts.allowedTools) : getToolSchemasForAllowed(opts.allowedTools)) : null;
  return async (round: number): Promise<Round> => {
    const max = opts.maxTokens ?? ep.setup?.maxOutput;
    const roundStartedAt = Date.now();
    const url = geminiPath(ep.base, '/models/' + encodeURIComponent(ep.model) + ':streamGenerateContent?alt=sse');
    const trace = new ProviderRequestTrace(opts.trace || { id: 'gemini-' + crypto.randomUUID(), kind: 'provider-test' }, ep.def.id, ep.model, safeProviderEndpoint(url));
    try {
    const response = await retryConnect(() => {
    opts.onProgress?.('connecting', round + 1);
    return connect(ep, url, {
      systemInstruction: { parts: [{ text: opts.system }] }, contents,
      ...(schemas?.gemini.length ? { tools: [{ functionDeclarations: schemas.gemini }] } : {}),
      generationConfig: {
        ...(max ? { maxOutputTokens: max } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...geminiThinking(ep, opts.fast),
      },
    }, opts.signal, opts.sessionId, trace, () => opts.onProgress?.('waiting', round + 1), opts.budget);
    }, opts.signal, 2);
    let text = '', stop = '';
    let usage: AiUsage | undefined;
    const beat = thinkingBeat(opts, roundStartedAt);
    const parts: GeminiPart[] = [];
    const toolCalls: { name: string; id?: string; args?: Json }[] = [];
    for await (const payload of iterateSse(response, opts.signal, { firstEventTimeoutMs: remainingFirstEventMs(roundStartedAt) })) {
      trace.event();
      const event = parseSseJson<GeminiEvent>(payload);
      if (event.error) {
        const detail = safeUpstreamError(event);
        throw Object.assign(new ProviderStreamError('Gemini 返回流式错误' + (detail.code ? '（' + detail.code + '）' : ''), Boolean(text)), detail);
      }
      if (event.promptFeedback?.blockReason) throw new ProviderStreamError('Gemini 拒绝了模型请求', Boolean(text));
      const candidate = event.candidates?.[0];
      if (candidate?.finishReason) stop = candidate.finishReason;
      for (const part of candidate?.content?.parts ?? []) {
        parts.push(part);
        if (part.text && !part.thought) { trace.text(); text += part.text; opts.onDelta(part.text); }
        if (part.thought) beat();
        if (part.functionCall) {
          toolCalls.push(part.functionCall);
          opts.onToolStart?.(part.functionCall.name);
        }
      }
      if (event.usageMetadata) {
        const data = event.usageMetadata;
        usage = {
          inputTokens: data.promptTokenCount,
          outputTokens: data.candidatesTokenCount === undefined && data.thoughtsTokenCount === undefined ? undefined : (data.candidatesTokenCount || 0) + (data.thoughtsTokenCount || 0),
          cachedTokens: data.cachedContentTokenCount,
        };
      }
    }
    opts.signal.throwIfAborted();
    if (stop === 'MAX_TOKENS') throw new ProviderStreamError('Gemini 已达到输出长度上限，可继续生成', true);
    if (stop !== 'STOP') throw new ProviderStreamError(stop ? 'Gemini 提前结束（' + stop + '）' : 'Gemini 流在收到完成标记前断开', Boolean(text));
    trace.emit('done');
    return {
      text, usage: accountedUsage(usage, {system:opts.system,contents,tools:schemas?.gemini}, text + JSON.stringify(toolCalls)),
      calls: toolCalls.map((call, index) => ({ id: call.id || String(index), name: call.name, args: parseToolArguments(call.args) })),
      appendResults(outputs) {
        contents.push({ role: 'model', parts });
        contents.push({ role: 'user', parts: outputs.map((output, index) => ({ functionResponse: { id: toolCalls[index].id, name: toolCalls[index].name, response: output } })) });
      },
    };
    } catch (error) {
      const detail = error as { code?: string; category?: string; upstreamStatus?: number };
      trace.error(detail.code, detail.category, detail.upstreamStatus);
      throw error;
    }
  };
}

function anthropicProtocol(ep: Endpoint, opts: ProtocolOptions) {
  const messages: Json[] = opts.history.map((message) => ({
    role: message.role,
    content: message.images?.length ? [{ type: 'text', text: message.content }, ...message.images.map((image) => ({
      type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 },
    }))] : message.content,
  }));
  const schemas = opts.tools ? (opts.useCompactTools ? getCompactSchemasForAllowed(opts.allowedTools) : getToolSchemasForAllowed(opts.allowedTools)) : null;
  // Native Anthropic opt-in; leave custom gateways' request contracts untouched.
  const nativeCaching = opts.enableProtocolCaching !== false && new URL(ep.base).hostname === 'api.anthropic.com' && opts.history.length > 1;
  return async (round: number): Promise<Round> => {
    const roundStartedAt = Date.now();
    const response = await retryConnect(() => {
    opts.onProgress?.('connecting', round + 1);
    return connect(ep, anthropicPath(ep.base, '/messages'), {
      model: ep.model, max_tokens: opts.maxTokens ?? ep.setup?.maxOutput ?? 8192,
      system: nativeCaching ? [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }] : opts.system,
      messages, stream: true, ...(nativeCaching ? { cache_control: { type: 'ephemeral' } } : {}),
      ...(schemas?.anthropic.length ? { tools: schemas.anthropic } : {}),
      ...reasoningParameters(ep.model, ep.def.protocol, ep.setup?.reasoning),
      ...(opts.temperature !== undefined && !ep.setup?.reasoning ? { temperature: opts.temperature } : {}),
    }, opts.signal, opts.sessionId, undefined, () => opts.onProgress?.('waiting', round + 1), opts.budget);
    }, opts.signal, 2);
    const blocks: AnthropicPart[] = [];
    const partial = new Map<number, string>();
    let text = '', stop = '', done = false;
    let usage: AiUsage | undefined;
    const beat = thinkingBeat(opts, roundStartedAt);
    for await (const payload of iterateSse(response, opts.signal)) {
      const event = parseSseJson<AnthropicEvent>(payload);
      if (event.type === 'error') throw new ProviderStreamError('Anthropic 返回流式错误', Boolean(text));
      if (event.type === 'message_start' && event.message?.usage) {
        const data = event.message.usage;
        usage = { inputTokens: (data.input_tokens || 0) + (data.cache_read_input_tokens || 0) + (data.cache_creation_input_tokens || 0), cachedTokens: data.cache_read_input_tokens, cacheWriteTokens: data.cache_creation_input_tokens };
      } else if (event.type === 'content_block_start' && event.index !== undefined && event.content_block) {
        blocks[event.index] = { ...event.content_block };
        if (event.content_block.text) { text += event.content_block.text; opts.onDelta(event.content_block.text); }
        if (event.content_block.type === 'tool_use' && event.content_block.name) opts.onToolStart?.(event.content_block.name);
      } else if (event.type === 'content_block_delta' && event.index !== undefined && event.delta) {
        const block = blocks[event.index];
        const delta = event.delta;
        if (!block) throw new ProviderStreamError('Anthropic 流内容块顺序无效', Boolean(text));
        if (delta.text) { block.text = (block.text || '') + delta.text; text += delta.text; opts.onDelta(delta.text); }
        if (delta.partial_json) partial.set(event.index, (partial.get(event.index) || '') + delta.partial_json);
        if (delta.thinking) { block.thinking = (block.thinking || '') + delta.thinking; beat(); }
        if (delta.signature) block.signature = (block.signature || '') + delta.signature;
      } else if (event.type === 'message_delta') {
        stop = event.delta?.stop_reason || stop;
        if (event.usage?.output_tokens !== undefined) usage = { ...usage, outputTokens: event.usage.output_tokens };
      } else if (event.type === 'message_stop') {
        done = true;
        break;
      }
    }
    opts.signal.throwIfAborted();
    if (stop === 'max_tokens') throw new ProviderStreamError('Anthropic 已达到输出长度上限，可继续生成', true);
    if (!done || !stop) throw new ProviderStreamError('Anthropic 流在收到完成标记前断开', Boolean(text));
    if (!['end_turn', 'stop_sequence', 'tool_use'].includes(stop)) throw new ProviderStreamError('Anthropic 提前结束（' + stop + '）', Boolean(text));
    const calls = blocks.flatMap((block, index) => {
      if (block.type !== 'tool_use' || !block.id || !block.name) return [];
      block.input = parseToolArguments(partial.get(index) || block.input);
      return [{ id: block.id, name: block.name, args: block.input }];
    });
    if ((stop === 'tool_use') !== Boolean(calls.length)) throw new ProviderStreamError('Anthropic 工具调用不完整', Boolean(text));
    return { text, usage: accountedUsage(usage, {system:opts.system,messages,tools:schemas?.anthropic}, text + JSON.stringify(calls)), calls, appendResults(outputs) {
      messages.push({ role: 'assistant', content: blocks });
      messages.push({ role: 'user', content: outputs.map((output, index) => ({ type: 'tool_result', tool_use_id: calls[index].id, content: JSON.stringify(output), is_error: output.ok === false })) });
    } };
  };
}
