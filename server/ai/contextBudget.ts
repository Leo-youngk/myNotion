import type { AiUsage } from '../../src/types/workspace';
import { ProviderStreamError } from './sse';

export const CONTEXT_TARGET = 32_000;
export const CONTEXT_INPUT_LIMIT = 96_000;
export const RUN_TOKEN_LIMIT = 384_000;
export const RECENT_CONTEXT_TOKENS = 12_000;

/**
 * Planning ratios (tokens per character) per script. They drive compaction, input limits and run budgets, never billing:
 * billing always uses the provider's reported usage. They are deliberately HIGH: an under-count lets a request overflow the window
 * (hard failure), an over-count only compacts a little earlier. Measured against real tokenizers (DeepSeek-V3, Qwen2.5, Llama-3.1,
 * GLM-4, o200k, cl100k) on page-dominated requests (Chinese notes + `[blk-…]` ids, 12 pages), the previous 0.3/0.6 DeepSeek profile
 * ran 1.21x LOW and the generic profile 1.07x LOW against cl100k. The current values keep every measured request-level ratio
 * (real / estimate, including the x1.15 JSON framing of estimateRequestTokens) at 0.67-0.85 and every text-level one at or below 0.95.
 * - ascii: 0.5. English prose is ~0.25, but block ids, uuids, URLs, JSON and code run 0.4-0.6 per character, and rendered pages are full of ids.
 * - cjk (Han, kana, Hangul, full-width forms): DeepSeek documents ~0.6 tokens per Chinese character
 *   (https://api-docs.deepseek.com/quick_start/token_usage); the V3 tokenizer gives ~0.65-0.7 on punctuation-heavy text, so 0.75.
 *   Other tokenizers are not documented per character; cl100k-class ones need ~1.0 and Claude's is heavier, so the generic profile uses 1.15
 *   (about 1.1x cl100k), still far below the old 1.5.
 * - other (Cyrillic, Greek, accented Latin, general punctuation, symbols): 0.75 DeepSeek, 0.8 generic.
 * - astral code points (emoji): 3 per pair.
 * On top of the profile, AiRequestBudget rescales the estimate by the ratio the provider actually reported earlier in the run (learning from
 * usage, clamped to 0.4-1.6); the very first request of a run is never calibrated, which is why the static profiles must not under-count.
 */
export interface TokenProfile { readonly ascii: number; readonly cjk: number; readonly other: number }
export const GENERIC_TOKEN_PROFILE: TokenProfile = { ascii: 0.5, cjk: 1.15, other: 0.8 };
export const DEEPSEEK_TOKEN_PROFILE: TokenProfile = { ascii: 0.5, cjk: 0.75, other: 0.75 };

/** Picks the documented ratio for a `provider:model` ref when one exists, otherwise the generic (conservative) profile. */
export function tokenProfileFor(modelRef: string | undefined): TokenProfile {
  return modelRef && /deepseek/i.test(modelRef) ? DEEPSEEK_TOKEN_PROFILE : GENERIC_TOKEN_PROFILE;
}

export function estimateTextTokens(text: string, profile: TokenProfile = GENERIC_TOKEN_PROFILE): number {
  let ascii = 0, cjk = 0, other = 0, astral = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii++;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { astral++; i++; }
    else if (code >= 0x2e80) cjk++;
    else other++;
  }
  return Math.ceil(ascii * profile.ascii + cjk * profile.cjk + other * profile.other + astral * 3);
}

