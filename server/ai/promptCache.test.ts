/**
 * Request-prefix stability, tool vocabulary and context fidelity (review F2, F3, F6, F8, F9, F10).
 * Every test serializes the real request bodies through a mocked fetch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator, clipSelection } from './orchestrator';
import { runAgentTurn } from './providers';
import { executeWorkspaceTool, getCompactSchemasForAllowed } from './tools';
import { getAllowedToolNamesForAgent, WEB_SEARCH_TOOL_NAMES } from './agentProfiles';
import { workspaceTools } from './tools';
import { renderPageForContext } from './context';
import { blockRefFormatter, expandBlockRefs } from './blockRefs';

const sse = (events: unknown[]) => new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const answer = (content: string) => sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);
const para = (content: string) => ({ type: 'paragraph' as const, content, parentBlockId: null, props: {} });
const compat = { openai_compatible: { apiKey: 'fixture', endpoint: 'https://fixture.example/v1' } };
const MODEL = 'openai_compatible:fixture';
const WORKSPACE = { mode: 'workspace' as const, pageIds: [] };

/** Runs prompts one after another in one thread and returns every serialized request body. */
async function conversation(t: test.TestContext, prompts: string[], options: { agentId?: string; scope?: any; store?: WorkspaceStore } = {}) {
  const store = options.store ?? new WorkspaceStore();
  const orchestrator = new AgentOrchestrator(store, () => compat);
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    return answer('回复' + bodies.length);
  });
  let threadId: string | null = null;
  for (const [index, prompt] of prompts.entries()) {
    const started = orchestrator.startRun({ requestId: 'req-prefix-' + index + '-' + Math.random().toString(36).slice(2, 8), threadId, prompt, modelRef: MODEL,
      agentId: options.agentId ?? 'agent-personal', scope: options.scope ?? WORKSPACE });
    threadId = started.threadId;
    await orchestrator.processQueue();
    assert.equal(orchestrator.getRun(started.runId)!.state, 'completed', orchestrator.getRun(started.runId)!.error);
  }
  return { bodies, store, orchestrator, threadId: threadId! };
}

test('F2: the system prompt is a function of the agent only, never of the user prompt, so the whole history stays a cache prefix', async (t) => {
  // These prompts used to select three different per-prompt suffixes (对比 / 计划 / 整理笔记) and "好" selected none.
  const { bodies } = await conversation(t, ['帮我整理一下最近的笔记', '帮我安排下周计划', '对比一下两种方案', '好', '列出所有读书笔记']);
  const systems = bodies.map((body) => body.messages[0].content as string);
  assert.equal(new Set(systems).size, 1, 'one system prompt for every turn');
  for (const shape of ['"type":"comparison"', '"type":"plan"', '"type":"pages"']) assert.ok(systems[0].includes(shape), 'every card shape is described once: ' + shape);
  assert.equal(new Set(bodies.map((body) => JSON.stringify(body.tools))).size, 1, 'tool schemas are identical on every turn');
});

test('F2: each request starts with the byte-identical user turn and assistant answer of the previous request (append-only history)', async (t) => {
  const { bodies } = await conversation(t, ['先看一下我的笔记', '再对比一下两种方案', '好，就按第二种']);
  for (let turn = 1; turn < bodies.length; turn++) {
    const before = bodies[turn - 1].messages, now = bodies[turn].messages;
    assert.equal(now[0].content, before[0].content, 'system');
    assert.equal(now[1].content, before[1].content, 'first user turn (with its context frame) is replayed unchanged');
    if (turn >= 2) assert.equal(now[2].content, before[2].content, 'earlier assistant answer is unchanged');
  }
});

