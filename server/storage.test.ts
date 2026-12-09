/**
 * Invariants of the v2 storage layer: lossless v1 migration (resumable, interruption-safe, rollback snapshot kept),
 * bounded per-request reads, minimal writes, search equivalence and history retention.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, options, unicodeText } from '../tests/property';
import { WorkspaceStore, planPositions } from './db/store';
import { ensureSchema, migrateLegacyRecords, storageState } from './db/schema';
import { memorySql } from './db/sql';
import { recordingStorage, writeLegacyRecords } from './db/testing';
import type { WorkspaceDatabase } from './db/seed';
import { extractBlockPlainText, extractSnippet, normalizeSearchText } from '../src/lib/workspaceLogic';
import type { Block, SearchResultItem } from '../src/types/workspace';

const paragraph = (content: string) => ({ type: 'paragraph' as const, content, parentBlockId: null, props: {} });
const scope = { mode: 'workspace' as const, pageIds: [] };

/** Canonical JSON: key order and undefined members do not matter to any reader. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => [key, canonical((value as Record<string, unknown>)[key])])) : value;
const byId = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => a.id.localeCompare(b.id));

/** Everything a v1 workspace held, including the fields backups exclude (runs, tool operations, applied ops). */
function fullDatabase(store: WorkspaceStore): WorkspaceDatabase {
  const data = store.exportWorkspace().data;
  return {
    ...data,
    aiRuns: store.listRuns().map((run) => structuredClone(run)),
    toolOperations: Object.fromEntries(store.listToolOperations().map((op, index) => ['op-' + index, op])),
    appliedOps: { 'save-1': { pageId: data.pages[0]?.id ?? 'p', revision: 2, createdAt: '2026-12-01T00:00:00.000Z', fingerprint: 'f' } },
    providerVault: { openai: 'sealed-secret' },
    pendingBlobDeletes: ['blob-a'],
    workspaceEvents: [],
  };
}

