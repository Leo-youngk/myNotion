import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBlockOperations,
  blocksToMarkdown,
  groupThreadsByDate,
  normalizeSearchText,
  parseMarkdownToBlocks,
  splitHighlightSegments,
  validateSafeExternalUrl,
  wouldCreateCycle,
} from './workspaceLogic';
import { RevisionConflictError, WorkspaceStore } from '../../server/db/store';
import { executeWorkspaceTool } from '../../server/ai/tools';
import type { Block, ChatThread } from '../types/workspace';

test('wouldCreateCycle blocks self-parenting and deep ancestor cycles', () => {
  const pages = [
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'b' },
    { id: 'd', parentId: null },
  ];
  assert.equal(wouldCreateCycle(pages, 'a', 'a'), true);
  assert.equal(wouldCreateCycle(pages, 'a', 'c'), true);
  assert.equal(wouldCreateCycle(pages, 'b', 'c'), true);
  assert.equal(wouldCreateCycle(pages, 'c', 'd'), false);
  assert.equal(wouldCreateCycle(pages, 'c', null), false);
});

test('Chinese simplified/traditional search normalization and safe highlighting', () => {
  assert.equal(normalizeSearchText('讀書筆記總索引'), normalizeSearchText('读书笔记总索引'));
  const segs = splitHighlightSegments('人生大约只有四千个星期，时间有限。', '時間');
  assert.equal(segs.some((s) => s.match && s.text === '时间'), true);

  // Unicode ellipsis '…' must stay 1:1 in index mapping so highlights never shift by +2 chars
  const ellipsisSegs = splitHighlightSegments('…注意力管理优先于时间管理', '时间');
  assert.deepEqual(
    ellipsisSegs.filter((s) => s.match).map((s) => s.text),
    ['时间']
  );
});

test('applyBlockOperations handles insert, update, reorder, and delete deterministically', () => {
  let seq = 1;
  const gen = () => `b-${seq++}`;
  const base: Block[] = [
    { id: 'b1', pageId: 'p1', parentBlockId: null, orderKey: 1000, type: 'heading_1', content: 'Title', props: {}, updatedAt: 't0' },
    { id: 'b2', pageId: 'p1', parentBlockId: null, orderKey: 2000, type: 'paragraph', content: 'Hello', props: {}, updatedAt: 't0' },
  ];

  const after = applyBlockOperations(
    base,
    'p1',
    [
      { type: 'insert', afterBlockId: 'b1', block: { id: 'b3', parentBlockId: null, type: 'todo', content: 'Task', props: { checked: false } } },
      { type: 'update', blockId: 'b2', content: 'Updated Hello' },
      { type: 'reorder', blockIds: ['b1', 'b2', 'b3'] },
      { type: 'delete', blockId: 'b3' },
    ],
    't1',
    gen
  );

  assert.equal(after.length, 2);
  assert.equal(after[0].id, 'b1');
  assert.equal(after[1].content, 'Updated Hello');
});

test('groupThreadsByDate groups pinned, today, last week, and month buckets cleanly', () => {
  const now = new Date('2026-12-02T12:00:00+08:00');
  const make = (id: string, updatedAt: string, pinned = false): ChatThread => ({
    id,
    title: id,
    modelRef: 'gemini:gemini-4-hydrogen',
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
    pinned,
    draft: '',
    state: 'idle',
    linkedPageId: null,
    createdAt: updatedAt,
    updatedAt,
  });

  const groups = groupThreadsByDate(
    [
      make('t-pin', '2026-11-01T10:00:00+08:00', true),
      make('t-today', '2026-12-02T09:00:00+08:00'),
      make('t-nov', '2026-11-12T10:00:00+08:00'),
    ],
    now
  );

  assert.equal(groups[0].label, '置顶');
  assert.equal(groups[1].label, '今天');
  assert.equal(groups[2].label, '十一月 2026');
});

test('parseMarkdownToBlocks sanitizes scripts and round-trips cleanly', () => {
  let i = 1;
  const parsed = parseMarkdownToBlocks(
    '# 测试文档\n\n<script>alert(1)</script>\n## 小节\n- [x] 完成任务\n> 引用文字',
    () => `m-${i++}`
  );
  assert.equal(parsed.title, '测试文档');
  assert.equal(parsed.blocks.some((b) => b.content.includes('<script>')), false);
  assert.equal(parsed.blocks.some((b) => b.type === 'todo' && b.props.checked === true), true);

  const md = blocksToMarkdown(
    parsed.title,
    parsed.blocks.map((b, idx) => ({ ...b, pageId: 'p', orderKey: (idx + 1) * 1000, updatedAt: '' }))
  );
  assert.ok(md.includes('# 测试文档'));
  assert.ok(md.includes('- [x] 完成任务'));
});

test('validateSafeExternalUrl blocks private/loopback/metadata addresses and allows public HTTPS', () => {
  assert.equal(validateSafeExternalUrl('https://api.openai.com/v1').ok, true);
  assert.equal(validateSafeExternalUrl('http://127.0.0.1:8080/v1').ok, false);
  assert.equal(validateSafeExternalUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateSafeExternalUrl('http://192.168.1.5/v1').ok, false);
  assert.equal(validateSafeExternalUrl('http://localhost:3000').ok, false);
  assert.equal(validateSafeExternalUrl('file:///etc/passwd').ok, false);
});

test('WorkspaceStore enforces revision locking, op_id dedupe, trash/restore, and direct user authorization', async () => {
  const store = new WorkspaceStore(null); // in-memory test store
  const created = store.createPage({ title: '测试页', opId: 'op-create-1' });
  const deduped = store.createPage({ title: '重复页', opId: 'op-create-1' });
  assert.equal(created.id, deduped.id);
  assert.equal(created.revision, 1);

  const res = store.applyPageOps(created.id, {
    baseRevision: 1,
    operations: [{ type: 'insert', block: { parentBlockId: null, type: 'paragraph', content: '新内容', props: {} } }],
    opId: 'op-patch-1',
  });
  assert.equal(res.page.revision, 2);

  // Outdated baseRevision throws RevisionConflictError
  assert.throws(() => {
    store.applyPageOps(created.id, {
      baseRevision: 1,
      operations: [{ type: 'insert', block: { parentBlockId: null, type: 'paragraph', content: '冲突', props: {} } }],
    });
  }, RevisionConflictError);

  const unauthorized = await executeWorkspaceTool(store, 'trash_page', { page_id: created.id, base_revision: 2 }, {
    runId: 'run-test', toolCallId: 'unsupported', userInstruction: '总结测试页',
  });
  assert.equal(unauthorized.receipt.status, 'error');
  assert.equal(store.getPage(created.id)?.deletedAt, null);

  const authorized = await executeWorkspaceTool(store, 'trash_page', { page_id: created.id, base_revision: 2 }, {
    runId: 'run-test', toolCallId: 'authorized', userInstruction: '删除测试页',
  });
  assert.equal(authorized.receipt.status, 'success');
  assert.notEqual(store.getPage(created.id)?.deletedAt, null);

  store.restorePage(created.id);
  assert.equal(store.getPage(created.id)?.deletedAt, null);

  // Search finds simplified/traditional matches
  const found = store.searchWorkspace('测试页', ['page', 'thread']);
  assert.ok(found.contentMatches.length > 0 || found.titleMatches.length > 0);
});
