import type { ModelOption, ProviderMetadata } from '../types/workspace';

/**
 * Plain-language presentation of AI providers for Settings (no protocol names, env vars or URLs).
 */

const FRIENDLY_NAMES: Record<string, string> = {
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
  opencode_go: 'OpenCode Go',
  openai_compatible: '其他（兼容 OpenAI 接口）',
};

const BLURBS: Record<string, string> = {
  deepseek: '国内可直接使用，价格实惠',
  openrouter: '一个 Key 使用多家模型',
  openai: 'GPT 系列模型',
  anthropic: 'Claude 系列模型',
  gemini: 'Gemini 系列模型',
  opencode_go: '多家开源模型合集',
  openai_compatible: '填写接口地址和 Key，接入其他服务',
};

const DISPLAY_ORDER = ['deepseek', 'openrouter', 'openai', 'anthropic', 'gemini', 'opencode_go', 'openai_compatible'];

// Server names that still carry protocol jargon ("Gemini 原生协议", "OpenAI Compatible 网关" …).
const JARGON_NAME = /协议|compatible|网关|messages|原生/i;

export function providerDisplayName(provider: Pick<ProviderMetadata, 'id' | 'name'>): string {
  const friendly = FRIENDLY_NAMES[provider.id];
  const name = provider.name?.trim();
  if (!name) return friendly || provider.id;
  if (friendly && JARGON_NAME.test(name)) return friendly;
  return name;
}

export function providerBlurb(id: string): string {
  return BLURBS[id] || '';
}

export function sortProvidersForDisplay<T extends Pick<ProviderMetadata, 'id'>>(providers: readonly T[]): T[] {
  const rank = (id: string) => {
    const index = DISPLAY_ORDER.indexOf(id);
    return index === -1 ? DISPLAY_ORDER.length : index;
  };
  return [...providers].sort((a, b) => rank(a.id) - rank(b.id));
}

/** Whether the provider needs the user to type an endpoint (the generic OpenAI-compatible slot). */
export function providerNeedsEndpoint(provider: Pick<ProviderMetadata, 'id' | 'baseUrlDisplay'>): boolean {
  return provider.id === 'openai_compatible' || !/^https:\/\//.test(provider.baseUrlDisplay || '');
}

export type ProviderKeySource = 'env' | 'saved' | 'none';

/**
 * Where the provider's key comes from. Uses an optional `keySource` field when the server sends one,
 * plus ids the client learned are env-provided (removal left them connected).
 */
export function providerKeySource(
  provider: ProviderMetadata & { keySource?: string | null },
  knownEnvIds?: ReadonlySet<string>,
): ProviderKeySource | 'unknown' {
  if (!provider.configured) return 'none';
  if (provider.keySource === 'env' || knownEnvIds?.has(provider.id)) return 'env';
  if (provider.keySource === 'saved' || provider.keySource === 'vault') return 'saved';
  return 'unknown';
}

export function modelDisplayLabel(model: Pick<ModelOption, 'label' | 'modelName'>): string {
  return model.label?.trim() || model.modelName;
}

export interface ResolvedModel {
  provider: ProviderMetadata;
  model: ModelOption;
}

export function findModel(providers: readonly ProviderMetadata[], modelRef: string): ResolvedModel | null {
  if (!modelRef) return null;
  for (const provider of providers) {
    const model = provider.models.find((m) => m.id === modelRef);
    if (model) return { provider, model };
  }
  return null;
}

/** Text for the root row value of a model preference. */
export function describeModelChoice(
  providers: readonly ProviderMetadata[],
  modelRef: string,
  emptyLabel: string,
): { text: string; stale: boolean } {
  if (!modelRef) return { text: emptyLabel, stale: false };
  const found = findModel(providers, modelRef);
  if (!found || !found.provider.configured) return { text: '需重新选择', stale: true };
  return { text: modelDisplayLabel(found.model), stale: false };
}

export interface ProviderTestOutcome {
  ok: boolean;
  latencyMs?: number;
  message?: string;
}

/** "已连接 · 0.8 秒" / "Key 无效" / short plain-language failure. */
export function describeTestOutcome(result: ProviderTestOutcome): string {
  if (result.ok) {
    const ms = Number(result.latencyMs) || 0;
    return ms > 0 ? `已连接 · ${(ms / 1000).toFixed(1)} 秒` : '已连接';
  }
  return friendlyProviderError(result.message || '');
}

export function friendlyProviderError(message: string): string {
  const text = message.trim();
  if (!text) return '连接失败，请稍后再试';
  if (/MYNOTION_CONFIG_KEY|应用访问码|访问码或/.test(text)) {
    return '服务器还不能保存 Key：部署时需要设置访问码或加密密钥（见 README）';
  }
  if (/HTTP 40[13]\b|密钥|api[ _-]?key|unauthori[sz]ed|invalid.*key|permission/i.test(text)) return 'Key 无效';
  if (/HTTP 429\b|频率/.test(text)) return '请求太频繁，请稍后再试';
  if (/HTTP 404\b/.test(text)) return '找不到这个模型，请在“高级”里检查模型 ID';
  if (/HTTP 5\d\d\b/.test(text)) return '服务暂时不可用，请稍后再试';
  if (/timeout|timed out|超时|aborted/i.test(text)) return '连接超时，请检查网络后重试';
  if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|Failed to fetch|TypeError/i.test(text)) return '连不上这个服务，请检查网络或接口地址';
  if (/HTTPS URL|地址/.test(text)) return '接口地址无效，需要以 https:// 开头';
  if (/尚未配置/.test(text)) return '还没有填写 Key';
  return text.length > 60 ? text.slice(0, 60) + '…' : text;
}