/** Serialized-request estimate: JSON framing adds ~15%, images are a flat 2,048 tokens each, plus a fixed 256 for provider framing. */
export function estimateRequestTokens(body: unknown, profile: TokenProfile = GENERIC_TOKEN_PROFILE): number {
  let images = 0;
  const text = JSON.stringify(body, function(key, value) {
    if (typeof value !== 'string') return value;
    if (key === 'url' && /^data:image\//.test(value)) { images++; return '[image]'; }
    if (key === 'data' && (/^image\//.test(this?.mimeType || '') || /^image\//.test(this?.media_type || ''))) { images++; return '[image]'; }
    return value;
  });
  return Math.ceil(estimateTextTokens(text || '', profile) * 1.15) + images * 2048 + 256;
}
const positive = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 4096 ? Math.floor(number) : fallback;
};
/** Output tokens a request may ask for when reasoning is active (providers.ts lifts caller caps to this floor): reserved in every window. */
export const REASONING_OUTPUT_FLOOR = 16_384;
/** The input limit is this fraction of what is left after the output reserve, so a 1/0.9 = 11% estimator error still fits the window. */
export const INPUT_SAFETY_MARGIN = 0.9;
/** Tokens set aside for the answer (incl. hidden reasoning) in a window of `contextWindow`; never more than half of it. */
export function outputReserve(contextWindow: number, maxOutput?: number): number {
  return Math.max(2048, Math.min(Math.max(8192, maxOutput ?? REASONING_OUTPUT_FLOOR), contextWindow / 2));
}
export function resolveContextLimits(contextWindow = 64_000, maxOutput?: number) {
  const reserve = outputReserve(contextWindow, maxOutput);
  const inputLimit = Math.max(1024, Math.floor(Math.min(positive(process.env.MYNOTION_AI_INPUT_LIMIT, CONTEXT_INPUT_LIMIT), (contextWindow - reserve) * INPUT_SAFETY_MARGIN)));
  return { inputLimit, target: Math.min(CONTEXT_TARGET, Math.floor(inputLimit * 0.7)), runTokenLimit: positive(process.env.MYNOTION_AI_RUN_TOKEN_LIMIT, RUN_TOKEN_LIMIT) };
}

export function mergeUsage(left: AiUsage | undefined, right: AiUsage | undefined): AiUsage | undefined {
  if (!left && !right) return undefined;
  const total: AiUsage = { ...left, ...right };
  for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'reasoningTokens', 'modelCalls', 'toolCalls', 'callsAvoided', 'costUsd'] as const) {
    if (left?.[key] !== undefined || right?.[key] !== undefined) total[key] = (left?.[key] ?? 0) + (right?.[key] ?? 0);
  }
  return total;
}

/** Applied to the actual serialized request on every round and retry, including tools and images. */
export class AiRequestBudget {
  private spent = 0;
  private reported = 0;
  private scale = 1;
  private lastRaw = 0;
  private calibrated = false;
  constructor(readonly inputLimit: number, readonly runTokenLimit: number, readonly profile: TokenProfile = GENERIC_TOKEN_PROFILE) {}
  /** Provider-reported input tokens divided by our estimate for the same request (1 until the provider has reported once). */
  get calibration(): number { return this.scale; }
  reserve(body: unknown): number {
    const raw = estimateRequestTokens(body, this.profile);
    const tokens = Math.ceil(raw * this.scale);
    if (tokens > this.inputLimit) throw new ProviderStreamError(`本次输入预估 ${tokens.toLocaleString()} token，超过 ${this.inputLimit.toLocaleString()} token 的输入预算，已暂停；原聊天和已完成的修改均已保留。请减少本次引用内容，或拆成几个问题处理。`, true);
    if (this.spent + tokens > this.runTokenLimit) throw new ProviderStreamError(`本轮任务达到 ${this.runTokenLimit.toLocaleString()} token 的累计预算，已暂停后续模型调用；已完成的修改均已保留，可继续任务。`, true);
    this.spent += tokens;
    this.lastRaw = raw;
    return tokens;
  }
  /** Gives back a reservation for a request the provider rejected without processing it (never billed). */
  release(tokens: number) { this.spent = Math.max(this.reported, this.spent - tokens); }
  observe(usage: AiUsage | undefined) {
    this.reported += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
    this.spent = Math.max(this.spent, this.reported);
    // Learn the real tokenizer ratio from provider-reported usage only (estimated usage would just echo our own estimate).
    if (usage?.usageSource === 'provider' && usage.inputTokens && this.lastRaw > 0) {
      const ratio = Math.min(1.6, Math.max(0.4, usage.inputTokens / this.lastRaw));
      this.scale = this.calibrated ? this.scale * 0.5 + ratio * 0.5 : ratio;
      this.calibrated = true;
    }
  }
}