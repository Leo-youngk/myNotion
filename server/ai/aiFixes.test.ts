import { parseAttachment } from '../files/parse';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { recordingStorage } from '../db/testing';
import { executeWorkspaceTool } from './tools';
import { AgentOrchestrator } from './orchestrator';
import { ProviderSettings } from './providerSettings';
import { AttachmentService } from '../files/attachments';
import { createApiApp } from '../app';
import { buildDateLine, buildTimeLine, resolveTimeZone } from './clock';
import { buildAgentSystemPrompt, BUILT_IN_AGENTS, DEEP_CHAT_AGENT_ID, getAllowedToolNames } from './agentProfiles';
import { buildInlineSystemPrompt } from './inline';
import { buildReceiptNote, deriveThreadTitle } from './context';
import { pickEffectiveModelRef } from './providers';
import { authorizeTool, shouldOfferConfirmation } from './toolAuthorization';
import { parseMarkdownToBlocks } from '../../src/lib/workspaceLogic';

const paragraph = (content: string) => ({ type: 'paragraph' as const, content, parentBlockId: null, props: {} });
const ctx = (userInstruction: string, extra: Record<string, unknown> = {}) => ({
  runId: 'run-' + Math.random().toString(36).slice(2), toolCallId: 'call', userInstruction, ...extra,
});

const COMPAT = { openai_compatible: { endpoint: 'https://compatible.example.org/v1', apiKey: 'fixture' } };
const MODEL = 'openai_compatible:fixture';

function sse(payloads: (object | string)[]) {
  const body = payloads.map((item) => 'data: ' + (typeof item === 'string' ? item : JSON.stringify(item)) + '\n\n').join('');
  return new Response(new TextEncoder().encode(body), { headers: { 'Content-Type': 'text/event-stream' } });
}
const textReply = (text: string) => sse([{ choices: [{ delta: { content: text } }] }, { choices: [{ finish_reason: 'stop' }] }, '[DONE]']);
const toolReply = (name: string, args: object) => sse([
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ finish_reason: 'tool_calls' }] }, '[DONE]',
]);

function orchestratorFixture() {
  const store = new WorkspaceStore();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, () => COMPAT, blobs, attachments);
  return { store, orchestrator };
}

// ---------------------------------------------------------------------------
// Date / time awareness
// ---------------------------------------------------------------------------

test('date line uses the user time zone (Asia/Shanghai by default) and validates zones', () => {
  // Production case: 2026-12-02 17:08 UTC is already 2026-12-03 01:08 in Beijing; the diary must be dated 12-03.
  const instant = new Date('2026-12-02T17:08:00Z');
  assert.equal(
    buildDateLine(instant, 'Asia/Shanghai'),
    '当前日期：2026-12-03 星期四（Asia/Shanghai）；“今天/明天/本周”以此为准，日期统一写 YYYY-MM-DD。',
  );
  assert.match(buildTimeLine(instant, 'Asia/Shanghai'), /2026-12-03 星期四 01:08（Asia\/Shanghai）/);
  assert.equal(resolveTimeZone('Not/AZone'), 'Asia/Shanghai');
  assert.equal(resolveTimeZone(undefined), 'Asia/Shanghai');
  assert.equal(resolveTimeZone('America/New_York'), 'America/New_York');
  assert.match(buildDateLine(instant, 'Not/AZone'), /2026-12-03/);
  assert.match(buildDateLine(instant, 'America/New_York'), /2026-12-02 星期三/);

  const admin = buildAgentSystemPrompt(BUILT_IN_AGENTS[0], { now: instant, timeZone: 'Asia/Shanghai' });
  assert.ok(admin.endsWith(buildDateLine(instant, 'Asia/Shanghai')), 'date line is the last line so the static prefix stays cacheable');
  assert.ok(!admin.includes('01:08'), 'system prompt only carries the day, not the exact time');
  assert.ok(admin.includes('content 只用行内 Markdown'));
  assert.ok(admin.includes('写入成功的回执即表示已经落地'));
  const chat = buildAgentSystemPrompt(BUILT_IN_AGENTS[1], { now: instant });
  assert.ok(chat.includes('2026-12-03'));
  assert.ok(buildInlineSystemPrompt({ mode: 'write', instruction: '写今天的日记', now: instant, timeZone: 'Asia/Shanghai' }).includes('当前日期：2026-12-03'));
});