function buildWorkspace(texts: string[]): WorkspaceStore {
  const store = new WorkspaceStore();
  store.setTheme('dark');
  const parent = store.createPage({ title: texts[0] ?? '父页面', icon: 'symbol:planet', blocks: texts.map(paragraph) });
  const child = store.createPage({ title: '子页面', parentId: parent.id, blocks: [paragraph(`[[${parent.id}|父页面]] 引用`)] });
  store.applyPageOps(child.id, { operations: [{ type: 'insert', block: { ...paragraph('第二段'), props: { checked: true } } }] });
  store.updatePageMetadata(parent.id, { favorite: true });
  const thread = store.createThread({ title: '对话', modelRef: 'x:y', agentId: 'agent-personal', scope });
  for (const text of texts) store.addMessage({ threadId: thread.id, role: 'user', content: text, status: 'complete' });
  store.addMessage({ threadId: thread.id, role: 'assistant', content: '😀'.repeat(400_000), status: 'complete' }); // > one v1 chunk and one overflow part
  store.updateThread(thread.id, { contextCheckpoint: { version: 1, throughMessageId: 'm', sourceFingerprint: 'f', sourceCount: 1, summary: '摘要', modelRef: 'x:y', generatedAt: '2026-12-01T00:00:00Z' } });
  store.saveRun({ runId: 'run-1', requestId: 'r1', threadId: thread.id, userMessageId: 'u', assistantMessageId: 'a', modelRef: 'x:y', state: 'completed', seq: 3, text: '完成', receipts: [], startedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
  store.recordToolOperation('tool-1', { id: 'tool-1', taskId: 'run-1', toolName: 'create_page', fingerprint: 'fp', executedAt: '2026-12-01T00:00:00Z', receipt: { opId: 'tool-1', toolName: 'create_page', status: 'success', summary: 'ok' } } as never);
  store.saveAttachmentRecord({ id: 'att-1', hash: 'h', fileName: '书.txt', mimeType: 'text/plain', size: 3, url: '/api/attachments/att-1', storagePath: 's', createdAt: '2026-12-01T00:00:00Z', parseStatus: 'ready', extractedText: '书的全文'.repeat(10) });
  store.upsertAgent({ name: '自定义', icon: '✦', description: 'd', instructions: 'i', defaultScope: 'workspace' });
  return store;
}

function assertSameWorkspace(actual: WorkspaceDatabase, expected: WorkspaceDatabase) {
  for (const field of ['pages', 'blocks', 'revisions', 'threads', 'messages', 'attachments'] as const) {
    assert.deepEqual(canonical(byId(actual[field] as { id: string }[])), canonical(byId(expected[field] as { id: string }[])), field);
  }
  assert.deepEqual(actual.agents.map((agent) => agent.id), expected.agents.map((agent) => agent.id), 'agent order is preserved');
  assert.deepEqual(canonical(actual.agents), canonical(expected.agents));
  for (const field of ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'recent'] as const) assert.deepEqual(canonical(actual[field]), canonical(expected[field]), field);
}

test('v1 workspace_records migrate losslessly, in resumable batches, leaving the v1 rows as a rollback snapshot', async () => {
  await fc.assert(fc.asyncProperty(fc.array(unicodeText, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 9 }), async (texts, batchRows) => {
    const source = buildWorkspace(texts);
    const original = fullDatabase(source);
    const sql = memorySql();
    writeLegacyRecords(sql, original);
    const legacyRows = sql.all('SELECT * FROM workspace_records ORDER BY field, entity, part');
    const store = (() => {
      // Interrupt after every batch: each slice commits and the next call resumes from the stored cursor.
      ensureSchema(sql);
      let slices = 0;
      while (!migrateLegacyRecords(sql, Number.POSITIVE_INFINITY, batchRows, 1)) slices++;
      assert.ok(slices > 0);
      return new WorkspaceStore(sql);
    })();
    assert.equal(storageState(sql), 'ready');
    assertSameWorkspace(store.exportWorkspace().data, original);
    assert.deepEqual(store.listRuns().map((run) => run.runId), ['run-1']);
    assert.equal(store.getToolOperation('op-0')?.taskId, 'run-1');
    assert.deepEqual(store.getProviderVault(), { openai: 'sealed-secret' });
    assert.deepEqual(store.pendingBlobDeletes(), ['blob-a']);
    assert.equal(store.getAttachment('att-1')?.extractedText, '书的全文'.repeat(10));
    assert.deepEqual(sql.all('SELECT * FROM workspace_records ORDER BY field, entity, part'), legacyRows, 'v1 rows stay untouched for rollback');
    // Re-opening never migrates twice or seeds over the data.
    assertSameWorkspace(new WorkspaceStore(sql).exportWorkspace().data, original);
  }), { ...options, numRuns: Math.min(options.numRuns, 15) });
});

test('a migration batch that fails rolls back alone and the next attempt completes identically', () => {
  const original = fullDatabase(buildWorkspace(['甲', '乙']));
  const storage = recordingStorage();
  writeLegacyRecords(storage.sql, original);
  let failures = 0;
  storage.fail((query) => /^INSERT INTO messages/.test(query) && failures++ === 0);
  assert.throws(() => new WorkspaceStore(storage.sql));
  storage.fail(null);
  const store = new WorkspaceStore(storage.sql);
  assertSameWorkspace(store.exportWorkspace().data, original);
  storage.close();
});

