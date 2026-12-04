import type { ModelOption, ProviderMetadata } from '../types/workspace';
import { modelDisplayLabel, providerDisplayName, sortProvidersForDisplay } from './providerDisplay';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim();
const compact = (text: string) => text.replace(/[\s._/\-:]+/g, '');

/** Build once per provider update; keystrokes only scan the prepared search strings. */
export function buildModelIndex(providers: readonly ProviderMetadata[], includeUnconfigured = false) {
  return sortProvidersForDisplay(providers).filter((p) => (includeUnconfigured || p.configured) && p.models.length).map((provider) => {
    const seen = new Set<string>();
    return {
      provider, name: providerDisplayName(provider),
      entries: provider.models.filter((model) => {
        if (seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
      }).map((model) => {
        const text = normalize([providerDisplayName(provider), provider.name, provider.id, modelDisplayLabel(model), model.modelName, model.id].join(' '));
        return { model, text, compact: compact(text) };
      }),
    };
  });
}

export function filterModelGroups(index: ReturnType<typeof buildModelIndex>, query: string) {
  const tokens = normalize(query).split(/\s+/).filter(Boolean).map((text) => ({ text, compact: compact(text) }));
  return index.flatMap(({ provider, name, entries }) => {
    const models = entries.filter((entry) => tokens.every((token) => entry.text.includes(token.text) || Boolean(token.compact) && entry.compact.includes(token.compact)))
      .map((entry) => entry.model);
    return models.length ? [{ provider, name, models, total: entries.length }] : [];
  });
}

/** Keep the selection visible even when a provider has hundreds of models. Never change its ID. */
export function visibleModels(models: readonly ModelOption[], value: string, limit: number) {
  const selected = models.find((model) => model.id === value);
  const ordered = selected ? [selected, ...models.filter((model) => model.id !== value)] : models;
  return { models: ordered.slice(0, limit), remaining: Math.max(0, ordered.length - limit) };
}