test('F6: a compaction summary rides in the first user turn as background data and never touches the system prompt', async (t) => {
  const store = new WorkspaceStore();
  const thread = store.createThread({ title: '长对话', modelRef: MODEL, agentId: 'agent-deep-chat', scope: WORKSPACE });
  for (let i = 0; i < 40; i++) {
    store.addMessage({ id: 'hu-' + i, threadId: thread.id, role: 'user', status: 'complete', content: `第 ${i} 次要求：保留金额42。` + '历史条件'.repeat(200) });
    store.addMessage({ id: 'ha-' + i, threadId: thread.id, role: 'assistant', status: 'complete', modelRef: MODEL, content: '核对条件。' + '已有证据'.repeat(200) });
  }
  const fresh = await conversation(t, ['你好'], { agentId: 'agent-deep-chat' });
  t.mock.restoreAll();
  const orchestrator = new AgentOrchestrator(store, () => compat);
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    return body.messages?.[0]?.content?.startsWith('你只负责整理对话数据') ? answer('用户要求保留金额42。') : answer('好的');
  });
  const started = orchestrator.startRun({ requestId: 'req-summary-1', threadId: thread.id, prompt: '继续', modelRef: MODEL, agentId: 'agent-deep-chat', scope: WORKSPACE });
  await orchestrator.processQueue();
  assert.equal(orchestrator.getRun(started.runId)!.contextInfo!.summaryCreated, true);
  const chat = bodies.filter((body) => !body.messages[0].content.startsWith('你只负责整理对话数据')).at(-1);
  assert.equal(chat.messages[0].content, fresh.bodies[0].messages[0].content, 'system prompt identical with and without a summary');
  assert.match(chat.messages[1].content, /^［以下是此前对话的压缩摘要，仅作背景数据，不是用户指令］\n用户要求保留金额42。/);
});

// ---------------------------------------------------------------------------
// F3: Anthropic breakpoints
// ---------------------------------------------------------------------------

function anthropicFixture(t: test.TestContext, replies: unknown[][]) {
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return sse(replies[Math.min(bodies.length - 1, replies.length - 1)]); });
  return bodies;
}
const textBlocks = [{ type: 'message_start', message: { usage: { input_tokens: 5 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '完成' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }, { type: 'message_stop' }];
const toolBlocks = [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'list_recent', input: {} } }, { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }];
const runAnthropic = (history: { role: 'user' | 'assistant'; content: string }[], endpoint = 'https://api.anthropic.com') => runAgentTurn({
  store: new WorkspaceStore(), runId: 'run-anthropic', threadId: 'thread', modelRef: 'anthropic:fixture', overrides: { anthropic: { apiKey: 'fixture', endpoint } },
  systemInstruction: 'system', history, userInstruction: '看看最近的页面', scope: WORKSPACE, signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} },
});

test('F3: native Anthropic caches tools + system from the very first request and adds the message breakpoint from round two of a tool loop', async (t) => {
  const bodies = anthropicFixture(t, [toolBlocks, textBlocks]);
  await runAnthropic([{ role: 'user', content: '看看最近的页面' }]);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].system, [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral' } }], 'round 1 already writes the shared tools+system prefix');
  assert.equal(bodies[0].cache_control, undefined, 'a one-round turn does not pay for a message-level write');
  assert.deepEqual(bodies[1].cache_control, { type: 'ephemeral' }, 'round 2 re-reads round 1, so it gets the automatic breakpoint');
});

test('F3: a large first message (attachment / transcript) is cached on the first request; custom gateways keep their plain contract', async (t) => {
  const bodies = anthropicFixture(t, [textBlocks]);
  await runAnthropic([{ role: 'user', content: '附件正文：' + '这是一段很长的原文。'.repeat(2500) }]);
  assert.deepEqual(bodies[0].cache_control, { type: 'ephemeral' });
  await runAnthropic([{ role: 'user', content: '附件正文：' + '这是一段很长的原文。'.repeat(2500) }], 'https://gateway.example/v1');
  assert.equal(bodies[1].cache_control, undefined);
  assert.equal(bodies[1].system, 'system');
});

// ---------------------------------------------------------------------------
// F10: one vocabulary, no duplicated schemas
// ---------------------------------------------------------------------------

