/**
 * Real token accounting, multi-provider USD pricing, and cost observability ledger.
 * Works identically on Node.js and Cloudflare Workers (zero heavy binary dependencies).
 */
import type { AiTelemetryModelBucket, AiTelemetryRecord, AiTelemetrySummary, AiUsage } from '../../src/types/workspace';

export interface ModelPricing {
  /** USD per 1,000,000 uncached input tokens. */
  inputPer1M: number;
  /** USD per 1,000,000 cached input read tokens. */
  cachedInputPer1M: number;
  /** USD per 1,000,000 cache-creation input tokens (Anthropic 1.25x, others 1.0x). */
  cacheWritePer1M: number;
  /** USD per 1,000,000 output tokens (including thinking/reasoning tokens). */
  outputPer1M: number;
  /** Minimum prefix tokens required by provider before KV cache kicks in. */
  minCachePrefixTokens: number;
  /** Default warm cache TTL in milliseconds. */
  cacheTtlMs: number;
  /** Whether pricing came from an exact model match or a tier fallback. */
  pricingSource: 'catalog' | 'fallback';
}

export type AiTelemetryEvent = AiTelemetryRecord;
export type AiTelemetryKind = AiTelemetryRecord['kind'];

export interface CostBreakdown {
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalInputTokens: number;
  cacheHitRate: number;
  inputCostUsd: number;
  cachedCostUsd: number;
  cacheWriteCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  pricingSource: 'catalog' | 'fallback';
}

export interface TelemetryAggregateBucket {
  requests: number;
  modelCalls: number;
  toolCalls: number;
  callsAvoided: number;
  fastPathHits: number;
  responseCacheHits: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  estimatedBaselineCostUsd: number;
}

export interface AiTelemetryState {
  since: string;
  updatedAt: string;
  totals: TelemetryAggregateBucket;
  byModel: Record<string, TelemetryAggregateBucket>;
  byKind: Record<AiTelemetryKind, { requests: number; modelCalls: number; costUsd: number }>;
  recent: AiTelemetryRecord[];
}

