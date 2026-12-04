import type { ProviderProtocol, ReasoningEffort } from '../../src/types/workspace';
import { reasoningProfile, supportsReasoningEffort } from '../../src/lib/modelReasoning';

/** Wire fields are protocol-specific; unknown models keep their existing provider behavior. */
export function reasoningParameters(model: string, protocol: ProviderProtocol, effort?: ReasoningEffort): Record<string, unknown> {
  if (!effort || effort === 'auto' || !supportsReasoningEffort(model, protocol, effort)) return {};
  switch (reasoningProfile(model, protocol).mode) {
    case 'openai': case 'kimi': return { reasoning_effort: effort };
    case 'deepseek': return { thinking: { type: 'enabled' }, reasoning_effort: effort };
    case 'gemini-level': return { thinkingConfig: { thinkingLevel: effort.toUpperCase() } };
    case 'gemini-budget': return { thinkingConfig: { thinkingBudget: { low: 1024, medium: 8192, high: 24576 }[effort as 'low' | 'medium' | 'high'] } };
    case 'anthropic': return { thinking: { type: 'adaptive' }, output_config: { effort } };
    default: return {};
  }
}