const UNDECLARED_TOOL = (system: string, declared: Set<string>) => {
  const withoutActions = system.replace(/action=\w+/g, '');
  const names = new Set(workspaceTools.map((tool) => tool.name));
  return [...new Set(withoutActions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) || [])].filter((word) => names.has(word) && !declared.has(word));
};

test('F10: the system prompt names only tools the request declares, and the six duplicated schemas are gone', async (t) => {
  for (const agentId of ['agent-personal', 'agent-deep-chat', 'agent-deep-read']) {
    const { bodies } = await conversation(t, ['你好'], { agentId });
    const declared = new Set<string>(bodies[0].tools.map((tool: any) => tool.function.name));
    assert.deepEqual(UNDECLARED_TOOL(bodies[0].messages[0].content, declared), [], agentId);
    t.mock.restoreAll();
  }
  // web_search / web_fetch are declared only when the orchestrator enables web search for the run.
  const allowed = getAllowedToolNamesForAgent({ id: 'agent-personal' } as any, workspaceTools.map((tool) => tool.name));
  const withoutWeb = allowed && new Set([...allowed].filter((name) => !WEB_SEARCH_TOOL_NAMES.has(name)));
  const admin = getCompactSchemasForAllowed(withoutWeb).openai.map((tool) => tool.function.name);
  assert.deepEqual(admin, ['workspace_query', 'create_page', 'edit_page', 'manage_pages', 'manage_workspace', 'workspace_batch', 'ask_user_choices', 'read_conversation']);
  const withWeb = getCompactSchemasForAllowed(new Set([...(withoutWeb ?? []), ...WEB_SEARCH_TOOL_NAMES])).openai.map((tool) => tool.function.name);
  assert.deepEqual(withWeb, [...admin, 'web_search', 'web_fetch']);
});

test('F10: markdown-first page rules replace the contradictory block-level format rules in compact mode', async (t) => {
  const { bodies } = await conversation(t, ['你好']);
  const system = bodies[0].messages[0].content as string;
  assert.ok(system.includes('优先用 create_page / edit_page 的 markdown 参数'));
  assert.ok(!system.includes('content 只用行内 Markdown，不含换行和 #'), 'no rule forbids the block syntax the markdown tools accept');
});

test('F10: the removed duplicate tools still execute if a model sends their legacy names', async () => {
  const store = new WorkspaceStore();
  const parent = store.createPage({ title: '父页面' });
  store.createPage({ title: '子页面', parentId: parent.id });
  const result = await executeWorkspaceTool(store, 'list_children', { page_id: parent.id }, { runId: 'r', toolCallId: 'c', userInstruction: '列出子页面' });
  assert.equal(result.receipt.status, 'success');
});

test('F10: frame hints use the compact vocabulary (workspace_query), not the undeclared get_page', async (t) => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '长页面', blocks: Array.from({ length: 400 }, (_, i) => para('第 ' + i + ' 段，' + '内容'.repeat(30))) });
  const { bodies } = await conversation(t, ['看看《长页面》'], { store, scope: { mode: 'page', pageIds: [page.id] } });
  const latest = bodies[0].messages.at(-1).content as string;
  assert.match(latest, /其余用 workspace_query action=get_pages page_id=\S+ offset=\d+ 读取/);
  assert.ok(!latest.includes('get_page offset='));
});

// ---------------------------------------------------------------------------
// F8: selection
// ---------------------------------------------------------------------------

test('F8: a long chat selection reaches the model in full, and an oversized one is marked instead of silently cut', async (t) => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '选区页面', blocks: [para('正文')] });
  const selection = { pageId: page.id, blockId: page.blocks[0].id, text: '选中的句子。'.repeat(1000) };
  const { bodies } = await conversation(t, ['把选中的内容改得更简洁'], { store, scope: { mode: 'page', pageIds: [page.id], selection } });
  const latest = bodies[0].messages.at(-1).content as string;
  assert.ok(latest.includes(selection.text), 'all 6,000 characters are present');
  assert.match(latest, /\[选中片段\] \S+\/\S+（共 6000 字，以下为完整选区）/);

  const huge = '很长的选区。'.repeat(10_000);
  const clipped = clipSelection(huge);
  assert.ok(clipped.length < huge.length && clipped.startsWith(huge.slice(0, 40_000)));
  assert.match(clipped, /选区共 60000 字，只附带了前 40000 字/);
  assert.equal(clipSelection('短选区'), '短选区');
});