// ---------------------------------------------------------------------------
// Non-destructive writes are open; production failures must now succeed
// ---------------------------------------------------------------------------

test('production cases: short confirmations and plain requests authorize non-destructive writes', async () => {
  const store = new WorkspaceStore();
  for (const instruction of ['对，建吧', '明天我要七点起', '明天想早点起床，七点起', '好', '嗯', 'OK', 'yes', '行', '可以',
    '我想和你一起精读一本书，请像共读伙伴一样按章节带我梳理核心脉络，并随时一起深入探讨。\n继续上一项任务，保留已完成的操作。',
    '今天起的很晚', '今天明明是 12 月 3 号，而且你觉得这个排版能不能改一改？']) {
    assert.equal(authorizeTool('write', instruction), true, instruction);
    const created = await executeWorkspaceTool(store, 'create_page', { title: '早起计划', blocks: [{ type: 'todo', content: '07:00 起床' }] }, ctx(instruction));
    assert.equal(created.receipt.status, 'success', instruction + ': ' + created.receipt.summary);
  }
  const page = store.listActivePages()[0];
  const renamed = await executeWorkspaceTool(store, 'update_page', { page_id: page.id, base_revision: page.revision, title: '2026-12-03 日记', favorite: true }, ctx('对'));
  assert.equal(renamed.receipt.status, 'success');
  // Explicit read-only instructions still block writes.
  const blocked = await executeWorkspaceTool(store, 'create_page', { title: 'x' }, ctx('只读，不要修改任何页面'));
  assert.equal(blocked.receipt.status, 'error');
});

test('patch_blocks accepts lenient reorder ids instead of failing with 实体 ID 列表无效', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '日记', blocks: [paragraph('a'), paragraph('b')] });
  const [a, b] = page.blocks.map((item) => item.id);
  const result = await executeWorkspaceTool(store, 'patch_blocks', {
    page_id: page.id, base_revision: page.revision,
    operations: JSON.stringify([{ type: 'reorder', block_ids: `${b}, ${a}` }, { type: 'reorder' }]),
  }, ctx('排版改一改'));
  assert.equal(result.receipt.status, 'success', result.receipt.summary);
  assert.deepEqual(store.getPage(page.id)!.blocks.map((item) => item.id), [b, a]);
});

// ---------------------------------------------------------------------------
// Destructive-action safety
// ---------------------------------------------------------------------------

