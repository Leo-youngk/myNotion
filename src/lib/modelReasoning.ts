import type { ProviderProtocol, ReasoningEffort } from '../types/workspace';

export const EFFORT_LABELS: Record<ReasoningEffort, string> = { auto: '自动', low: '低', medium: '中', high: '高', xhigh: '更高', max: '最高' };
export const EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  auto: '沿用模型设置', low: '更快响应，适合日常问答', medium: '平衡速度和思考深度', high: '适合复杂分析和多步骤任务', xhigh: '更深入地推理', max: '使用模型支持的最高强度',
};
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && Object.hasOwn(EFFORT_LABELS, value);
}

export function reasoningProfile(modelName: string, protocol: ProviderProtocol): {
  mode?: 'openai' | 'gemini-level' | 'gemini-budget' | 'anthropic' | 'deepseek' | 'kimi';
  levels: Exclude<ReasoningEffort, 'auto'>[];
} {
  const name = modelName.toLowerCase().replace(/[ _./]/g, '-');
  const normal: Exclude<ReasoningEffort, 'auto'>[] = ['low', 'medium', 'high'];
  if (protocol === 'gemini' && /gemini-?[2-9]/.test(name)) {
    if (/image/.test(name)) return { levels: [] };
    if (/gemini-?2[.-]?5/.test(name)) return { mode: 'gemini-budget', levels: normal };
    if (!/gemini-?[3-9]/.test(name)) return { levels: [] };
    if (/gemini-?3-pro/.test(name) && !/3[.-]1/.test(name)) return { mode: 'gemini-level', levels: ['low', 'high'] };
    return { mode: 'gemini-level', levels: /gemini-?4.*(?:neon|hydrogen)/.test(name) ? [...normal, 'xhigh'] : normal };
  }
  if (protocol === 'anthropic' && /(?:claude-)?(?:opus|sonnet|haiku|mythos|fable)-?(?:[5-9]|4-[6-9])/.test(name)) {
    return { mode: 'anthropic', levels: /4-6/.test(name) ? [...normal, 'max'] : [...normal, 'xhigh', 'max'] };
  }
  if (protocol === 'openai' || protocol === 'openai_compatible') {
    if (/gpt-?[5-9]|(?:^|\/)o[134](?:-|$)/.test(modelName.toLowerCase())) return {
      mode: 'openai', levels: /gpt-?[6-9]/.test(name) ? [...normal, 'xhigh', 'max'] : /gpt-?5[.-][2-9]/.test(name) ? [...normal, 'xhigh'] : normal,
    };
    if (/deepseek.*v4|deepseek-(?:flash|pro)/.test(name)) return { mode: 'deepseek', levels: ['low', 'high', 'max'] };
    if (/kimi.*k3/.test(name)) return { mode: 'kimi', levels: ['low', 'high', 'max'] };
  }
  return { levels: [] };
}

export function supportsReasoningEffort(modelName: string, protocol: ProviderProtocol, effort: ReasoningEffort) {
  return effort === 'auto' || reasoningProfile(modelName, protocol).levels.includes(effort);
}
