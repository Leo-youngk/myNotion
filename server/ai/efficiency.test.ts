import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { runAgentTurn, streamCompletion } from './providers';
import { executeWorkspaceTool, getToolSchemasForAllowed, workspaceTools } from './tools';
import { PAGE_ICON_DESCRIPTION } from './pageIcons';
import { ToolReadCache, ToolResultReferences, canonicalArguments, type ToolEfficiencyMetrics } from './toolEfficiency';
import type { YoutubeService } from '../youtube/service';
import { createApiApp } from '../app';
import { ProviderSettings } from './providerSettings';
import { AttachmentService } from '../files/attachments';
import { parseAttachment } from '../files/parse';
import { streamInlineAi } from '../../src/lib/aiStream';

const metrics = (): ToolEfficiencyMetrics => ({ modelRequests: 0, toolCalls: 0, readCacheHits: 0, parallelReadBatches: 0, reusedResultChars: 0 });
const sse = (events: unknown[]) => new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const scope = { mode: 'workspace' as const, pageIds: [] };
const compat = { openai_compatible: { endpoint: 'https://fixture.example/v1', apiKey: 'fixture' } };
const textReply = () => sse([{ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }]);

test('argument canonicalization is order independent and preserves JSON values', () => {
  fc.assert(fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (args) => {
    assert.equal(canonicalArguments(args), canonicalArguments(Object.fromEntries(Object.entries(args).reverse())));
    assert.deepEqual(JSON.parse(canonicalArguments(args)), JSON.parse(JSON.stringify(args)));
  }), { numRuns: 200 });
});

test('read reuse invalidates on metadata, content, trash and attachment parsing changes', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '原稿', blocks: [{ type: 'paragraph', content: '正文', props: {}, parentBlockId: null }] });
  const stats = metrics(); const cache = new ToolReadCache(store, stats);
  let executions = 0;
  const read = (op: string) => cache.read('get_page', { page_id: page.id }, op, () => {
    executions++;
    return executeWorkspaceTool(store, 'get_page', { page_id: page.id }, { runId: 'test', toolCallId: op, userInstruction: '读取页面' });
  });
  await read('a'); const repeat = await read('b');
  assert.equal(executions, 1); assert.equal(repeat.receipt.opId, 'b');
  store.updatePageMetadata(page.id, { title: '新标题', baseRevision: page.revision });
  assert.equal((await read('c')).modelOutput.title, '新标题');
  const current = store.getPage(page.id)!;
  store.applyPageOps(page.id, { baseRevision: current.revision, opId: 'edit', actor: 'user', operations: [{ type: 'update', blockId: current.blocks[0].id, content: '最新正文' }] });
  const updated = (await read('d')).modelOutput as { blocks: { items: { content: string }[] } };
  assert.equal(updated.blocks.items[0].content, '最新正文');
  store.trashPage(page.id, store.getPage(page.id)!.revision);
  assert.equal((await read('e')).receipt.status, 'error');
  await read('f'); assert.equal(executions, 5, 'failed reads are never cached');
  store.saveAttachmentRecord({ id: 'attachment', hash: 'a', fileName: 'a.txt', mimeType: 'text/plain', size: 1, url: '/a', storagePath: 'a', createdAt: new Date().toISOString(), parseStatus: 'parsing' });
  const readAttachment = () => cache.read('read_attachment', { attachment_id: 'attachment' }, 'attachment-read', () => executeWorkspaceTool(store, 'read_attachment', { attachment_id: 'attachment' }, { runId: 'test', toolCallId: 'attachment-read', userInstruction: '读附件' }));
  assert.equal((await readAttachment()).receipt.status, 'error');
  store.saveAttachmentRecord({ ...store.getAttachment('attachment')!, parseStatus: 'ready', extractedText: '已完成解析' });
  assert.equal((await readAttachment()).modelOutput.text, '已完成解析');
});