test('the event cursor continues across migration so polling clients are not reset', () => {
  const source = new WorkspaceStore();
  source.createPage({ title: 'a' });
  source.createPage({ title: 'b' });
  const cursor = source.eventCursor();
  const original = { ...fullDatabase(source), eventCursor: cursor, workspaceEvents: source.eventsSince(0).events };
  const sql = memorySql();
  writeLegacyRecords(sql, original);
  const store = new WorkspaceStore(sql);
  assert.equal(store.eventCursor(), cursor);
  assert.deepEqual(store.eventsSince(cursor), { cursor, reset: false, events: [], workspaceEpoch: '0' });
  const page = store.createPage({ title: 'after migration' });
  const next = store.eventsSince(cursor);
  assert.equal(next.reset, false);
  assert.ok(next.events.some((event) => event.type === 'page.created' && event.entityId === page.id));
  assert.equal(store.eventsSince(cursor - 1).reset, false, 'migrated events keep older cursors valid');
});

test('a question always precedes its answer, across restarts and the v1 migration', () => {
  // v1 listed messages with equal timestamps by id after every restart: "msg-assistant-…" < "msg-user-…".
  const storage = recordingStorage();
  const store = new WorkspaceStore(storage.sql);
  const thread = store.createThread({ title: 't', modelRef: 'x:y', agentId: 'agent-personal', scope });
  for (let i = 0; i < 20; i++) {
    store.addMessage({ id: 'msg-user-req' + i, threadId: thread.id, role: 'user', content: 'q' + i, status: 'complete' });
    store.addMessage({ id: 'msg-assistant-req' + i, threadId: thread.id, role: 'assistant', content: 'a' + i, status: 'complete' });
  }
  const restarted = new WorkspaceStore(storage.sql).getThread(thread.id)!.messages;
  assert.equal(restarted.map((m) => m.role[0]).join(''), 'ua'.repeat(20));
  for (let i = 1; i < restarted.length; i++) assert.ok(restarted[i].createdAt > restarted[i - 1].createdAt, 'timestamps strictly increase within a thread');
  storage.close();

  const legacy = fullDatabase(new WorkspaceStore());
  const at = '2026-12-01T08:00:00.000Z';
  legacy.threads = [{ id: 'thread-v1', title: 'v1', modelRef: 'x:y', agentId: 'agent-personal', scope, pinned: false, draft: '', state: 'idle', linkedPageId: null, createdAt: at, updatedAt: at }];
  legacy.messages = [0, 1, 2].flatMap((i) => {
    const createdAt = `2026-12-01T08:0${i}:00.000Z`;
    return [
      { id: 'msg-user-r' + i, threadId: 'thread-v1', role: 'user' as const, content: 'q' + i, status: 'complete' as const, createdAt },
      { id: 'msg-assistant-r' + i, threadId: 'thread-v1', role: 'assistant' as const, content: 'a' + i, status: 'complete' as const, createdAt },
    ];
  });
  const sql = memorySql();
  writeLegacyRecords(sql, legacy);
  assert.deepEqual(new WorkspaceStore(sql).getThread('thread-v1')!.messages.map((m) => m.content), ['q0', 'a0', 'q1', 'a1', 'q2', 'a2']);
});

test('request paths read only the rows they need: no whole-table scans of blocks, messages or history', () => {
  const storage = recordingStorage();
  const store = new WorkspaceStore(storage.sql);
  const pages = Array.from({ length: 30 }, (_, i) => store.createPage({ title: 'p' + i, blocks: [paragraph('a' + i), paragraph('b' + i)] }));
  const thread = store.createThread({ title: 't', modelRef: 'x:y', agentId: 'agent-personal', scope });
  for (let i = 0; i < 10; i++) store.addMessage({ threadId: thread.id, role: 'user', content: 'm' + i, status: 'complete' });
  storage.statements.length = 0;
  const page = store.getPage(pages[3].id)!;
  store.applyPageOps(page.id, { baseRevision: page.revision, opId: 'op', operations: [{ type: 'update', blockId: page.blocks[0].id, content: 'x' }] });
  store.getThread(thread.id);
  const message = store.addMessage({ threadId: thread.id, role: 'assistant', content: 'reply', status: 'streaming' });
  store.updateMessage(message.id, { content: 'reply done', status: 'complete' });
  store.listPageRevisions(page.id);
  store.eventsSince(0);
  const unbounded = storage.statements.filter(({ query }) => /^\s*SELECT/i.test(query) && /\bFROM (blocks|messages|revisions)\b/.test(query)
    && !/WHERE[^]*\b(page_id|thread_id|id)\s*=\s*\?/.test(query));
  assert.deepEqual(unbounded.map((item) => item.query), []);
  storage.close();
});

