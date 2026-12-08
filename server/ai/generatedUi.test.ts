import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { applyUiAction } from './uiActions';
import { runAgentTurn } from './providers';
import { executeWorkspaceTool } from './tools';
import type { UiSpec } from '../../src/lib/generatedUi';
const plan: UiSpec = { v: 1, id: 'plan-a', type: 'plan', title: '阅读计划', items: [{ id: 't1', text: '读第一章' }, { id: 't2', text: '整理笔记' }] };
function fixture(spec: UiSpec = plan) {
  const store = new WorkspaceStore();
  const thread = store.createThread({ title: 't', modelRef: 'openai_compatible:fixture', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  const msg = store.addMessage({ threadId: thread.id, role: 'assistant', status: 'complete', content: '```mynotion-ui\n' + JSON.stringify(spec) + '\n```' });
  store.saveRun({ runId: 'run-ui', requestId: 'r', threadId: thread.id, userMessageId: 'u', assistantMessageId: msg.id, modelRef: thread.modelRef, state: 'completed', seq: 1, text: msg.content, receipts: [], startedAt: msg.createdAt, updatedAt: msg.createdAt });
  return { store, thread, msg, input: { messageId: msg.id, cardId: spec.id } };
}
test('edited plan saves real todo blocks once, persists receipts to run hydration, and has idempotent undo', async () => {
  const { store, input, msg } = fixture();
  const items = [{ id: 't1', text: '修改后的第一章', date: '2026-12-08' }];
  const [receipt, concurrent] = await Promise.all([applyUiAction(store, { ...input, items }), applyUiAction(store, { ...input, items })]);
  assert.equal(concurrent.opId, receipt.opId);
  assert.deepEqual(receipt.uiState?.items, items);
  assert.equal(receipt.status, 'success'); assert.equal(receipt.reversible, true);
  const page = store.getPage(receipt.pageId!)!;
  assert.equal(page.blocks.length, 1); assert.equal(page.blocks[0].type, 'todo');
  assert.equal(page.blocks[0].content, '2026-12-08 · 修改后的第一章');
  assert.equal(page.blocks[0].props.checked, false);
  assert.equal((await applyUiAction(store, { ...input, items })).opId, receipt.opId);
  assert.equal(store.listActivePages().length, 1);
  assert.equal(store.getMessage(msg.id)!.toolReceipts![0].uiCardId, 'plan-a');
  assert.equal(store.listRuns()[0].receipts[0].opId, receipt.opId);
  const undone = await applyUiAction(store, { ...input, undo: true });
  assert.equal(undone.status, 'cancelled'); assert.ok(store.getPage(page.id)!.deletedAt);
  assert.equal((await applyUiAction(store, { ...input, undo: true })).opId, undone.opId);
  assert.equal((await applyUiAction(store, { ...input, items })).status, 'cancelled');
});
test('UI writes reject invalid fields, partial/superseded replies and active runs', async () => {
  const { store, input, msg } = fixture();
  for (const items of [[{ id: 'foreign', text: 'x' }], [{ id: 't1', text: 'x', date: '2026-02-30' }], [{ id: 't1', text: '' }], []]) await assert.rejects(applyUiAction(store, { ...input, items }));
  await assert.rejects(applyUiAction(store, { ...input, cardId: 'unknown', items: plan.type === 'plan' ? plan.items : [] }));
  store.updateMessage(msg.id, { status: 'streaming' });
  await assert.rejects(applyUiAction(store, input), /等待/);
  store.updateMessage(msg.id, { status: 'complete', supersededBy: 'next' });
  await assert.rejects(applyUiAction(store, input), /等待/);
  store.updateMessage(msg.id, { supersededBy: undefined });
  store.saveRun({ ...store.listRuns()[0], state: 'running' });
  await assert.rejects(applyUiAction(store, input), /等待/);
  assert.equal(store.listActivePages().length, 0);
});
test('page collections constrain selections and use atomic revision checks and reversible grouping', async () => {
  const { store, msg, input } = fixture();
  const a = store.createPage({ title: '甲' }); const b = store.createPage({ title: '乙' }); const parent = store.createPage({ title: '收纳' });
  const spec: UiSpec = { v: 1, id: input.cardId, title: '整理页面', type: 'pages', pageIds: [a.id, b.id] };
  store.updateMessage(msg.id, { content: '```mynotion-ui\n' + JSON.stringify(spec) + '\n```' });
  const args = { ...input, pageIds: [a.id, b.id], parentId: parent.id, revisions: { [a.id]: a.revision, [b.id]: b.revision } };
  await assert.rejects(applyUiAction(store, { ...args, pageIds: [parent.id] }), /集合/);
  await assert.rejects(applyUiAction(store, { ...args, revisions: { ...args.revisions, [b.id]: 0 } }));
  assert.equal(store.getPage(a.id)!.parentId, null);
  const moved = await applyUiAction(store, args); assert.equal(moved.reversible, true);
  assert.equal(store.getPage(a.id)!.parentId, parent.id); assert.equal(store.getPage(b.id)!.parentId, parent.id);
  await applyUiAction(store, { ...input, undo: true });
  assert.equal(store.getPage(a.id)!.parentId, null); assert.equal(store.getPage(b.id)!.parentId, null);
});
test('group undo reverses dependent parent changes and refuses later edits atomically', async () => {
  const store = new WorkspaceStore();
  const b = store.createPage({ title: '乙' }); const a = store.createPage({ title: '甲', parentId: b.id });
  const context = { runId: 'r', toolCallId: 'c', userInstruction: '移动', source: 'user' as const };
  const moved = await executeWorkspaceTool(store, 'reorganize_pages', { moves: [{ page_id: a.id, parent_id: null, base_revision: a.revision }, { page_id: b.id, parent_id: a.id, base_revision: store.getPage(b.id)!.revision }] }, context);
  assert.equal(moved.receipt.status, 'success', moved.receipt.summary);
  const undo = await executeWorkspaceTool(store, 'undo_operation', { operation_id: moved.receipt.opId }, { ...context, toolCallId: 'undo' });
  assert.equal(undo.receipt.status, 'success'); assert.equal(store.getPage(a.id)!.parentId, b.id); assert.equal(store.getPage(b.id)!.parentId, null);
  const second = await executeWorkspaceTool(store, 'reorganize_pages', { moves: [{ page_id: a.id, parent_id: null, base_revision: store.getPage(a.id)!.revision }, { page_id: b.id, parent_id: a.id, base_revision: store.getPage(b.id)!.revision }] }, { ...context, toolCallId: 'c2' });
  store.updatePageMetadata(a.id, { title: '后续修改' });
  const denied = await executeWorkspaceTool(store, 'undo_operation', { operation_id: second.receipt.opId }, { ...context, toolCallId: 'undo2' });
  assert.equal(denied.receipt.status, 'error'); assert.equal(store.getPage(b.id)!.parentId, a.id);
});
test('comparison save produces native heading and list blocks without a model request', async () => {
  const { store, input } = fixture({ v: 1, id: 'compare', type: 'comparison', title: '两种方案', columns: [{ title: '甲', points: ['更快'] }, { title: '乙', points: ['更省'] }] });
  const original = globalThis.fetch; let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('must not call model'); };
  try {
    const receipt = await applyUiAction(store, input);
    assert.deepEqual(store.getPage(receipt.pageId!)!.blocks.map(b => b.type), ['heading_3', 'bullet_list', 'heading_3', 'bullet_list']);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = original; }
});
test('confirmation or choice cards finish in one provider round and duplicate tool calls do not duplicate the card', async () => {
  for (const name of ['batch_trash_pages', 'ask_user_choices']) {
    const { store, thread } = fixture(); const page = store.createPage({ title: '甲' });
    const args = name === 'batch_trash_pages' ? { targets: [{ page_id: page.id, base_revision: page.revision }] } : { question: '选哪一页？', options: [{ label: '甲', reply: '选择甲' }, { label: '乙', reply: '选择乙' }] };
    const original = globalThis.fetch; let requests = 0;
    globalThis.fetch = async () => { requests++; return new Response('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [0, 1].map(index => ({ index, id: 'c' + index, function: { name, arguments: JSON.stringify(args) } })) } }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }); };
    try {
      const result = await runAgentTurn({ store, runId: 'turn-' + name, threadId: thread.id, modelRef: 'openai_compatible:fixture', overrides: { openai_compatible: { endpoint: 'https://fixture.example/v1', apiKey: 'fixture' } }, history: [{ role: 'user', content: '删除所有笔记' }], userInstruction: '删除所有笔记', systemInstruction: 'test', scope: { mode: 'workspace', pageIds: [] }, signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } });
      assert.equal(requests, 1, name); assert.equal(result.receipts.length, 1, name);
      assert.equal(store.getPage(page.id)!.deletedAt, null);
      assert.ok(result.receipts[0].status === 'pending_confirmation' || result.receipts[0].choices?.options.length);
    } finally { globalThis.fetch = original; }
  }
});

test('explicit batches and rewrites execute without repeat confirmation while ambiguous batches ask once; a choice-card run executes reversible trash directly', async () => {
  const store = new WorkspaceStore();
  const pages = ['甲页', '乙页', '丙页', '丁页'].map(title => store.createPage({ title }));
  const choicePages = ['戊页', '己页', '庚页', '辛页'].map(title => store.createPage({ title }));
  const result = await executeWorkspaceTool(store, 'batch_trash_pages', { targets: choicePages.map(p => ({ page_id: p.id, base_revision: p.revision })) }, { runId: 'batch-direct', toolCallId: 'c', userInstruction: '删除戊页、己页、庚页、辛页', forceConfirm: true });
  assert.equal(result.receipt.status, 'success', 'forceConfirm (run started from a choice card) does not ask again for reversible trash; the button shows the text it sends');
  assert.equal(result.receipt.reversible, true);
  const direct = await executeWorkspaceTool(store, 'batch_trash_pages', { targets: pages.map(p => ({ page_id: p.id, base_revision: p.revision })) }, { runId: 'batch-direct-2', toolCallId: 'c', userInstruction: '删除甲页、乙页、丙页、丁页' });
  assert.equal(direct.receipt.status, 'success'); assert.equal(direct.receipt.reversible, true);
  const page = store.createPage({ title: '文章', blocks: Array.from({ length: 6 }, (_, i) => ({ type: 'paragraph' as const, content: '第' + i + '段内容', parentBlockId: null, props: {} })) });
  const rewrite = await executeWorkspaceTool(store, 'patch_blocks', { page_id: page.id, base_revision: page.revision, operations: [...page.blocks.map(b => ({ type: 'delete', block_id: b.id })), { type: 'insert', blocks: [{ type: 'paragraph', content: '简洁的新稿' }] }] }, { runId: 'rewrite-direct', toolCallId: 'c', userInstruction: '把文章重写成简洁的新稿' });
  assert.equal(rewrite.receipt.status, 'success', rewrite.receipt.summary);
  const unclear = store.createPage({ title: '未选页面' }); const selected = store.createPage({ title: '当前页面' });
  const ambiguous = await executeWorkspaceTool(store, 'batch_trash_pages', { targets: [unclear, selected].map(p => ({ page_id: p.id, base_revision: p.revision })) }, { runId: 'batch-ambiguous', toolCallId: 'c', userInstruction: '删除当前页面', scope: { mode: 'page', pageIds: [selected.id] } });
  assert.equal(ambiguous.receipt.status, 'pending_confirmation'); assert.equal(store.getPage(unclear.id)!.deletedAt, null);
});