test('full tool results remain recoverable from references, including arbitrary Unicode and pagination', () => {
  fc.assert(fc.property(fc.string(), fc.integer({ min: 0, max: 50000 }), (text, offset) => {
    const refs = new ToolResultReferences(metrics());
    const output = { ok: true, text: '参考原文'.repeat(1000) + text, total: 50001, offset, next_offset: offset + 1 };
    const original = refs.encode('read_attachment', output);
    const repeated = refs.encode('read_attachment', { ...output });
    assert.equal(repeated.same_result_as, original.result_ref);
    const { result_ref: _ref, ...recovered } = original;
    assert.deepEqual(recovered, output);
    const changed = refs.encode('read_attachment', { ...output, text: output.text + '改动' });
    assert.equal(changed.same_result_as, undefined);
    assert.equal(refs.encode('create_page', output), output, 'writes are never replaced by references');
  }), { numRuns: 100 });
});

for (const protocol of ['openai_compatible', 'gemini', 'anthropic'] as const) {
  test(`${protocol}: read IDs stay aligned, repeated data is referenced, writes are barriers`, async (t) => {
    const store = new WorkspaceStore();
    const page = store.createPage({ title: '原稿', blocks: [{ type: 'paragraph', content: '完整原文'.repeat(1000), props: {}, parentBlockId: null }] });
    const calls = [
      { id: 'r1', name: 'get_page', args: { page_id: page.id } },
      { id: 'r2', name: 'get_page', args: { page_id: page.id } },
      { id: 'w1', name: 'update_page', args: { page_id: page.id, base_revision: page.revision, title: '改好标题' } },
      { id: 'r3', name: 'get_page', args: { page_id: page.id } },
    ];
    let requests = 0; const bodies: any[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body))); requests++;
      if (protocol === 'gemini') return sse([{ candidates: [{ content: { parts: requests === 1 ? calls.map(c => ({ thoughtSignature: 'preserved', functionCall: c })) : [{ text: '完成' }] }, finishReason: 'STOP' }] }]);
      if (protocol === 'anthropic') return sse([
        ... (requests === 1 ? calls.map((c, index) => ({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: c.name, input: c.args } })) : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '完成' } }]),
        { type: 'message_delta', delta: { stop_reason: requests === 1 ? 'tool_use' : 'end_turn' } }, { type: 'message_stop' },
      ]);
      return requests === 1 ? sse([{ choices: [{ delta: { tool_calls: calls.map((c, index) => ({ index, id: c.id, function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: 'tool_calls' }] }]) : textReply();
    });
    const result = await runAgentTurn({ store, runId: 'run', threadId: 'thread', modelRef: protocol + ':fixture', overrides: { [protocol]: { endpoint: 'https://fixture.example/v1', apiKey: 'fixture' } }, systemInstruction: 'system', history: [{ role: 'user', content: '修改原稿的标题' }], userInstruction: '修改原稿的标题', scope, signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } });
    assert.equal(result.fullText, '完成'); assert.equal(result.efficiency.readCacheHits, 1);
    assert.equal(result.efficiency.modelRequests, 2); assert.ok(result.efficiency.reusedResultChars > 4000);
    assert.deepEqual(result.receipts.map(r => r.opId), ['r1', 'r2', 'w1', 'r3'].map(id => 'run:0:' + id));
    let outputs: any[];
    if (protocol === 'gemini') {
      outputs = bodies[1].contents.at(-1).parts.map((p: any) => p.functionResponse.response);
      assert.deepEqual(bodies[1].contents.at(-1).parts.map((p: any) => p.functionResponse.id), calls.map(c => c.id));
      assert.equal(bodies[1].contents.at(-2).parts[0].thoughtSignature, 'preserved');
    } else if (protocol === 'anthropic') {
      outputs = bodies[1].messages.at(-1).content.map((p: any) => JSON.parse(p.content));
      assert.deepEqual(bodies[1].messages.at(-1).content.map((p: any) => p.tool_use_id), calls.map(c => c.id));
    } else {
      outputs = bodies[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => JSON.parse(m.content));
      assert.deepEqual(bodies[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id), calls.map(c => c.id));
    }
    assert.equal(outputs[0].title, '原稿'); assert.equal(outputs[1].same_result_as, outputs[0].result_ref);
    assert.equal(outputs[3].title, '改好标题'); assert.equal(outputs[3].revision, page.revision + 1);
    assert.equal(outputs[0].blocks.items[0].content, outputs[3].blocks.items[0].content);
  });
}