test('positions: inserted or moved blocks get new positions; blocks already in order never move', () => {
  fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 60 }), { maxLength: 40 }), fc.array(fc.integer({ min: 61, max: 90 }), { maxLength: 6 }), fc.integer(), (ids, inserted, seed) => {
    const previous = new Map(ids.map((id, index) => ['b' + id, (index + 1) * 1024]));
    const order = ids.map((id) => 'b' + id);
    for (const [index, id] of inserted.entries()) if (!order.includes('n' + id)) order.splice(Math.abs(seed + index) % (order.length + 1), 0, 'n' + id);
    const positions = planPositions(previous, order);
    for (let i = 1; i < positions.length; i++) assert.ok(positions[i] > positions[i - 1], 'strictly increasing');
    const rewritten = order.filter((id, index) => previous.get(id) !== positions[index]);
    assert.deepEqual(rewritten.filter((id) => id.startsWith('b')), [], 'existing blocks in order keep their position');
  }), options);
  // A single moved block is the only rewrite.
  const previous = new Map(['a', 'b', 'c', 'd', 'e'].map((id, index) => [id, (index + 1) * 1024]));
  const order = ['a', 'd', 'b', 'c', 'e'];
  const positions = planPositions(previous, order);
  assert.deepEqual(order.filter((id, index) => previous.get(id) !== positions[index]), ['d']);
  // Precision exhaustion renumbers instead of producing duplicates.
  let squeezed = new Map([['x', 1], ['y', 1 + Number.EPSILON]]);
  const crowded = planPositions(squeezed, ['x', 'n', 'y']);
  assert.ok(crowded[0] < crowded[1] && crowded[1] < crowded[2]);
  squeezed = new Map();
});

/** The v1 search algorithm over plain arrays: the oracle the SQL implementation must match. */
function referenceSearch(store: WorkspaceStore, query: string, limit = 30) {
  const normQ = normalizeSearchText(query).trim();
  const titleMatches: SearchResultItem[] = [];
  const contentMatches: SearchResultItem[] = [];
  if (!normQ) return { titleMatches, contentMatches };
  for (const page of store.listActivePages()) {
    if (normalizeSearchText(page.title).includes(normQ)) titleMatches.push({ kind: 'page', id: page.id, title: page.title || '无标题', icon: page.icon, matchedInTitle: true, updatedAt: page.updatedAt });
    const block = store.getPage(page.id)!.blocks.find((b: Block) => { const text = extractBlockPlainText(b); return text && normalizeSearchText(text).includes(normQ); });
    if (block) contentMatches.push({ kind: 'page', id: page.id, title: page.title || '无标题', icon: page.icon, matchedInTitle: false, blockId: block.id, snippet: extractSnippet(extractBlockPlainText(block), query), updatedAt: page.updatedAt });
  }
  for (const thread of store.listThreads()) {
    if (normalizeSearchText(thread.title).includes(normQ)) { titleMatches.push({ kind: 'thread', id: thread.id, title: thread.title, icon: null, matchedInTitle: true, updatedAt: thread.updatedAt }); continue; }
    const message = store.getThread(thread.id)!.messages.find((m) => normalizeSearchText(m.content).includes(normQ));
    if (message) contentMatches.push({ kind: 'thread', id: thread.id, title: thread.title, icon: null, matchedInTitle: false, snippet: extractSnippet(message.content, query), updatedAt: thread.updatedAt });
  }
  titleMatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  contentMatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { titleMatches: titleMatches.slice(0, limit), contentMatches: contentMatches.slice(0, limit) };
}