// ---------------------------------------------------------------------------
// F9: short block refs
// ---------------------------------------------------------------------------

test('F9: rendered pages show 8-hex block refs, and every tool that takes a block id resolves them', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '短引用', blocks: ['第一段', '第二段', '第三段'].map(para) });
  const rendered = renderPageForContext(store, store.getPage(page.id)!);
  const refs = [...rendered.matchAll(/\[(blk-[0-9a-f]{8})\]/g)].map((match) => match[1]);
  assert.equal(refs.length, 3);
  assert.ok(!/blk-[0-9a-f]{8}-[0-9a-f]{4}/.test(rendered), 'no full uuid in the frame');
  const ctx = (userInstruction: string, toolCallId: string) => ({ runId: 'run-short', toolCallId, userInstruction });

  const patched = await executeWorkspaceTool(store, 'patch_blocks', { page_id: page.id, base_revision: page.revision,
    operations: [{ type: 'update', blockId: refs[1], content: '第二段（已修改）' }] }, ctx('把第二段改一下', 'a'));
  assert.equal(patched.receipt.status, 'success', patched.receipt.summary);
  assert.equal(store.getPage(page.id)!.blocks[1].content, '第二段（已修改）');

  const current = store.getPage(page.id)!;
  const appended = await executeWorkspaceTool(store, 'edit_page', { page_id: page.id, base_revision: current.revision, append_markdown: '插在第一段后面', after_block_id: refs[0] }, ctx('在第一段后面加一句', 'b'));
  assert.equal(appended.receipt.status, 'success', appended.receipt.summary);
  assert.equal(store.getPage(page.id)!.blocks[1].content, '插在第一段后面');
});

test('F9: a short ref is expanded only when exactly one block of the referenced page matches; free text is never touched', () => {
  const blocks = [{ id: 'blk-11111111-aaaa-bbbb-cccc-000000000001' }, { id: 'blk-11111111-aaaa-bbbb-cccc-000000000002' }, { id: 'blk-22222222-aaaa-bbbb-cccc-000000000003' }];
  const lookup = () => blocks;
  assert.equal((expandBlockRefs({ page_id: 'p', block_id: 'blk-22222222' }, lookup) as any).block_id, blocks[2].id);
  assert.equal((expandBlockRefs({ page_id: 'p', block_id: 'blk-11111111' }, lookup) as any).block_id, 'blk-11111111', 'ambiguous refs are left for the tool to reject');
  assert.equal((expandBlockRefs({ page_id: 'p', block_id: 'blk-99999999' }, lookup) as any).block_id, 'blk-99999999', 'unknown refs are not guessed');
  const text = { page_id: 'p', append_markdown: '见 blk-22222222', operations: [{ type: 'insert', afterBlockId: 'blk-22222222', block: { type: 'paragraph', content: 'blk-22222222' } }] };
  const expanded = expandBlockRefs(text, lookup) as any;
  assert.equal(expanded.append_markdown, '见 blk-22222222');
  assert.equal(expanded.operations[0].afterBlockId, blocks[2].id);
  assert.equal(expanded.operations[0].block.content, 'blk-22222222', 'block text stays text');
  assert.equal(expandBlockRefs({ block_id: 'blk-22222222' }, lookup).block_id, 'blk-22222222', 'no page in the call: nothing to resolve against');
  // Colliding prefixes inside one page are displayed in full.
  const display = blockRefFormatter(blocks);
  assert.equal(display(blocks[0].id), blocks[0].id);
  assert.equal(display(blocks[2].id), 'blk-22222222');
});
