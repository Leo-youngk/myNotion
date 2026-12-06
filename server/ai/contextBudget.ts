import type { AiUsage } from '../../src/types/workspace';
import { ProviderStreamError } from './sse';

export const CONTEXT_TARGET = 32_000;
export const CONTEXT_INPUT_LIMIT = 96_000;
export const RUN_TOKEN_LIMIT = 384_000;
export const RECENT_CONTEXT_TOKENS = 12_000;

/** Conservative multilingual estimate; actual tokenizer and billing depend on the provider. */
export function estimateTextTokens(text: string): number {
  let ascii = 0, other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) ascii++;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { other += 3; i++; }
    else other += code >= 0x2e80 ? 1.5 : 1;
  }
  return Math.ceil(ascii / 3 + other);
}

export function estimateRequestTokens(body: unknown): number {
  let images = 0;
  const text = JSON.stringify(body, function(key, value) {
    if (typeof value !== 'string') return value;
    if (key === 'url' && /^data:image\//.test(value)) { images++; return '[image]'; }
    if (key === 'data' && (/^image\//.test(this?.mimeType || '') || /^image\//.test(this?.media_type || ''))) { images++; return '[image]'; }
    return value;
  });
  return Math.ceil(estimateTextTokens(text || '') * 1.15) + images * 2048 + 256;
}

const positive = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 4096 ? Math.floor(number) : fallback;
};
export function resolveContextLimits(contextWindow = 64_000, maxOutput?: number) {
  const reserve = Math.max(2048, Math.min(maxOutput ?? 8192, contextWindow / 2));
  const inputLimit = Math.max(1024, Math.floor(Math.min(positive(process.env.MYNOTION_AI_INPUT_LIMIT, CONTEXT_INPUT_LIMIT), contextWindow - reserve)));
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
  constructor(readonly inputLimit: number, readonly runTokenLimit: number) {}
  reserve(body: unknown): number {
    const tokens = estimateRequestTokens(body);
    if (tokens > this.inputLimit) throw new ProviderStreamError(`本次输入预估 ${tokens.toLocaleString()} token，超过 ${this.inputLimit.toLocaleString()} token 的输入预算，已暂停；原聊天和已完成的修改均已保留。请减少本次引用内容，或拆成几个问题处理。`, true);
    if (this.spent + tokens > this.runTokenLimit) throw new ProviderStreamError(`本轮任务达到 ${this.runTokenLimit.toLocaleString()} token 的累计预算，已暂停后续模型调用；已完成的修改均已保留，可继续任务。`, true);
    this.spent += tokens;
    return tokens;
  }
  observe(usage: AiUsage | undefined) {
    this.reported += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
    this.spent = Math.max(this.spent, this.reported);
  }
}