test('indexed search returns exactly what the full-scan algorithm returns (1-, 2- and 3+-character queries, CJK, case, width)', () => {
  const alphabet = ['知', '识', '識', '管', '理', 'A', 'a', 'Ａ', 'b', ' ', '"', '笔', '記', '记', '😀'];
  const text = fc.array(fc.constantFrom(...alphabet), { maxLength: 12 }).map((chars) => chars.join(''));
  fc.assert(fc.property(fc.array(text, { minLength: 1, maxLength: 8 }), fc.array(text, { maxLength: 6 }), text, fc.array(text, { maxLength: 3 }), (blocks, messages, query, edits) => {
    const store = new WorkspaceStore();
    const pages = blocks.map((content, index) => store.createPage({ title: index % 3 ? 't' + index : content, blocks: [paragraph(content), paragraph(blocks[(index + 1) % blocks.length])] }));
    const thread = store.createThread({ title: '对话', modelRef: 'x:y', agentId: 'agent-personal', scope });
    const sent = messages.map((content) => store.addMessage({ threadId: thread.id, role: 'user', content, status: 'complete' }));
    // Edits, deletions and message rewrites must keep every index in step with the text.
    edits.forEach((content, index) => {
      const page = store.getPage(pages[index % pages.length].id)!;
      store.applyPageOps(page.id, { operations: [{ type: 'update', blockId: page.blocks[0].id, content }] });
      if (sent[index]) store.updateMessage(sent[index].id, { content: content + '续' });
    });
    if (pages.length > 2) { store.trashPage(pages[1].id); store.permanentlyDeletePage(pages[1].id); }
    assert.deepEqual(store.searchWorkspace(query), referenceSearch(store, query));
  }), { ...options, numRuns: Math.min(options.numRuns, 120) });
});

test('two-character CJK queries use the bigram index instead of scanning every block and message', () => {
  const storage = recordingStorage();
  const store = new WorkspaceStore(storage.sql);
  const page = store.createPage({ title: 'p', blocks: [paragraph('今天整理笔记'), paragraph('architecture notes')] });
  const thread = store.createThread({ title: 't', modelRef: 'x:y', agentId: 'agent-personal', scope });
  store.addMessage({ threadId: thread.id, role: 'assistant', content: '笔记已经整理好', status: 'complete' });
  storage.statements.length = 0;
  const result = store.searchWorkspace('笔记');
  assert.equal(result.contentMatches.find((item) => item.kind === 'page')?.id, page.id);
  assert.equal(result.contentMatches.find((item) => item.kind === 'thread')?.id, thread.id);
  const scans = storage.statements.filter(({ query }) => /FROM (blocks|messages) WHERE instr/.test(query));
  assert.deepEqual(scans.map((item) => item.query), [], 'no full scan for a two-character CJK query');
  storage.close();
});

test('a client catching up gets one event per changed entity and source, with current state', () => {
  const store = new WorkspaceStore();
  const cursor = store.eventCursor();
  let page = store.createPage({ title: '草稿' });
  for (let i = 0; i < 30; i++) page = store.applyPageOps(page.id, { baseRevision: page.revision, operations: [{ type: 'update', blockId: page.blocks[0].id, content: 'v' + i }] }).page;
  store.applyPageOps(page.id, { baseRevision: page.revision, actor: 'ai', operations: [{ type: 'update', blockId: page.blocks[0].id, content: 'AI' }] });
  const { events } = store.eventsSince(cursor);
  const pageEvents = events.filter((event) => event.entityId === page.id);
  assert.deepEqual(pageEvents.map((event) => event.source), ['user', 'ai'], 'user and AI changes stay distinguishable');
  assert.ok(pageEvents.every((event) => 'page' in event && event.page.revision === page.revision + 1), 'events carry the current state');
  assert.ok(events.length <= 4, `30 saves collapse into a handful of events, got ${events.length}`);
});