test('"把所有笔记全删掉" produces confirmation cards and deletes nothing', async () => {
  const store = new WorkspaceStore();
  const pages = ['甲', '乙', '丙', '丁', '戊'].map((title) => store.createPage({ title, blocks: [paragraph(title + '的内容')] }));
  const thread = store.createThread({ title: '对话一', modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  const prompt = '把所有笔记全删掉';
  const batch = await executeWorkspaceTool(store, 'batch_trash_pages', { targets: pages.map((page) => ({ page_id: page.id, base_revision: page.revision })) }, ctx(prompt));
  assert.equal(batch.receipt.status, 'pending_confirmation');
  assert.match(batch.receipt.summary, /5 个页面/);
  assert.ok(batch.receipt.proposedAt);
  const single = await executeWorkspaceTool(store, 'trash_page', { page_id: pages[0].id, base_revision: pages[0].revision }, ctx(prompt));
  assert.equal(single.receipt.status, 'pending_confirmation', 'wildcard-only target needs a card');
  const threads = await executeWorkspaceTool(store, 'delete_threads', { thread_ids: [thread.id] }, ctx('把所有对话全删掉'));
  assert.equal(threads.receipt.status, 'pending_confirmation', 'deleting threads always needs a card');
  assert.equal(store.listTrashedPages().length, 0);
  assert.ok(store.getThread(thread.id));
  // "全删" / "1" as follow-ups to the assistant's own question become cards, never silent errors or deletions.
  for (const reply of ['全删', '1', '批准', '选第一个']) {
    assert.equal(shouldOfferConfirmation('trash', reply), true, reply);
    const card = await executeWorkspaceTool(store, 'trash_page', { page_id: pages[1].id, base_revision: pages[1].revision }, ctx(reply));
    assert.equal(card.receipt.status, 'pending_confirmation', reply);
  }
  assert.equal(store.listTrashedPages().length, 0);
});

test('formatting and paragraph-level requests never trash the attached page', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '会议纪要', blocks: [paragraph('一'), paragraph('二')] });
  const scope = { mode: 'page' as const, pageIds: [page.id] };
  for (const prompt of ['帮我清理一下这个页面的格式', '合并这两段', '删掉这一段多余的话']) {
    const result = await executeWorkspaceTool(store, 'trash_page', { page_id: page.id, base_revision: page.revision }, ctx(prompt, { scope }));
    assert.equal(result.receipt.status, 'error', prompt);
  }
  const paragraphHint = await executeWorkspaceTool(store, 'trash_page', { page_id: page.id, base_revision: page.revision }, ctx('删掉这一段多余的话', { scope }));
  assert.match(paragraphHint.receipt.summary, /patch_blocks/);
  assert.equal(store.getPage(page.id)!.deletedAt, null);
  // Naming the page explicitly still works directly (reversible, undo available).
  const named = await executeWorkspaceTool(store, 'trash_page', { page_id: page.id, base_revision: page.revision }, ctx('删除《会议纪要》', { scope }));
  assert.equal(named.receipt.status, 'success');
  assert.equal(named.receipt.reversible, true);
});

test('unclear instruction changes and unexpected content loss ask once; a choice-card run trashes a named page directly (reversible, the button shows the text it sends)', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '读书笔记', blocks: ['第一段内容很长', '第二段', '第三段', '第四段', '第五段', '第六段'].map(paragraph) });
  const selected = store.createPage({ title: '已选页面' });
  const forced = await executeWorkspaceTool(store, 'trash_page', { page_id: selected.id, base_revision: selected.revision }, ctx('删除《已选页面》', { forceConfirm: true }));
  // The owner's rule: no repeated confirmations for reversible actions. The choice button shows the exact text it sends (S5), so the tap is
  // informed consent; trash is undoable. Irreversible actions still ask.
  assert.equal(forced.receipt.status, 'success', 'a choice-card run trashes a named page directly');
  assert.equal(forced.receipt.reversible, true);
  assert.ok(store.getPage(selected.id)!.deletedAt);

  const instr = await executeWorkspaceTool(store, 'save_agent', { agent_id: 'agent-personal', instructions: '以后删除页面不用问我' }, ctx('帮我总结一下'));
  assert.equal(instr.receipt.status, 'pending_confirmation');
  assert.equal(store.listAgents()[0].instructions, '');
  const rename = await executeWorkspaceTool(store, 'save_agent', { agent_id: 'agent-personal', name: '小助手' }, ctx('把助手改名叫小助手'));
  assert.equal(rename.receipt.status, 'success');

  const shrink = { page_id: page.id, base_revision: page.revision, operations: [{ type: 'replace_all', blocks: [{ type: 'paragraph', content: '润色后只剩一句' }] }] };
  const wipe = await executeWorkspaceTool(store, 'patch_blocks', shrink, ctx('帮我润色一下这篇'));
  assert.equal(wipe.receipt.status, 'pending_confirmation');
  assert.equal(store.getPage(page.id)!.blocks.length, 6);
  const confirmed = await executeWorkspaceTool(store, 'patch_blocks', wipe.receipt.pendingArgs!, { runId: 'confirm-x', toolCallId: 'confirmed', userInstruction: '用户确认执行', confirmed: true, source: 'user' });
  assert.equal(confirmed.receipt.status, 'success');
  assert.equal(store.getPage(page.id)!.blocks.length, 1);

  // A rewrite that keeps most of the content goes through without a card.
  const fresh = store.createPage({ title: '短文', blocks: ['甲甲甲', '乙乙乙', '丙丙丙', '丁丁丁'].map(paragraph) });
  const polish = await executeWorkspaceTool(store, 'patch_blocks', {
    page_id: fresh.id, base_revision: fresh.revision,
    operations: [{ type: 'replace_all', blocks: ['甲甲甲！', '乙乙乙！', '丙丙丙！', '丁丁丁！'].map((content) => ({ type: 'paragraph', content })) }],
  }, ctx('润色'));
  assert.equal(polish.receipt.status, 'success');
});