test('independent network reads overlap at most four at once and publish in original order', { timeout: 5000 }, async (t) => {
  let inFlight = 0, peak = 0, requests = 0;
  const releases: (() => void)[] = [];
  const store = new WorkspaceStore();
  const youtube = { searchVideos: async (query: string) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise<void>(resolve => releases.push(resolve)); inFlight--;
    return { videos: [], elapsedMs: 1, cached: false, query };
  } } as unknown as YoutubeService;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? sse([{ choices: [{ delta: { tool_calls: Array.from({ length: 6 }, (_, index) => ({ index, id: 'c' + index, function: { name: 'search_youtube_videos', arguments: JSON.stringify({ query: 'video-' + index }) } })) }, finish_reason: 'tool_calls' }] }]) : textReply());
  const run = runAgentTurn({ store, youtube, runId: 'parallel', threadId: 'thread', modelRef: 'openai_compatible:fixture', overrides: compat, systemInstruction: 'system', history: [{ role: 'user', content: '搜索视频' }], userInstruction: '搜索视频', scope, allowedTools: new Set(['search_youtube_videos']), signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } });
  while (releases.length < 4) await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlight, 4);
  releases.splice(0).reverse().forEach(release => release());
  while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
  releases.splice(0).forEach(release => release());
  const result = await run;
  assert.equal(peak, 4); assert.equal(result.efficiency.parallelReadBatches, 2);
  assert.deepEqual(result.receipts.map(r => r.opId), Array.from({ length: 6 }, (_, i) => 'parallel:0:c' + i));
});

test('all schemas retain all parameters and icon options with only one complete catalog per request', () => {
  for (const allowed of [undefined, new Set(['update_page', 'move_page']), new Set(['create_page'])]) {
    const schemas = getToolSchemasForAllowed(allowed);
    for (const wire of [schemas.openai, schemas.gemini, schemas.anthropic]) {
      const json = JSON.stringify(wire);
      assert.equal(json.split(PAGE_ICON_DESCRIPTION).length - 1, 1);
    }
    for (const schema of schemas.openai) {
      const original = workspaceTools.find(t => t.name === schema.function.name)!;
      const withoutDescription = (value: unknown): unknown => Array.isArray(value) ? value.map(withoutDescription)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, item]) => [key, withoutDescription(item)])) : value;
      assert.deepEqual(withoutDescription(schema.function.parameters), withoutDescription(original.schema));
    }
  }
});

for (const agentId of ['agent-personal', 'agent-deep-chat', 'agent-deep-read', 'custom']) {
test(`${agentId}: attachment source stays at the original turn across follow-ups`, async (t) => {
  const store = new WorkspaceStore(); const orchestrator = new AgentOrchestrator(store, () => compat);
  const actualAgent = agentId === 'custom' ? store.upsertAgent({ name: '自定义助手', icon: '💬', description: '', defaultScope: 'workspace', instructions: '保留原文条件', capabilityProfile: 'dialogue_notes' }).id : agentId;
  store.saveAttachmentRecord({ id: 'book', hash: 'book', fileName: 'book.txt', mimeType: 'text/plain', size: 10, url: '/book', storagePath: 'book', parseStatus: 'ready', extractedText: '可引用的完整附件原文', createdAt: new Date().toISOString() });
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return textReply(); });
  const first = orchestrator.startRun({ requestId: 'attachment-first', prompt: '读这本书', modelRef: 'openai_compatible:fixture', agentId: actualAgent, scope, attachments: [{ id: 'book', name: 'book.txt', mimeType: 'text/plain', size: 10, url: '/book' }] });
  await orchestrator.processQueue();
  orchestrator.startRun({ requestId: 'attachment-follow', threadId: first.threadId, prompt: '上一段是什么意思', modelRef: 'openai_compatible:fixture', agentId: actualAgent, scope });
  await orchestrator.processQueue();
  const prefix = bodies[0].messages[1].content.split('［以下是系统附带的最新参考数据')[0];
  assert.ok(prefix.includes('可引用的完整附件原文'));
  assert.ok(bodies[1].messages[1].content.startsWith(prefix.trimEnd()));
  assert.ok(!bodies[1].messages.at(-1).content.includes('可引用的完整附件原文'), 'original source is not duplicated in latest turn');
});
}

