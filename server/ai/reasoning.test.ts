import test from 'node:test';
import assert from 'node:assert/strict';
import { getProvidersMetadata, streamCompletion, type ProviderOverrides } from './providers';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { reasoningProfile } from '../../src/lib/modelReasoning';
import type { ReasoningEffort } from '../../src/types/workspace';

const overrides: ProviderOverrides = {
  openai: { apiKey: 'fixture', endpoint: 'https://openai.example.org/v1', models: ['gpt-6.2'], reasoning: 'medium' },
  openai_compatible: { apiKey: 'fixture', endpoint: 'https://compat.example.org/v1', models: ['deepseek-v4', 'kimi-k3'] },
  anthropic: { apiKey: 'fixture', endpoint: 'https://claude.example.org', models: ['claude-opus-5-5'] },
  gemini: { apiKey: 'fixture', endpoint: 'https://gemini.example.org/v1beta', models: ['gemini-4-neon', 'gemini-2.5-pro'] },
};
function sse(events: object[]) { return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } }); }

test('per-turn effort reaches the real protocol payload and never changes saved provider defaults', async () => {
  const previous = globalThis.fetch;
  const bodies: Record<string, any>[] = [];
  globalThis.fetch = async (input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const url = String(input);
    if (url.includes('gemini.example')) return sse([{ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }]);
    if (url.includes('claude.example')) return sse([{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }]);
    return sse([{ choices: [{ delta: { content: 'OK' } }] }, { choices: [{ finish_reason: 'stop' }] }]);
  };
  const call = (modelRef: string, reasoningEffort?: ReasoningEffort) => streamCompletion({ modelRef, reasoningEffort, overrides, system: 'test', messages: [{ role: 'user', content: 'test' }], signal: new AbortController().signal, onDelta: () => {}, temperature: 0.4 });
  try {
    await call('openai:gpt-6.2', 'max');
    await call('openai:gpt-6.2', 'auto');
    assert.equal(bodies[0].reasoning_effort, 'max'); assert.equal(bodies[0].temperature, undefined);
    assert.equal(bodies[1].reasoning_effort, 'medium'); assert.equal(overrides.openai.reasoning, 'medium');
    await call('openai_compatible:deepseek-v4', 'high');
    assert.deepEqual(bodies[2].thinking, { type: 'enabled' }); assert.equal(bodies[2].reasoning_effort, 'high');
    await call('openai_compatible:kimi-k3', 'max');
    assert.equal(bodies[3].reasoning_effort, 'max'); assert.equal(bodies[3].thinking, undefined);
    await call('gemini:gemini-4-neon', 'xhigh');
    assert.deepEqual(bodies[4].generationConfig.thinkingConfig, { thinkingLevel: 'XHIGH' });
    await call('gemini:gemini-2.5-pro', 'high');
    assert.deepEqual(bodies[5].generationConfig.thinkingConfig, { thinkingBudget: 24576 });
    await call('anthropic:claude-opus-5-5', 'high');
    assert.deepEqual(bodies[6].thinking, { type: 'adaptive' }); assert.deepEqual(bodies[6].output_config, { effort: 'high' }); assert.equal(bodies[6].temperature, undefined);
    await assert.rejects(() => call('openai_compatible:kimi-k3', 'medium'), /不支持/);
    assert.equal(bodies.length, 7, 'unsupported effort never reaches an upstream');
  } finally { globalThis.fetch = previous; }
});

test('metadata exposes true levels and unknown/image/older models never advertise incompatible controls', () => {
  const providers = getProvidersMetadata(overrides);
  assert.deepEqual(providers.find((p) => p.id === 'openai')!.models[0].reasoning, { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' });
  assert.deepEqual(reasoningProfile('gemini-3-pro-image-preview', 'gemini').levels, []);
  assert.deepEqual(reasoningProfile('gemini-2.0-flash', 'gemini').levels, []);
  assert.deepEqual(reasoningProfile('gemini-3-pro-preview', 'gemini').levels, ['low', 'high']);
  assert.deepEqual(reasoningProfile('arbitrary-alias', 'openai_compatible').levels, []);
});

test('effort survives queue persistence/restart, remains thread-local and follows a model switch safely', () => {
  let persisted: import('../db/seed').WorkspaceDatabase | null = null;
  const persistence = { load: () => persisted ? structuredClone(persisted) : null, save: (db: import('../db/seed').WorkspaceDatabase) => { persisted = structuredClone(db); } };
  const store = new WorkspaceStore(persistence);
  const orchestrator = new AgentOrchestrator(store, () => overrides);
  const base = { prompt: '你好', modelRef: 'openai:gpt-6.2', agentId: 'agent-personal', scope: { mode: 'workspace' as const, pageIds: [] } };
  const first = orchestrator.startRun({ ...base, requestId: 'effort-first-1', reasoningEffort: 'high' });
  const second = orchestrator.startRun({ ...base, requestId: 'effort-second-2', reasoningEffort: 'low' });
  assert.equal(store.getThread(first.threadId)?.reasoningEffort, 'high');
  assert.equal(store.getThread(second.threadId)?.reasoningEffort, 'low');
  const restoredStore = new WorkspaceStore(persistence);
  const resumed = new AgentOrchestrator(restoredStore, () => overrides);
  assert.equal(restoredStore.getThread(first.threadId)?.reasoningEffort, 'high');
  assert.equal(resumed.getRun(first.runId)?.reasoningEffort, 'high');
  assert.equal(resumed.getRun(second.runId)?.reasoningEffort, 'low');
  assert.deepEqual(resumed.startRun({ ...base, requestId: 'effort-first-1', reasoningEffort: 'max' }), first, 'retry keeps the original request');
  const before = store.listThreads().length;
  assert.throws(() => resumed.startRun({ ...base, requestId: 'effort-invalid-3', modelRef: 'openai_compatible:kimi-k3', reasoningEffort: 'medium' }), /不支持/);
  assert.equal(store.listThreads().length, before);
  store.updateThread(first.threadId, { modelRef: 'openai_compatible:kimi-k3' });
  assert.equal(store.getThread(first.threadId)?.reasoningEffort, 'auto');
  assert.equal(resumed.getRun(first.runId)?.reasoningEffort, 'high', 'queued request keeps its own setting');
});
