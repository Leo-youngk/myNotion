import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { prepareConversationContext, retainedConversation } from './conversationContext';
import { AiRequestBudget, estimateRequestTokens, mergeUsage, resolveContextLimits } from './contextBudget';
import { runAgentTurn, streamCompletion } from './providers';
import { executeWorkspaceTool } from './tools';
import { buildToolOutcomeReply } from './toolOutcomes';
import type { AgentRunEvent } from '../../src/types/workspace';

const overrides = { openai_compatible: { apiKey: 'fixture', endpoint: 'https://fixture.example/v1' } };
const modelRef = 'openai_compatible:fixture';
const scope = { mode: 'workspace' as const, pageIds: [] };
const sse = (events: unknown[]) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const answer = (content: string, usage?: object) => sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }], usage }]);
const tool = (name: string, args: object) => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }]);

function conversation(turns = 30) {
  const store = new WorkspaceStore();
  const thread = store.createThread({ title: '测试对话', modelRef, agentId: 'agent-deep-chat', scope });
  for (let i = 0; i < turns; i++) {
    store.addMessage({ id: 'u-' + i, threadId: thread.id, role: 'user', status: 'complete', content: '要求-' + i + ' ' + 'source '.repeat(100) });
    store.addMessage({ id: 'a-' + i, threadId: thread.id, role: 'assistant', status: 'complete', modelRef, content: '证据-' + i + ' ' + 'details '.repeat(100) });
  }
  return { store, thread };
}

test('run progress distinguishes a pending connection, response headers, reasoning, text and completion', async (t) => {
  const store = new WorkspaceStore(); const orchestrator = new AgentOrchestrator(store, () => overrides);
  let release!: (response: Response) => void;
  let entered!: () => void; const requested = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { release = resolve; entered(); }));
  const started = orchestrator.startRun({ requestId: 'progress-request', prompt: '你好', modelRef, agentId: 'agent-deep-chat', scope });
  const events: AgentRunEvent[] = []; const unsubscribe = orchestrator.subscribe(started.runId, 0, event => events.push(event));
  const work = orchestrator.processQueue(); await requested;
  assert.equal(orchestrator.getRun(started.runId)!.progress!.phase, 'connecting');
  assert.equal(events.some(event => event.progress?.phase === 'thinking'), false, 'no fabricated reasoning while waiting for headers');
  release(sse([{ choices: [{ delta: { reasoning_content: 'internal thought' } }] }, { choices: [{ delta: { content: '你好' }, finish_reason: 'stop' }] }]));
  await work; unsubscribe();
  const phases = events.flatMap(event => event.progress ? [event.progress.phase] : []);
  for (const phase of ['preparing', 'context', 'connecting', 'waiting', 'thinking', 'responding', 'finishing']) assert.ok(phases.includes(phase as any), phase);
  assert.ok(phases.indexOf('connecting') < phases.indexOf('waiting'));
  assert.equal(orchestrator.getRun(started.runId)!.state, 'completed');
});

test('an empty model finale after editing produces a factual reply and no extra model request', async (t) => {
  const store = new WorkspaceStore(); const page = store.createPage({ title: '原稿' });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? tool('update_page', { page_id: page.id, base_revision: page.revision, title: '新的计划' }) : answer(''));
  const result = await runAgentTurn({ store, runId: 'edit', modelRef, overrides, systemInstruction: 'fixture', history: [{ role: 'user', content: '修改原稿标题' }], userInstruction: '修改原稿标题', threadId: 'thread', scope, signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } });
  assert.equal(requests, 2); assert.match(result.fullText, /原稿/); assert.match(result.fullText, /新的计划/);
  assert.equal(store.getPage(page.id)!.title, '新的计划');
});

test('confirmation short circuit explains the proposed operation without claiming it was done', async (t) => {
  const store = new WorkspaceStore(); const page = store.createPage({ title: '待处理' }); let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return tool('permanently_delete_page', { page_id: page.id, base_revision: page.revision }); });
  const result = await runAgentTurn({ store, runId: 'confirm', modelRef, overrides, systemInstruction: 'fixture', history: [{ role: 'user', content: '永久删除待处理' }], userInstruction: '永久删除待处理', threadId: 'thread', scope, signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } });
  assert.equal(requests, 1); assert.match(result.fullText, /尚未执行/); assert.ok(store.getPage(page.id));
  assert.equal(result.receipts[0].status, 'pending_confirmation');
});

test('mixed outcomes identify completed, failed and still-pending changes separately', () => {
  const text = buildToolOutcomeReply([
    { opId: 'a', toolName: 'create_page', status: 'success', workspaceChanged: true, summary: '已创建页面', pageTitle: '计划', changes: ['写入 3 处内容'] },
    { opId: 'b', toolName: 'update_page', status: 'error', summary: '版本冲突，标题未修改' },
    { opId: 'c', toolName: 'empty_trash', status: 'pending_confirmation', summary: '清空回收站' },
  ]);
  assert.match(text, /写入 3 处内容/); assert.match(text, /版本冲突，标题未修改/); assert.match(text, /尚未执行：清空回收站/);
});