const PRICING_RULES: Array<{ match: RegExp; pricing: Omit<ModelPricing, 'pricingSource'> }> = [
  // Anthropic Claude
  {
    match: /claude-3-5-haiku|claude-haiku/i,
    pricing: { inputPer1M: 0.8, cachedInputPer1M: 0.08, cacheWritePer1M: 1.0, outputPer1M: 4.0, minCachePrefixTokens: 2048, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /claude-opus/i,
    pricing: { inputPer1M: 15.0, cachedInputPer1M: 1.5, cacheWritePer1M: 18.75, outputPer1M: 75.0, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /claude-sonnet|claude-4|claude-3-7/i,
    pricing: { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  // Google Gemini
  {
    match: /gemini-3\.1-flash-lite|flash-lite/i,
    pricing: { inputPer1M: 0.1, cachedInputPer1M: 0.01, cacheWritePer1M: 0.1, outputPer1M: 0.4, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /gemini-4-neon|gemini-2\.5-pro|gemini-3.*pro/i,
    pricing: { inputPer1M: 1.25, cachedInputPer1M: 0.125, cacheWritePer1M: 1.25, outputPer1M: 10.0, minCachePrefixTokens: 2048, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /gemini-4-carbon|gemini-4-argon/i,
    pricing: { inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, minCachePrefixTokens: 2048, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /gemini-4-hydrogen|gemini-2\.5-flash|gemini/i,
    pricing: { inputPer1M: 0.3, cachedInputPer1M: 0.03, cacheWritePer1M: 0.3, outputPer1M: 2.5, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  // OpenAI
  {
    match: /gpt-4o-mini|gpt-4\.1-mini|gpt-5-mini/i,
    pricing: { inputPer1M: 0.4, cachedInputPer1M: 0.1, cacheWritePer1M: 0.4, outputPer1M: 1.6, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /gpt-4o|gpt-4\.1|gpt-5/i,
    pricing: { inputPer1M: 2.5, cachedInputPer1M: 1.25, cacheWritePer1M: 2.5, outputPer1M: 10.0, minCachePrefixTokens: 1024, cacheTtlMs: 5 * 60_000 },
  },
  // DeepSeek
  {
    match: /deepseek-reasoner|deepseek-v4-pro/i,
    pricing: { inputPer1M: 0.55, cachedInputPer1M: 0.055, cacheWritePer1M: 0.55, outputPer1M: 2.19, minCachePrefixTokens: 64, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /deepseek/i,
    pricing: { inputPer1M: 0.27, cachedInputPer1M: 0.027, cacheWritePer1M: 0.27, outputPer1M: 1.1, minCachePrefixTokens: 64, cacheTtlMs: 5 * 60_000 },
  },
  // Kimi / GLM / Qwen
  {
    match: /kimi/i,
    pricing: { inputPer1M: 0.6, cachedInputPer1M: 0.15, cacheWritePer1M: 0.6, outputPer1M: 2.5, minCachePrefixTokens: 256, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /glm-5\.3-flash|glm.*flash/i,
    pricing: { inputPer1M: 0.15, cachedInputPer1M: 0.03, cacheWritePer1M: 0.15, outputPer1M: 0.6, minCachePrefixTokens: 256, cacheTtlMs: 5 * 60_000 },
  },
  {
    match: /glm|qwen/i,
    pricing: { inputPer1M: 0.5, cachedInputPer1M: 0.1, cacheWritePer1M: 0.5, outputPer1M: 2.0, minCachePrefixTokens: 256, cacheTtlMs: 5 * 60_000 },
  },
];

const FALLBACK_PRICING: ModelPricing = {
  inputPer1M: 1.0,
  cachedInputPer1M: 0.1,
  cacheWritePer1M: 1.0,
  outputPer1M: 4.0,
  minCachePrefixTokens: 1024,
  cacheTtlMs: 5 * 60_000,
  pricingSource: 'fallback',
};

export function resolveModelPricing(modelRef: string): ModelPricing {
  const clean = (modelRef || '').trim();
  for (const rule of PRICING_RULES) {
    if (rule.match.test(clean)) return { ...rule.pricing, pricingSource: 'catalog' };
  }
  return FALLBACK_PRICING;
}

/**
 * Deterministic BPE-calibrated token estimator for mixed CJK / English / JSON text.
 * Calibrated against cl100k / o200k / Claude / Gemini tokenizers without heavy WASM tables:
 * - CJK ideographs & full-width punctuation: ~1.05 tokens / char
 * - JSON/structural punctuation (`{}[]":,`): ~0.45 tokens / char
 * - ASCII prose/identifiers: ~0.27 tokens / char
 */
export function estimateTokens(input: string): number {
  if (!input) return 0;
  let cjk = 0;
  let punct = 0;
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else if (code < 128) {
      if (
        code === 123 || code === 125 || code === 91 || code === 93 ||
        code === 34 || code === 58 || code === 44 || code === 10
      ) {
        punct += 1;
      } else {
        ascii += 1;
      }
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.05 + punct * 0.45 + ascii * 0.27 + other * 0.85));
}

export function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return estimateTokens(typeof value === 'string' ? value : JSON.stringify(value));
}

export function computeCostBreakdown(modelRef: string, usage: AiUsage | undefined): CostBreakdown {
  const pricing = resolveModelPricing(modelRef);
  const totalInputTokens = Math.max(0, Math.round(usage?.inputTokens ?? 0));
  const cachedTokens = Math.min(totalInputTokens, Math.max(0, Math.round(usage?.cachedTokens ?? 0)));
  const cacheWriteTokens = Math.min(
    Math.max(0, totalInputTokens - cachedTokens),
    Math.max(0, Math.round(usage?.cacheWriteTokens ?? 0)),
  );
  const uncachedInputTokens = Math.max(0, totalInputTokens - cachedTokens - cacheWriteTokens);
  const outputTokens = Math.max(0, Math.round(usage?.outputTokens ?? 0));
  const reasoningTokens = Math.min(outputTokens, Math.max(0, Math.round(usage?.reasoningTokens ?? 0)));

  const inputCostUsd = (uncachedInputTokens / 1_000_000) * pricing.inputPer1M;
  const cachedCostUsd = (cachedTokens / 1_000_000) * pricing.cachedInputPer1M;
  const cacheWriteCostUsd = (cacheWriteTokens / 1_000_000) * pricing.cacheWritePer1M;
  const outputCostUsd = (outputTokens / 1_000_000) * pricing.outputPer1M;
  const totalCostUsd = inputCostUsd + cachedCostUsd + cacheWriteCostUsd + outputCostUsd;
  const cacheHitRate = totalInputTokens > 0 ? cachedTokens / totalInputTokens : 0;

  return {
    uncachedInputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalInputTokens,
    cacheHitRate,
    inputCostUsd,
    cachedCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd,
    pricingSource: pricing.pricingSource,
  };
}

export function enrichUsageWithCost(modelRef: string, usage: AiUsage): AiUsage {
  const breakdown = computeCostBreakdown(modelRef, usage);
  return {
    ...usage,
    inputTokens: breakdown.totalInputTokens,
    uncachedInputTokens: breakdown.uncachedInputTokens,
    cachedTokens: breakdown.cachedTokens,
    cacheWriteTokens: breakdown.cacheWriteTokens || undefined,
    outputTokens: breakdown.outputTokens,
    reasoningTokens: breakdown.reasoningTokens || undefined,
    cacheHitRate: Math.round(breakdown.cacheHitRate * 1000) / 1000,
    costUsd: Number(breakdown.totalCostUsd.toFixed(6)),
  };
}

export function emptyBucket(): TelemetryAggregateBucket {
  return {
    requests: 0,
    modelCalls: 0,
    toolCalls: 0,
    callsAvoided: 0,
    fastPathHits: 0,
    responseCacheHits: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    estimatedBaselineCostUsd: 0,
  };
}

export function createEmptyTelemetryState(now = new Date().toISOString()): AiTelemetryState {
  return {
    since: now,
    updatedAt: now,
    totals: emptyBucket(),
    byModel: {},
    byKind: {
      chat: { requests: 0, modelCalls: 0, costUsd: 0 },
      inline: { requests: 0, modelCalls: 0, costUsd: 0 },
      compact: { requests: 0, modelCalls: 0, costUsd: 0 },
      test: { requests: 0, modelCalls: 0, costUsd: 0 },
    },
    recent: [],
  };
}

function accumulate(bucket: TelemetryAggregateBucket, ev: AiTelemetryEvent): void {
  const uncached = Math.max(0, ev.inputTokens - ev.cachedTokens - ev.cacheWriteTokens);
  bucket.requests += 1;
  bucket.modelCalls += ev.modelCalls;
  bucket.toolCalls += ev.toolCalls;
  bucket.callsAvoided += ev.callsAvoided;
  if (ev.fastPath) bucket.fastPathHits += 1;
  if (ev.responseCacheHit) bucket.responseCacheHits += 1;
  bucket.inputTokens += ev.inputTokens;
  bucket.uncachedInputTokens += uncached;
  bucket.cachedTokens += ev.cachedTokens;
  bucket.cacheWriteTokens += ev.cacheWriteTokens;
  bucket.outputTokens += ev.outputTokens;
  bucket.reasoningTokens += ev.reasoningTokens;
  bucket.costUsd = Number((bucket.costUsd + ev.costUsd).toFixed(8));
  bucket.estimatedBaselineCostUsd = Number((bucket.estimatedBaselineCostUsd + ev.estimatedBaselineCostUsd).toFixed(8));
}

const MAX_RECENT_EVENTS = 120;

export function recordTelemetryEvent(state: AiTelemetryState, event: AiTelemetryEvent): AiTelemetryState {
  state.updatedAt = event.timestamp;
  accumulate(state.totals, event);
  const modelKey = event.modelRef || 'unknown';
  if (!state.byModel[modelKey]) state.byModel[modelKey] = emptyBucket();
  accumulate(state.byModel[modelKey], event);
  if (!state.byKind[event.kind]) state.byKind[event.kind] = { requests: 0, modelCalls: 0, costUsd: 0 };
  state.byKind[event.kind].requests += 1;
  state.byKind[event.kind].modelCalls += event.modelCalls;
  state.byKind[event.kind].costUsd = Number((state.byKind[event.kind].costUsd + event.costUsd).toFixed(8));
  state.recent.unshift(event);
  if (state.recent.length > MAX_RECENT_EVENTS) state.recent.length = MAX_RECENT_EVENTS;
  return state;
}

export function summarizeTelemetry(rawState?: AiTelemetryState): AiTelemetrySummary {
  const state = rawState ?? createEmptyTelemetryState();
  const t = state.totals;
  const cacheHitRate = t.inputTokens > 0 ? t.cachedTokens / t.inputTokens : 0;
  const zeroCallRate = t.requests > 0 ? (t.fastPathHits + t.responseCacheHits) / t.requests : 0;
  const baseline = Math.max(t.costUsd, t.estimatedBaselineCostUsd);
  const savingsUsd = Math.max(0, baseline - t.costUsd);
  const costReductionFactor = t.costUsd > 0 ? baseline / t.costUsd : baseline > 0 ? 999 : 1;
  const avgCostPerReq = t.requests > 0 ? t.costUsd / t.requests : 0;
  const avgBaselinePerReq = t.requests > 0 ? baseline / t.requests : 0;

  const byModel: AiTelemetryModelBucket[] = Object.entries(state.byModel)
    .map(([modelRef, bucket]) => ({
      modelRef,
      requests: bucket.requests,
      modelCalls: bucket.modelCalls,
      inputTokens: bucket.inputTokens,
      cachedTokens: bucket.cachedTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens,
      cacheHitRate: bucket.inputTokens > 0 ? Math.round((bucket.cachedTokens / bucket.inputTokens) * 10000) / 10000 : 0,
      costUsd: bucket.costUsd,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);

  return {
    since: state.since,
    totals: {
      requests: t.requests,
      modelCalls: t.modelCalls,
      callsAvoided: t.callsAvoided,
      fastPathHits: t.fastPathHits,
      responseCacheHits: t.responseCacheHits,
      toolCalls: t.toolCalls,
      inputTokens: t.inputTokens,
      cachedTokens: t.cachedTokens,
      cacheWriteTokens: t.cacheWriteTokens,
      uncachedInputTokens: t.uncachedInputTokens,
      outputTokens: t.outputTokens,
      reasoningTokens: t.reasoningTokens,
      cacheHitRate: Math.round(cacheHitRate * 10000) / 10000,
      zeroCallRate: Math.round(zeroCallRate * 10000) / 10000,
      costUsd: t.costUsd,
      estimatedBaselineCostUsd: baseline,
      savingsUsd: Number(savingsUsd.toFixed(6)),
      costReductionFactor: Number.isFinite(costReductionFactor) ? Number(costReductionFactor.toFixed(2)) : 999,
      projectedDailyAt1MUsd: Number((avgCostPerReq * 1_000_000).toFixed(2)),
      projectedBaselineDailyAt1MUsd: Number((avgBaselinePerReq * 1_000_000).toFixed(2)),
    },
    byModel,
    byKind: {
      chat: { ...(state.byKind?.chat ?? { requests: 0, modelCalls: 0, costUsd: 0 }) },
      inline: { ...(state.byKind?.inline ?? { requests: 0, modelCalls: 0, costUsd: 0 }) },
      compact: { ...(state.byKind?.compact ?? { requests: 0, modelCalls: 0, costUsd: 0 }) },
      test: { ...(state.byKind?.test ?? { requests: 0, modelCalls: 0, costUsd: 0 }) },
    },
    recent: state.recent.slice(0, 50),
  };
}