test('editor retries before the first job frame reuse the same request ID; intentional retries get fresh IDs', async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    if (bodies.length === 1) throw new TypeError('lost response after server accepted request');
    return sse([{ type: 'start', jobId: 'inline-fixture', modelRef: 'fixture' }, { type: 'delta', delta: '改写完成' }, { type: 'done', text: '改写完成', elapsedMs: 1 }]);
  });
  const run = () => new Promise<string>((resolve, reject) => streamInlineAi({ mode: 'edit', instruction: '润色', selection: '原文' }, { onDelta() {}, onDone: resolve, onError: reject }));
  assert.equal(await run(), '改写完成');
  assert.equal(bodies[0], bodies[1]);
  assert.equal(await run(), '改写完成');
  assert.notEqual(JSON.parse(bodies[1]).requestId, JSON.parse(bodies[2]).requestId);
});

test('editor HTTP retries share in-flight/completed generation and reject ID reuse with different content', async (t) => {
  const store = new WorkspaceStore(); const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const app = createApiApp({ store, blobs, orchestrator: new AgentOrchestrator(store, () => compat), providers: { read: () => compat } as unknown as ProviderSettings,
    attachments: new AttachmentService(store, blobs, parseAttachment), scheduleWork: async () => {}, accessCode: () => undefined });
  let requests = 0; let release!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? new Promise<Response>(resolve => { release = resolve; }) : textReply());
  const payload = { requestId: 'inline-request-1', modelRef: 'openai_compatible:fixture', mode: 'edit', instruction: '润色', selection: '原文' };
  const post = (body: object) => app.request('/api/ai/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const first = await post(payload);
  await first.body!.cancel();
  const retry = await post(payload);
  assert.equal(requests, 1, 'a lost first response must not start a second model call');
  assert.equal((await post({ ...payload, selection: '另一个原文' })).status, 409);
  release(textReply());
  assert.match(await retry.text(), /完成/);
  assert.match(await (await post(payload)).text(), /完成/);
  assert.equal(requests, 1);
  assert.match(await (await post({ ...payload, requestId: 'inline-request-2' })).text(), /完成/);
  assert.equal(requests, 2, 'intentional regeneration still starts a fresh call');
});

test('native Anthropic caching is opt-in without changing custom gateway contracts', async (t) => {
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return sse([{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '完成' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' }]);
  });
  for (const endpoint of ['https://api.anthropic.com', 'https://gateway.example/v1']) await streamCompletion({ modelRef: 'anthropic:fixture', overrides: { anthropic: { apiKey: 'fixture', endpoint } }, system: 'system', messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content:'你好' }, { role:'user',content:'继续' }], signal: new AbortController().signal, onDelta() {} });
  assert.deepEqual(bodies[0].cache_control, { type: 'ephemeral' });
  assert.equal(bodies[0].system[0].text, 'system');
  assert.equal(bodies[1].cache_control, undefined); assert.equal(bodies[1].system, 'system');
});

test('editor AI follows the same global rules as chat, and editing the rules invalidates cached edits', async (t) => {
  const store = new WorkspaceStore(); const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const app = createApiApp({ store, blobs, orchestrator: new AgentOrchestrator(store, () => compat), providers: { read: () => compat } as unknown as ProviderSettings,
    attachments: new AttachmentService(store, blobs, parseAttachment), scheduleWork: async () => {}, accessCode: () => undefined });
  const systems: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    systems.push(String(body.messages?.[0]?.role === 'system' ? body.messages[0].content : body.system ?? ''));
    return textReply();
  });
  const edit = async () => (await app.request('/api/ai/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelRef: 'openai_compatible:fixture', mode: 'edit', instruction: '润色', selection: '原文' }) })).text();
  store.setGlobalRules('始终使用繁体中文；不要使用 emoji。');
  await edit();
  assert.match(systems[0], /始终使用繁体中文/);
  assert.match(systems[0], /以输出格式要求为准/, 'the editor output contract still wins');
  assert.match(systems[0], /当前日期：[^\n]*$/, 'the date stays last (stable cache prefix)');
  await edit();
  assert.equal(systems.length, 1, 'same rules, same edit: served from the edit cache');
  store.setGlobalRules('使用简体中文。');
  await edit();
  assert.equal(systems.length, 2, 'changed rules: a fresh model call');
  assert.match(systems[1], /使用简体中文/);
});