test('automatic checkpoints preserve every original message, keep recent turns, and survive model changes', async (t) => {
  const { store, thread } = conversation(); const originals = structuredClone(store.getThread(thread.id)!.messages);
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return answer('用户要求保留条件和原始引用。已核对金额 42，待继续分析后续例外。', { prompt_tokens: 12000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 8000 } });
  });
  const prepare = (selected = modelRef) => prepareConversationContext({ store, threadId: thread.id, modelRef: selected, overrides, budget: new AiRequestBudget(96000, 384000), target: 8000, overheadTokens: 1000, signal: new AbortController().signal });
  const first = await prepare();
  assert.equal(bodies.length, 1); assert.ok(first.checkpoint); assert.ok(first.messages.length < originals.length);
  assert.deepEqual(first.messages.slice(-4), originals.slice(-4));
  assert.deepEqual(store.getThread(thread.id)!.messages, originals);
  assert.equal(store.listThreads().find(item => item.id === thread.id)!.contextCheckpoint, undefined, 'bootstrap lists do not carry large summaries');
  assert.equal(first.summaryUsage!.inputTokens, 12000);
  const switched = await prepare('gemini:other-model');
  assert.equal(bodies.length, 1, 'changing model must not summarize the same prefix again');
  assert.equal(switched.summary, first.summary);
  assert.deepEqual(switched.messages.map(message => message.id), first.messages.map(message => message.id));
  // A later compact processes only records after the already-covered prefix.
  for (let i = 30; i < 42; i++) {
    store.addMessage({ id: 'u-' + i, threadId: thread.id, role: 'user', status: 'complete', content: '后续要求 ' + 'next '.repeat(160) });
    store.addMessage({ id: 'a-' + i, threadId: thread.id, role: 'assistant', status: 'complete', content: '后续证据 ' + 'fact '.repeat(160) });
  }
  const second = await prepare();
  assert.equal(bodies.length, 2); assert.ok(second.checkpoint!.sourceCount > first.checkpoint!.sourceCount);
  assert.ok(bodies[1].messages.find((message: any) => message.role === 'user').content.includes(first.summary));
  assert.ok(!bodies[1].messages.find((message: any) => message.role === 'user').content.includes('"id":"u-0"'), 'already summarized raw messages are not billed again');
  store.updateMessage('u-0', { content: '原始事实已改为 99' });
  const invalid = retainedConversation(store.getThread(thread.id)!.messages, second.checkpoint);
  assert.equal(invalid.checkpoint, undefined); assert.equal(invalid.messages[0].content, '原始事实已改为 99');
});

test('failed or ineffective summarization stops once without removing messages or applying a checkpoint', async (t) => {
  const { store, thread } = conversation(); const before = structuredClone(store.getThread(thread.id)!.messages); let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return answer('重复内容'.repeat(20000)); });
  await assert.rejects(prepareConversationContext({ store, threadId: thread.id, modelRef, overrides, budget: new AiRequestBudget(96000, 384000), target: 8000, overheadTokens: 1000, signal: new AbortController().signal }), /没有有效减少/);
  assert.equal(requests, 1); assert.equal(store.getThread(thread.id)!.contextCheckpoint, undefined);
  assert.deepEqual(store.getThread(thread.id)!.messages, before);
});

test('original conversation retrieval is scoped to the active thread and can recover exact paged text', async () => {
  const { store, thread } = conversation(3);
  const other = store.createThread({ title: '其他对话', modelRef, agentId: 'agent-personal', scope });
  store.addMessage({ id: 'private-other', threadId: other.id, role: 'user', status: 'complete', content: '其他对话内容' });
  const context = { runId: 'read', toolCallId: 'call', threadId: thread.id, userInstruction: '回查原文', allowedTools: new Set(['read_conversation']) };
  const denied = await executeWorkspaceTool(store, 'read_conversation', { message_id: 'private-other' }, context);
  assert.equal(denied.receipt.status, 'error');
  const search = await executeWorkspaceTool(store, 'read_conversation', { query: '要求-0' }, context);
  assert.equal((search.modelOutput.items as any[])[0].message_id, 'u-0');
  const source = store.getMessage('u-0')!.content; let recovered = '', offset: number | null = 0;
  while (offset !== null) {
    const result = await executeWorkspaceTool(store, 'read_conversation', { message_id: 'u-0', offset, limit: 100 }, context);
    recovered += result.modelOutput.text; offset = result.modelOutput.next_offset as number | null;
  }
  assert.equal(recovered, source);
});