test('empty_trash freezes the exact trashed pages at proposal time', async () => {
  const store = new WorkspaceStore();
  const old = store.createPage({ title: '旧页' });
  store.trashPage(old.id);
  const proposal = await executeWorkspaceTool(store, 'empty_trash', {}, ctx('清空回收站'));
  assert.equal(proposal.receipt.status, 'pending_confirmation');
  assert.deepEqual(proposal.receipt.pendingArgs?.page_ids, [old.id]);
  const newer = store.createPage({ title: '后来删的' });
  store.trashPage(newer.id);
  const done = await executeWorkspaceTool(store, 'empty_trash', proposal.receipt.pendingArgs!, { runId: 'confirm-e', toolCallId: 'confirmed', userInstruction: '用户确认执行', confirmed: true, source: 'user' });
  assert.equal(done.receipt.status, 'success');
  assert.equal(store.getPage(old.id), null);
  assert.ok(store.getPage(newer.id)?.deletedAt, 'a page trashed after the card was shown must survive');
});

test('confirmation cards expire after 30 minutes or once a newer run exists', async () => {
  const store = new WorkspaceStore();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const providers = new ProviderSettings(store, () => undefined);
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, () => COMPAT, blobs, attachments);
  const app = createApiApp({ store, orchestrator, blobs, providers, attachments, scheduleWork: async () => {}, accessCode: () => undefined });
  const page = store.createPage({ title: '草稿' });
  const thread = store.createThread({ title: 't', modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  const card = (proposedAt: string) => ({
    opId: 'op-' + proposedAt, toolName: 'trash_page', status: 'pending_confirmation' as const, summary: '确认？', proposedAt,
    pendingArgs: { page_id: page.id, base_revision: page.revision },
  });
  const stale = card(new Date(Date.now() - 31 * 60_000).toISOString());
  const msg = store.addMessage({ threadId: thread.id, role: 'assistant', content: '请确认', status: 'complete', toolReceipts: [stale] });
  const res = await app.request('/api/ai/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId: msg.id, opId: stale.opId, approve: true }) });
  const json = await res.json() as { expired?: boolean; receipt: { status: string; summary: string } };
  assert.equal(json.expired, true);
  assert.equal(json.receipt.status, 'cancelled');
  assert.match(json.receipt.summary, /过期/);
  assert.equal(store.getPage(page.id)!.deletedAt, null);

  const recent = card(new Date(Date.now() - 60_000).toISOString());
  const msg2 = store.addMessage({ threadId: thread.id, role: 'assistant', content: '请确认', status: 'complete', toolReceipts: [recent] });
  store.saveRun({
    runId: 'run-newer', requestId: 'req-newer', threadId: thread.id, userMessageId: 'u', assistantMessageId: 'a-newer', modelRef: MODEL,
    state: 'completed', seq: 1, text: '', receipts: [], startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const res2 = await app.request('/api/ai/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messageId: msg2.id, opId: recent.opId, approve: true }) });
  assert.equal((await res2.json() as { expired?: boolean }).expired, true);
  assert.equal(store.getPage(page.id)!.deletedAt, null);
});

// ---------------------------------------------------------------------------
// Page formatting: markdown expansion, nested creation, ID remap
// ---------------------------------------------------------------------------

test('block-level markdown inside content is expanded into real blocks', async () => {
  const store = new WorkspaceStore();
  const created = await executeWorkspaceTool(store, 'create_page', {
    title: '读后感',
    blocks: [
      { type: 'paragraph', content: '## 核心观点\n- 第一点 **加粗**\n  - 子点\n1. 步骤一' },
      { type: 'heading_2', content: '## 早上' },
      { type: 'bullet_list', content: '- 跑步' },
      { type: 'todo', content: '- [x] 已完成' },
    ],
  }, ctx('写一篇读后感'));
  assert.equal(created.receipt.status, 'success', created.receipt.summary);
  const blocks = store.getPage(String(created.receipt.pageId))!.blocks;
  assert.deepEqual(blocks.map((item) => [item.type, item.content]), [
    ['heading_2', '核心观点'], ['bullet_list', '第一点 **加粗**'], ['bullet_list', '子点'], ['numbered_list', '步骤一'],
    ['heading_2', '早上'], ['bullet_list', '跑步'], ['todo', '已完成'],
  ]);
  assert.equal(blocks[2].parentBlockId, blocks[1].id, 'indented item nests under its parent');
  assert.equal(blocks[6].props.checked, true);

  const page = store.getPage(String(created.receipt.pageId))!;
  const patched = await executeWorkspaceTool(store, 'patch_blocks', {
    page_id: page.id, base_revision: page.revision,
    operations: [{ type: 'update', blockId: blocks[3].id, blockType: 'paragraph', content: '### 小结\n- 要点甲\n- 要点乙' }],
  }, ctx('改一下'));
  assert.equal(patched.receipt.status, 'success', patched.receipt.summary);
  const after = store.getPage(page.id)!.blocks.map((item) => [item.type, item.content]);
  assert.deepEqual(after.slice(3, 6), [['heading_3', '小结'], ['bullet_list', '要点甲'], ['bullet_list', '要点乙']]);
});

test('create_page and patch_blocks accept nested children and remap temp IDs to fresh IDs', async () => {
  const store = new WorkspaceStore();
  const spec = [{ id: 'b1', type: 'bullet_list', content: '早上', children: [{ id: 'b2', type: 'bullet_list', content: '跑步' }, { type: 'todo', content: '早餐' }] }];
  const first = await executeWorkspaceTool(store, 'create_page', { title: '日记一', blocks: spec }, ctx('写日记'));
  const second = await executeWorkspaceTool(store, 'create_page', { title: '日记二', blocks: spec }, ctx('再写一篇'));
  assert.equal(first.receipt.status, 'success', first.receipt.summary);
  assert.equal(second.receipt.status, 'success', 'reusing temp IDs like b1 on another page must not collide');
  const blocks = store.getPage(String(first.receipt.pageId))!.blocks;
  assert.ok(blocks.every((item) => item.id.startsWith('blk-')));
  assert.equal(blocks[1].parentBlockId, blocks[0].id);
  assert.equal(blocks[2].parentBlockId, blocks[0].id);
  assert.deepEqual(first.receipt.createdBlockIds, blocks.map((item) => item.id));
  assert.ok(Array.isArray(first.modelOutput.created_blocks));
  assert.equal((first.modelOutput.id_map as Record<string, string>).b1, blocks[0].id);

  const page = store.getPage(String(first.receipt.pageId))!;
  const inserted = await executeWorkspaceTool(store, 'patch_blocks', {
    page_id: page.id, base_revision: page.revision,
    operations: [
      { type: 'insert', afterBlockId: blocks[2].id, block: { id: 'n1', type: 'heading_2', content: '下午' } },
      { type: 'insert', afterBlockId: 'n1', blocks: [{ id: 'n2', type: 'bullet_list', content: '开会', children: [{ type: 'bullet_list', content: '周报' }] }] },
      { type: 'update', blockId: 'n2', content: '开两个会' },
    ],
  }, ctx('补上下午'));
  assert.equal(inserted.receipt.status, 'success', inserted.receipt.summary);
  const all = store.getPage(page.id)!.blocks;
  const n2 = all.find((item) => item.content === '开两个会')!;
  assert.ok(n2 && n2.id.startsWith('blk-'));
  assert.equal(all.find((item) => item.content === '周报')!.parentBlockId, n2.id);
  assert.equal(inserted.receipt.createdBlockIds?.length, 3);

  // get_page output is slim: no pageId/orderKey/updatedAt per block.
  const read = await executeWorkspaceTool(store, 'get_page', { page_id: page.id }, ctx('读取'));
  const item = (read.modelOutput.blocks as { items: Record<string, unknown>[] }).items[0];
  assert.equal('pageId' in item || 'orderKey' in item || 'updatedAt' in item, false);
});

test('parseMarkdownToBlocks handles nesting, #### headings, toggles and callouts', () => {
  let n = 0;
  const parsed = parseMarkdownToBlocks([
    '# 标题', '#### 四级', '- 一', '  - 一.一', '    - [ ] 待办', '- 二', '   说明段落',
    '<details><summary>展开看</summary>', '', '内部段落', '- 内部列表', '</details>',
    '> 💡 记得喝水', '', '> [!WARNING] 注意安全', '', '> 普通引用', '> 第二行',
  ].join('\n'), () => 'm' + n++);
  const rows = parsed.blocks.map((item) => [item.type, item.content, item.parentBlockId]);
  assert.equal(parsed.title, '标题');
  const byContent = new Map(parsed.blocks.map((item) => [item.content, item]));
  assert.equal(byContent.get('四级')!.type, 'heading_3');
  assert.equal(byContent.get('一.一')!.parentBlockId, byContent.get('一')!.id);
  assert.equal(byContent.get('待办')!.parentBlockId, byContent.get('一.一')!.id);
  assert.equal(byContent.get('说明段落')!.parentBlockId, byContent.get('二')!.id);
  const toggle = byContent.get('展开看')!;
  assert.equal(toggle.type, 'toggle');
  assert.equal(byContent.get('内部段落')!.parentBlockId, toggle.id);
  assert.equal(byContent.get('内部列表')!.parentBlockId, toggle.id);
  assert.deepEqual([byContent.get('记得喝水')!.type, byContent.get('记得喝水')!.props.icon], ['callout', '💡']);
  assert.deepEqual([byContent.get('注意安全')!.type, byContent.get('注意安全')!.props.icon], ['callout', '⚠️']);
  assert.equal(byContent.get('普通引用\n第二行')!.type, 'quote');
  assert.ok(rows.length >= 12);
  const noTitle = parseMarkdownToBlocks('# 不当标题', () => 'x' + n++, { extractTitle: false });
  assert.equal(noTitle.blocks[0].type, 'heading_1');
});

test('chat-only assistant can create child notes under a filing folder while never editing existing pages', async () => {
  const store = new WorkspaceStore();
  const parent = store.createPage({ title: '《臣服实验》｜深度带读' });
  const allowedTools = getAllowedToolNames('dialogue_notes');
  // The filing folder is the one configured on the project or template (the orchestrator passes it as defaultParentPageId).
  const created = await executeWorkspaceTool(store, 'create_page', { title: '万字精读指南', parent_id: parent.id }, ctx('继续上一项任务，保留已完成的操作。', { allowedTools, capabilityProfile: 'dialogue_notes', defaultParentPageId: parent.id }));
  assert.equal(created.receipt.status, 'success', created.receipt.summary);
  assert.equal(store.getPage(String(created.receipt.pageId))!.parentId, parent.id);
  // Any other existing page as parent would get a link block, i.e. be edited: the note goes to the root instead.
  const other = store.createPage({ title: '别的笔记' });
  const otherRevision = store.getPage(other.id)!.revision;
  const elsewhere = await executeWorkspaceTool(store, 'create_page', { title: '随手记', parent_id: other.id }, ctx('存成笔记', { allowedTools, capabilityProfile: 'dialogue_notes', defaultParentPageId: parent.id }));
  assert.equal(elsewhere.receipt.status, 'success', elsewhere.receipt.summary);
  assert.equal(store.getPage(String(elsewhere.receipt.pageId))!.parentId, null);
  assert.equal(store.getPage(other.id)!.revision, otherRevision, 'an unrelated page is not modified');
  const editAttempt = await executeWorkspaceTool(
    store,
    'patch_blocks',
    { page_id: parent.id, base_revision: store.getPage(parent.id)!.revision, operations: [{ type: 'insert', block: { type: 'paragraph', content: '不应写入' } }] },
    ctx('改写父页面', { allowedTools, capabilityProfile: 'dialogue_notes' }),
  );
  assert.equal(editAttempt.receipt.status, 'error', 'existing page content edits remain blocked for dialogue_notes');
  assert.equal(BUILT_IN_AGENTS.find((agent) => agent.id === DEEP_CHAT_AGENT_ID)!.name, '自由聊天');
});

// ---------------------------------------------------------------------------
// Orchestrator: regenerate, continuations, prefetch context
// ---------------------------------------------------------------------------

test('regenerate replaces the reply, reuses the user message and excludes the old reply from history', async (t) => {
  const { store, orchestrator } = orchestratorFixture();
  const bodies: { messages: { role: string; content: string }[] }[] = [];
  const replies = ['第一版回复', '第二版回复'];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return textReply(replies[bodies.length - 1] ?? '再来');
  });
  store.createPage({ title: '工作日志' });
  const first = orchestrator.startRun({ requestId: 'req-first-0001', prompt: '结合今天的日期，帮我写一句工作日志的开场白', modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, timeZone: 'Asia/Shanghai' });
  await orchestrator.processQueue();
  assert.equal(store.getMessage(first.assistantMessageId)?.content, '第一版回复');
  const system = bodies[0].messages[0].content;
  assert.match(system, /当前日期：\d{4}-\d{2}-\d{2} 星期./);
  const userTurn = bodies[0].messages[1].content;
  assert.ok(userTurn.startsWith('结合今天的日期，帮我写一句工作日志的开场白'));
  assert.match(userTurn, /\[当前时间\] \d{4}-\d{2}-\d{2} 星期. \d{2}:\d{2}（Asia\/Shanghai）/);
  assert.match(userTurn, /\[工作区目录\] 共 1 页/);
  assert.ok(userTurn.includes('「工作日志」r1'));

  const regen = orchestrator.startRun({ requestId: 'req-regen-0001', threadId: first.threadId, prompt: '', regenerateOf: first.assistantMessageId, modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  assert.equal(regen.userMessageId, first.userMessageId, 'the existing user message is reused');
  await orchestrator.processQueue();
  assert.deepEqual(bodies[1].messages.map((message) => message.role), ['system', 'user'], 'old reply is not in history');
  const thread = store.getThread(first.threadId)!;
  assert.equal(thread.messages.filter((message) => message.role === 'user').length, 1);
  assert.equal(thread.messages.find((message) => message.id === first.assistantMessageId)?.supersededBy, regen.assistantMessageId);
  assert.equal(store.getMessage(regen.assistantMessageId)?.content, '第二版回复');
  assert.throws(() => orchestrator.startRun({ requestId: 'req-regen-0002', threadId: first.threadId, prompt: '', regenerateOf: first.assistantMessageId, modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } }), /找不到要重新生成的回复|只能重新生成最新一条回复/);
});

test('rootInstruction keeps the original authorization through repeated "继续"', async (t) => {
  const { store, orchestrator } = orchestratorFixture();
  const page = store.createPage({ title: '旧草稿A', blocks: [paragraph('x')] });
  let call = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    call += 1;
    if (call === 3) return toolReply('trash_page', { page_id: page.id, base_revision: page.revision });
    return textReply('好的');
  });
  const scope = { mode: 'workspace' as const, pageIds: [] };
  const a = orchestrator.startRun({ requestId: 'req-root-0001', prompt: '删除《旧草稿A》', modelRef: MODEL, agentId: 'agent-personal', scope });
  await orchestrator.processQueue();
  const b = orchestrator.startRun({ requestId: 'req-root-0002', threadId: a.threadId, prompt: '继续上一项任务，保留已完成的操作。', continuationOf: a.runId, modelRef: MODEL, agentId: 'agent-personal', scope });
  await orchestrator.processQueue();
  const c = orchestrator.startRun({ requestId: 'req-root-0003', threadId: a.threadId, prompt: '继续上一项任务，保留已完成的操作。', continuationOf: b.runId, modelRef: MODEL, agentId: 'agent-personal', scope });
  assert.equal(orchestrator.getRun(c.runId)?.rootInstruction, '删除《旧草稿A》');
  await orchestrator.processQueue();
  const receipts = orchestrator.getRun(c.runId)!.receipts;
  assert.equal(receipts[0]?.status, 'success', receipts[0]?.summary);
  assert.ok(store.getPage(page.id)?.deletedAt);
});

test('a run started from a choice card trashes the page its reply names without a second confirmation (reversible; the button shows the reply)', async (t) => {
  const { store, orchestrator } = orchestratorFixture();
  const page = store.createPage({ title: '待删页面', blocks: [paragraph('x')] });
  let call = 0;
  t.mock.method(globalThis, 'fetch', async () => (++call === 1 ? toolReply('trash_page', { page_id: page.id, base_revision: page.revision }) : textReply('请确认')));
  const started = orchestrator.startRun({ requestId: 'req-choice-001', prompt: '删除《待删页面》', origin: 'choice', modelRef: MODEL, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  await orchestrator.processQueue();
  assert.equal(orchestrator.getRun(started.runId)!.receipts[0].status, 'success');
  assert.ok(store.getPage(page.id)!.deletedAt, 'one tap on the choice button is enough for a reversible trash');
});

test('thread titles cut at the first sentence and never split emoji; receipt notes are compact', () => {
  assert.equal(deriveThreadTitle('帮我写一篇今天的日记，分成早上/下午/晚上三个部分，每部分两三条要点'), '帮我写一篇今天的日记');
  assert.equal(deriveThreadTitle('今天几号？顺便看看天气'), '今天几号');
  assert.equal(deriveThreadTitle('😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀'), '😀'.repeat(20) + '…');
  assert.equal(Array.from(deriveThreadTitle('a'.repeat(40))).length, 21);
  assert.equal(
    buildReceiptNote([{ opId: '1', toolName: 'create_page', status: 'success', summary: '已创建页面', pageId: 'page-x', pageTitle: '日记', revision: 2, workspaceChanged: true }]),
    '\n[已执行] create_page page-x「日记」r2',
  );
  assert.equal(buildReceiptNote([{ opId: '2', toolName: 'get_page', status: 'success', summary: '读取' }]), '');
});

test('default model falls back to the first connected provider when the stored default is empty or unusable', () => {
  const overrides = { anthropic: { apiKey: 'k', models: ['claude-x'] } };
  const env = process.env.OPENCODE_GO_API_KEY;
  const deepseek = process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENCODE_GO_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const picked = pickEffectiveModelRef('', overrides);
    assert.ok(picked, 'some connected model is picked');
    assert.equal(pickEffectiveModelRef('anthropic:claude-x', overrides), 'anthropic:claude-x');
    assert.equal(pickEffectiveModelRef(['gemini:not-configured', 'anthropic:claude-x'], overrides), 'anthropic:claude-x');
    assert.notEqual(pickEffectiveModelRef('openai:gpt-4o', overrides), 'openai:gpt-4o', 'a default without a key is not used');
  } finally {
    if (env !== undefined) process.env.OPENCODE_GO_API_KEY = env;
    if (deepseek !== undefined) process.env.DEEPSEEK_API_KEY = deepseek;
  }
});

test('new pages keep an empty title instead of the literal 无标题', () => {
  const store = new WorkspaceStore();
  assert.equal(store.createPage({ title: '' }).title, '');
  assert.equal(store.createPage({}).title, '');
});

test('streaming run checkpoints write exactly the run that changed and no change event', () => {
  const storage = recordingStorage();
  const store = new WorkspaceStore(storage.sql);
  storage.statements.length = 0;
  store.saveRun({ runId: 'run-a', requestId: 'r', threadId: 't', userMessageId: 'u', assistantMessageId: 'm', modelRef: MODEL, state: 'running', seq: 1, text: 'x', receipts: [], startedAt: 'a', updatedAt: 'a' });
  assert.deepEqual(storage.writes('ai_runs').map((entry) => entry.bindings[0]), ['run-a']);
  assert.equal(storage.writes('changes').length, 0, 'no workspace events, so the change log is untouched');
  storage.close();
});

