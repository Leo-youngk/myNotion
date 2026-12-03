import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProviderMetadata } from '../types/workspace';
import {
  describeModelChoice,
  describeTestOutcome,
  friendlyProviderError,
  providerDisplayName,
  providerKeySource,
  sortProvidersForDisplay,
} from './providerDisplay';

const provider = (id: string, configured: boolean, name = id): ProviderMetadata => ({
  id,
  name,
  protocol: 'openai_compatible',
  configured,
  baseUrlDisplay: 'https://example.com/v1',
  envVarHint: id.toUpperCase() + '_API_KEY',
  models: [
    {
      id: id + ':model-a',
      providerId: id,
      protocol: 'openai_compatible',
      modelName: 'model-a',
      label: 'Model A',
      capabilities: { streaming: true, tools: true, structuredOutput: true, vision: false, contextWindow: 1000 },
    },
  ],
});

test('provider names drop protocol jargon but keep friendly server names', () => {
  assert.equal(providerDisplayName({ id: 'gemini', name: 'Gemini 原生协议' }), 'Google Gemini');
  assert.equal(providerDisplayName({ id: 'openai_compatible', name: 'OpenAI Compatible 网关' }), '其他（兼容 OpenAI 接口）');
  assert.equal(providerDisplayName({ id: 'anthropic', name: 'Anthropic Messages 协议' }), 'Anthropic Claude');
  assert.equal(providerDisplayName({ id: 'deepseek', name: 'DeepSeek' }), 'DeepSeek');
  assert.equal(providerDisplayName({ id: 'custom', name: '' }), 'custom');
});

test('providers sort in the review order with unknown ids last', () => {
  const sorted = sortProvidersForDisplay([{ id: 'opencode_go' }, { id: 'zzz' }, { id: 'deepseek' }, { id: 'gemini' }]);
  assert.deepEqual(sorted.map((p) => p.id), ['deepseek', 'gemini', 'opencode_go', 'zzz']);
});

test('model choice never reports an unconnected model as usable', () => {
  const providers = [provider('deepseek', true), provider('openai', false)];
  assert.deepEqual(describeModelChoice(providers, '', '自动'), { text: '自动', stale: false });
  assert.deepEqual(describeModelChoice(providers, 'deepseek:model-a', '自动'), { text: 'Model A', stale: false });
  assert.equal(describeModelChoice(providers, 'openai:model-a', '自动').stale, true);
  assert.equal(describeModelChoice(providers, 'gone:model', '自动').stale, true);
});

test('test outcomes read as plain language', () => {
  assert.equal(describeTestOutcome({ ok: true, latencyMs: 812 }), '已连接 · 0.8 秒');
  assert.equal(describeTestOutcome({ ok: false, message: '模型接口返回 HTTP 401，请检查模型权限和密钥' }), 'Key 无效');
  assert.equal(friendlyProviderError('请先配置后端 MYNOTION_CONFIG_KEY 或应用访问码').includes('MYNOTION_CONFIG_KEY'), false);
  assert.equal(friendlyProviderError('fetch failed'), '连不上这个服务，请检查网络或接口地址');
});

test('key source honours an optional server hint and learned env ids', () => {
  assert.equal(providerKeySource(provider('deepseek', false)), 'none');
  assert.equal(providerKeySource({ ...provider('deepseek', true), keySource: 'env' }), 'env');
  assert.equal(providerKeySource(provider('deepseek', true), new Set(['deepseek'])), 'env');
  assert.equal(providerKeySource(provider('deepseek', true)), 'unknown');
});
