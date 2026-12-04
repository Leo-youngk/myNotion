import type { ModelOption } from '../types/workspace';

const brands = [
  [/claude|\b(?:opus|sonnet|haiku|mythos|fable)\b/i, 'claude-color', true],
  [/gemini/i, 'gemini-color', true], [/deepseek/i, 'deepseek-color', true],
  [/kimi|moonshot/i, 'kimi', false], [/qwen|通义|千问/i, 'qwen-color', true],
  [/gpt|chatgpt|openai|(?:^|[/: -])o[134](?:-|$)/i, 'openai', false],
  [/grok|xai/i, 'grok', false], [/llama|meta/i, 'meta-color', true],
  [/mistral|mixtral|codestral|devstral/i, 'mistral-color', true],
  [/glm|zhipu|智谱/i, 'zhipu-color', true], [/doubao|豆包/i, 'doubao-color', true],
  [/minimax|abab/i, 'minimax-color', true], [/ollama/i, 'ollama', false],
] as const;

export function modelBrand(model: Pick<ModelOption, 'modelName' | 'label' | 'providerId'>) {
  // Resolve the actual model before the gateway/platform, so proxied models retain their brand.
  for (const value of [model.modelName, model.label, ['openai', 'anthropic', 'gemini', 'deepseek', 'ollama'].includes(model.providerId) ? model.providerId : '']) {
    const entry = brands.find(([pattern]) => pattern.test(value));
    if (entry) return { icon: entry[1], color: entry[2] };
  }
  return null;
}
