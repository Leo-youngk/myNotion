import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProviderMetadata } from '../types/workspace';
import { ModelPickerList } from '../components/ModelPickerList';
import { buildModelIndex, filterModelGroups, visibleModels } from './modelGroups';

const provider = (id: string, names: string[], configured = true, name = id): ProviderMetadata => ({
  id, name, configured, protocol: 'openai_compatible', baseUrlDisplay: 'https://example.com', envVarHint: '',
  models: names.map((modelName) => ({ id: id + ':' + modelName, providerId: id, protocol: 'openai_compatible',
    modelName, label: modelName, capabilities: { streaming: true, tools: true, vision: false, structuredOutput: true, contextWindow: 1000 } })),
});

test('groups stay attached to the configured platform and do not mutate routing IDs or configuration order', () => {
  const providers = [provider('openrouter', ['shared', 'gpt-4o', 'shared']), provider('gemini', ['gemini-4-neon']), provider('deepseek', ['shared']), provider('openai', ['gpt-4o'], false)];
  const before = structuredClone(providers);
  const groups = filterModelGroups(buildModelIndex(providers), '');
  assert.deepEqual(groups.map((group) => group.provider.id), ['deepseek', 'openrouter', 'gemini']);
  assert.equal(groups[1].models.length, 2, 'deduplicate only exact IDs within their own platform');
  assert.deepEqual(filterModelGroups(buildModelIndex(providers), 'shared').flatMap((group) => group.models.map((model) => model.id)), ['deepseek:shared', 'openrouter:shared']);
  assert.deepEqual(providers, before);
  assert.ok(buildModelIndex(providers, true).some((group) => group.provider.id === 'openai'));
});

test('search matches platform, label and model ID, supports mixed terms/case, and never substitutes a different model', () => {
  const router = provider('openrouter', ['gpt-4o', 'deepseek/deepseek-chat'], true, 'OpenRouter');
  router.models[0].label = 'GPT 4o';
  const proxy = provider('custom', ['gemini-4-neon'], true, '我的代理');
  const index = buildModelIndex([router, proxy]);
  for (const query of ['OpenRouter gpt4o', 'OPENROUTER GPT-4O', 'ｇｐｔ４ｏ']) {
    assert.deepEqual(filterModelGroups(index, query).flatMap((group) => group.models.map((model) => model.id)), ['openrouter:gpt-4o']);
  }
  assert.equal(filterModelGroups(index, '我的代理 neon')[0].models[0].id, 'custom:gemini-4-neon');
  assert.equal(filterModelGroups(index, 'deepseekchat')[0].models[0].id, 'openrouter:deepseek/deepseek-chat');
  assert.deepEqual(filterModelGroups(index, 'missing'), []);
  assert.deepEqual(filterModelGroups(index, '???'), []);
});

test('large platform lists are bounded while deep selections and search results remain reachable', () => {
  const p = provider('openrouter', Array.from({ length: 300 }, (_, i) => 'model-' + i));
  const all = filterModelGroups(buildModelIndex([p]), '')[0].models;
  const first = visibleModels(all, 'openrouter:model-299', 40);
  assert.equal(first.models.length, 40);
  assert.equal(first.models[0].id, 'openrouter:model-299');
  assert.equal(first.remaining, 260);
  const next = visibleModels(all, 'openrouter:model-299', 80);
  assert.equal(next.models.length, 80);
  assert.equal(new Set(next.models.map((model) => model.id)).size, 80);
  assert.equal(filterModelGroups(buildModelIndex([p]), 'model-299')[0].models[0].id, 'openrouter:model-299');
  assert.equal(visibleModels(all, 'missing:model', 40).models[0].id, 'openrouter:model-0');
});

test('picker initially renders only the selected platform, keeps the selected model, and makes no selection itself', () => {
  const providers = [provider('deepseek', ['shared']), provider('openrouter', ['shared', 'gpt-4o'])];
  let calls = 0;
  const render = (value: string) => renderToStaticMarkup(createElement(ModelPickerList, { providers, value, onChange: () => { calls++; } }));
  const empty = render('');
  assert.equal((empty.match(/role="radio"/g) || []).length, 0);
  assert.equal((empty.match(/aria-expanded="false"/g) || []).length, 2);
  const selected = render('openrouter:shared');
  assert.equal((selected.match(/role="radio"/g) || []).length, 2);
  assert.equal((selected.match(/aria-checked="true"/g) || []).length, 1);
  assert.ok(selected.includes('data-model-ref="openrouter:shared"'));
  assert.ok(!selected.includes('data-model-ref="deepseek:shared"'));
  assert.ok(selected.includes('aria-label="搜索模型或平台"'));
  assert.equal(calls, 0);
});

test('disconnected preview models remain disabled and large lists do not mount all rows', () => {
  const p = provider('custom', Array.from({ length: 300 }, (_, i) => 'model-' + i), false);
  const html = renderToStaticMarkup(createElement(ModelPickerList, { providers: [p], includeUnconfigured: true, value: 'custom:model-299', onChange: () => {} }));
  assert.equal((html.match(/role="radio"/g) || []).length, 40);
  assert.equal((html.match(/disabled=""/g) || []).length, 40);
  assert.ok(!html.includes('aria-checked="true"'));
  assert.ok(html.includes('显示更多模型'));
});