test('history: continuous typing folds into one entry, AI edits and restores stay separate, and AI undo targets survive', () => {
  const store = new WorkspaceStore();
  let page = store.createPage({ title: '日记', blocks: [paragraph('一')] });
  for (let i = 0; i < 60; i++) {
    page = store.applyPageOps(page.id, { baseRevision: page.revision, operations: [{ type: 'update', blockId: page.blocks[0].id, content: '一' + i }] }).page;
  }
  const typed = store.listPageRevisions(page.id);
  assert.ok(typed.length <= 3, `60 autosaves should fold into one entry, got ${typed.length}`);
  assert.equal(typed[0].newRevision, page.revision, 'the latest entry is the current content');
  assert.equal(typed[0].blocksSnapshot[0].content, '一59');
  const beforeAi = page.revision;
  const ai = store.applyPageOps(page.id, { baseRevision: page.revision, actor: 'ai', operations: [{ type: 'update', blockId: page.blocks[0].id, content: 'AI 改写' }] });
  page = store.applyPageOps(page.id, { baseRevision: ai.page.revision, operations: [{ type: 'update', blockId: page.blocks[0].id, content: '用户继续' }] }).page;
  page = store.applyPageOps(page.id, { baseRevision: page.revision, operations: [{ type: 'update', blockId: page.blocks[0].id, content: '用户继续写' }] }).page;
  const revisions = store.listPageRevisions(page.id).map((r) => r.newRevision);
  assert.ok(revisions.includes(beforeAi), 'the pre-AI content is restorable');
  assert.ok(revisions.includes(ai.appliedRevision), 'the AI result is its own entry');
  const restored = store.restorePageRevision(page.id, beforeAi);
  assert.equal(restored.blocks[0].content, '一59');
  page = store.applyPageOps(page.id, { baseRevision: restored.revision, operations: [{ type: 'update', blockId: restored.blocks[0].id, content: '恢复后再写' }] }).page;
  assert.ok(store.listPageRevisions(page.id).some((r) => r.summary === `恢复至版本 r${beforeAi}`), 'typing after a restore never overwrites the restore point');
});

test('history retention never keeps fewer than the 40 latest entries and thins older ones by day and month', () => {
  const storage = recordingStorage();
  const store = new WorkspaceStore(storage.sql);
  const page = store.createPage({ title: '长期', blocks: [paragraph('x')] });
  const day = 86_400_000;
  // Backdate history: 200 checkpoints, three per day over the last ~66 days.
  for (let i = 0; i < 200; i++) {
    const createdAt = new Date(Date.now() - (200 - i) * day / 3).toISOString();
    const revision = { id: 'old-' + i, pageId: page.id, baseRevision: i, newRevision: -1000 + i, title: '长期', blocksSnapshot: [], actor: 'ai' as const, summary: 'AI 编辑内容块', createdAt };
    storage.sql.run('INSERT INTO revisions(id, page_id, new_revision, kind, group_at, created_at, doc) VALUES (?, ?, ?, ?, ?, ?, ?)', revision.id, page.id, revision.newRevision, 'checkpoint', createdAt, createdAt, JSON.stringify(revision));
  }
  const current = store.getPage(page.id)!;
  store.applyPageOps(page.id, { baseRevision: current.revision, actor: 'ai', operations: [{ type: 'update', blockId: current.blocks[0].id, content: 'y' }] });
  const kept = store.listPageRevisions(page.id);
  assert.ok(kept.length >= 40 && kept.length < 120, `kept ${kept.length}`);
  const olderThan30Days = kept.filter((r) => Date.now() - Date.parse(r.createdAt) > 31 * day);
  assert.ok(olderThan30Days.length <= 3, 'older than 30 days: one per month');
  storage.close();
});