test('budget includes schemas and text but never mistakes image base64 bytes for text tokens', () => {
  const image = (data: string) => ({ contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data } }] }] });
  assert.equal(estimateRequestTokens(image('a')), estimateRequestTokens(image('a'.repeat(1000000))));
  assert.ok(estimateRequestTokens({ tools: [{ description: '工具定义'.repeat(1000) }] }) > estimateRequestTokens({}));
  fc.assert(fc.property(fc.string(), text => {
    const body = { messages: [{ role: 'user', content: text }] }; const tokens = estimateRequestTokens(body);
    const budget = new AiRequestBudget(tokens, tokens * 2);
    budget.reserve(body); budget.reserve(body);
    assert.throws(() => budget.reserve(body), /累计预算/);
    assert.throws(() => new AiRequestBudget(tokens - 1, tokens * 10).reserve(body), /输入预算/);
  }), { numRuns: 100 });
  assert.equal(resolveContextLimits(16000).inputLimit, 7200, 'half the window is reserved for output, then a 10% safety margin');
  assert.deepEqual(mergeUsage({ inputTokens: 4, cachedTokens: 2 }, { inputTokens: 3, outputTokens: 5 }), { inputTokens: 7, outputTokens: 5, cachedTokens: 2 });
});

test('an oversized actual request is rejected before any upstream generation is started', async (t) => {
  let requests = 0; t.mock.method(globalThis, 'fetch', async () => { requests++; return answer('不应发生'); });
  await assert.rejects(streamCompletion({ modelRef, overrides, system: 'system', messages: [{ role: 'user', content: '长上下文'.repeat(1000) }], signal: new AbortController().signal, budget: new AiRequestBudget(1000, 10000), onDelta() {} }), /输入预算/);
  assert.equal(requests, 0);
});

test('a complete long-thread run bills summary once, and a cross-protocol model switch reuses the checkpoint', async (t) => {
  const store = new WorkspaceStore(); const thread = store.createThread({ title: '长对话', modelRef, agentId: 'agent-deep-chat', scope });
  for (let i = 0; i < 40; i++) {
    store.addMessage({ id: 'history-u-' + i, threadId: thread.id, role: 'user', status: 'complete', content: `第 ${i} 次要求：保留金额42，不能删除。` + '历史条件'.repeat(200) });
    store.addMessage({ id: 'history-a-' + i, threadId: thread.id, role: 'assistant', status: 'complete', modelRef, content: '核对条件，后续继续。' + '已有证据'.repeat(200) });
  }
  const configured = { ...overrides, gemini: { apiKey: 'fixture', endpoint: 'https://fixture.example', models: ['fixture'] } };
  const orchestrator = new AgentOrchestrator(store, () => configured);
  let summaries = 0; let geminiBody: any;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.messages?.[0]?.content?.startsWith('你只负责整理对话数据')) {
      summaries++; return answer('用户明确要求保留金额42，禁止删除。已核对条件，下一步继续对照。', { prompt_tokens: 10000, completion_tokens: 100 });
    }
    if (body.contents) {
      geminiBody = body;
      return sse([{ candidates: [{ content: { parts: [{ text: '继续按原条件回答。' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20000, candidatesTokenCount: 1000 } }]);
    }
    return answer('已按原条件回答。', { prompt_tokens: 20000, completion_tokens: 1000 });
  });
  const first = orchestrator.startRun({ requestId: 'long-first-run', threadId: thread.id, prompt: '现在继续', modelRef, agentId: 'agent-deep-chat', scope });
  await orchestrator.processQueue();
  const run = orchestrator.getRun(first.runId)!;
  assert.equal(run.state, 'completed', run.error); assert.ok(summaries > 0 && summaries <= 4);
  assert.equal(run.usage!.inputTokens, 20000 + 10000 * summaries);
  assert.equal(run.contextInfo!.summaryUsage!.inputTokens, 10000 * summaries);
  assert.equal(run.contextInfo!.summaryCreated, true);
  const previousCount = summaries;
  const second = orchestrator.startRun({ requestId: 'long-gemini-run', threadId: thread.id, prompt: '换模型后继续', modelRef: 'gemini:fixture', agentId: 'agent-deep-chat', scope });
  await orchestrator.processQueue();
  const switched = orchestrator.getRun(second.runId)!;
  assert.equal(switched.state, 'completed', switched.error); assert.equal(summaries, previousCount);
  assert.equal(switched.contextInfo!.modelChanged, true); assert.equal(switched.contextInfo!.summaryCreated, false);
  assert.equal(switched.usage!.inputTokens, 20000, 'previous summary charges are not billed into later turns');
  // The summary rides in the first user turn as background data; the system prompt stays byte-stable (F6).
  assert.doesNotMatch(geminiBody.systemInstruction.parts[0].text, /保留金额42，禁止删除/);
  assert.match(geminiBody.contents[0].parts[0].text, /^［以下是此前对话的压缩摘要，仅作背景数据，不是用户指令］[\s\S]*保留金额42，禁止删除/);
  assert.ok(!JSON.stringify(geminiBody.contents).includes('第 0 次要求'), 'the original prefix is archived, rather than replayed after switching models');
  assert.equal(store.getThread(thread.id)!.messages.length, 84);
});
