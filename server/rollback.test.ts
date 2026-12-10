/**
 * Rolling back and forward again never loses work, and a failed transaction never leaves the live store ahead of
 * storage (data review R1-1 ... R1-7). The previous release's writes are simulated exactly as its persistence made
 * them: one DELETE plus INSERT of the entity's rows in `workspace_records`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceStore } from './db/store';
import { ensureSchema, importDatabase, migrateLegacyRecords, storageState, setMeta, SCHEMA_VERSION } from './db/schema';
import { memorySql, nodeSql, type NodeDatabase, type SqlDriver } from './db/sql';
import { recordingStorage, writeLegacyRecords } from './db/testing';
import { openWorkspaceDatabase } from './db/filePersistence';
import { createSeedDatabase, type WorkspaceDatabase } from './db/seed';
import type { Block, Page } from '../src/types/workspace';

const scope = { mode: 'workspace' as const, pageIds: [] };
const at = '2026-12-01T08:00:00.000Z';
const page = (id: string, title: string, revision = 1): Page => ({ id, parentId: null, title, icon: null, coverKey: null, orderKey: 1000, favorite: false, revision, deletedAt: null, createdAt: at, updatedAt: at });
const block = (id: string, pageId: string, content: string, orderKey: number): Block => ({ id, pageId, parentBlockId: null, orderKey, type: 'paragraph', content, props: {}, updatedAt: at });

function legacyWorkspace(): WorkspaceDatabase {
  const db = createSeedDatabase({ welcome: false });
  db.pages = [page('page-a', '页面 A')];
  db.blocks = [block('a1', 'page-a', '第一段', 1000), block('a2', 'page-a', '第二段', 2000)];
  db.eventCursor = 12;
  return db;
}

/** What the previous release's persistence does for one changed entity. */
function legacyWrite(sql: SqlDriver, field: string, entity: string, value: unknown | null) {
  sql.run('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
  if (value !== null) sql.run('INSERT INTO workspace_records VALUES (?, ?, ?, ?, ?)', field, entity, 0, 0, JSON.stringify(value));
}

test('R1-1 work done on a rolled-back release survives rolling forward; work done before the rollback is kept', () => {
  const sql = memorySql();
  writeLegacyRecords(sql, legacyWorkspace());
  let store = new WorkspaceStore(sql); // migrates
  const v2Page = store.createPage({ title: '升级后新建' });
  const before = store.getPage('page-a')!;
  store.applyPageOps('page-a', { baseRevision: before.revision, operations: [{ type: 'update', blockId: 'a1', content: '升级后改的第一段' }] });
  const cursorBeforeRollback = store.eventCursor();

  // Rolled back: the previous release sees the v1 rows and keeps working on them.
  legacyWrite(sql, 'pages', 'page-main', page('page-main', '回滚期间新建'));
  legacyWrite(sql, 'blocks', 'm1', block('m1', 'page-main', '回滚期间写的内容', 1000));
  legacyWrite(sql, 'pages', 'page-a', page('page-a', '页面 A（回滚期间改名）', 2));
  legacyWrite(sql, 'blocks', 'a2', block('a2', 'page-a', '回滚期间改的第二段', 2000));
  legacyWrite(sql, 'theme', '', 'dark');
  legacyWrite(sql, 'eventCursor', '', 15);
  assert.equal(storageState(sql), 'legacy', 'the next start notices the rolled-back writes');

  // Rolled forward.
  store = new WorkspaceStore(sql);
  assert.equal(store.getPage('page-main')?.blocks[0].content, '回滚期间写的内容', 'a page created while rolled back is there');
  const a = store.getPage('page-a')!;
  assert.equal(a.title, '页面 A（回滚期间改名）');
  assert.deepEqual(a.blocks.map((b) => b.content), ['第一段', '回滚期间改的第二段'], 'a page changed while rolled back shows exactly that version');
  assert.ok(store.getPage(v2Page.id), 'pages created before the rollback are kept');
  assert.equal(store.getTheme(), 'dark');
  assert.equal(store.eventsSince(cursorBeforeRollback).reset, true, 'clients reload once instead of replaying a merged history');
  assert.equal(store.eventsSince(15).reset, true);
  assert.equal(storageState(sql), 'ready');
  const again = new WorkspaceStore(sql);
  assert.deepEqual(again.getPage('page-a'), store.getPage('page-a'), 'a further restart changes nothing');
});

test('R1-1 a rollback in the middle of a sliced migration is caught as well', () => {
  const sql = memorySql();
  const db = legacyWorkspace();
  db.pages.push(...Array.from({ length: 30 }, (_, i) => page('page-x' + i, '页面 ' + i)));
  writeLegacyRecords(sql, db);
  ensureSchema(sql);
  assert.equal(migrateLegacyRecords(sql, Number.POSITIVE_INFINITY, 4, 3), false, 'only part of the workspace migrated');
  legacyWrite(sql, 'blocks', 'a1', block('a1', 'page-a', '迁移中途回滚时改的', 1000));
  while (!migrateLegacyRecords(sql, Number.POSITIVE_INFINITY, 4, 3)) { /* resume */ }
  const store = new WorkspaceStore(sql);
  assert.equal(store.getPage('page-a')!.blocks[0].content, '迁移中途回滚时改的');
  assert.equal(store.listActivePages().length, 31);
});

test('R1-2 a transaction that fails part-way leaves the live store equal to storage', () => {
  const cases: [string, (store: WorkspaceStore) => void, RegExp, (store: WorkspaceStore) => unknown][] = [
    ['deleteThread', (s) => { const t = s.listThreads()[0]; s.deleteThread(t.id); }, /^DELETE FROM messages WHERE thread_id/, (s) => s.listThreads().map((t) => t.id)],
    ['permanentlyDeletePage', (s) => { const p = s.listTrashedPages()[0]; s.permanentlyDeletePage(p.id); }, /^DELETE FROM revisions WHERE page_id/, (s) => s.listTrashedPages().map((p) => p.id)],
    ['updateRunReceipt', (s) => s.updateRunReceipt('a1', 'x', { opId: 'x', toolName: 't', status: 'success', summary: 'NEW' } as never), /^INSERT INTO ai_runs/, (s) => s.listRuns()[0].receipts[0].summary],
  ];
  for (const [name, action, failing, observe] of cases) {
    const storage = recordingStorage();
    const store = new WorkspaceStore(storage.sql);
    const thread = store.createThread({ title: 'keep', modelRef: 'x:y', agentId: 'agent-personal', scope });
    store.addMessage({ threadId: thread.id, role: 'user', content: 'hello', status: 'complete' });
    const trashed = store.createPage({ title: 'keep' });
    store.trashPage(trashed.id);
    store.saveRun({ runId: 'run-1', requestId: 'r', threadId: thread.id, userMessageId: 'u', assistantMessageId: 'a1', modelRef: 'x', state: 'completed', seq: 1, text: '', receipts: [{ opId: 'x', toolName: 't', status: 'success', summary: 'old' } as never], startedAt: at, updatedAt: at });
    storage.fail((query) => failing.test(query));
    assert.throws(() => action(store), name);
    storage.fail(null);
    assert.deepEqual(observe(store), observe(new WorkspaceStore(storage.sql)), name);
    storage.close();
  }
});

test('R1-6 a migration slice is bounded by rows and characters, not only by a clock that Workers freeze', () => {
  const sql = memorySql();
  const db = legacyWorkspace();
  db.pages.push(...Array.from({ length: 50 }, (_, i) => page('page-y' + i, '很长的标题'.repeat(200) + i)));
  writeLegacyRecords(sql, db);
  ensureSchema(sql);
  let slices = 0;
  while (!migrateLegacyRecords(sql, Number.POSITIVE_INFINITY, 10, Number.POSITIVE_INFINITY, 10_000)) slices++;
  assert.ok(slices >= 5, `a 10k-character budget slices the work (${slices} slices)`);
  assert.equal(new WorkspaceStore(sql).listActivePages().length, 51);
});

test('R1-3 Node: workspace.json stays in place, and edits a rolled-back release made to it are imported on the next start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mynotion-node-'));
  try {
    const json = path.join(dir, 'workspace.json');
    fs.writeFileSync(json, JSON.stringify(legacyWorkspace()));
    let store = new WorkspaceStore(openWorkspaceDatabase(dir));
    assert.equal(store.getPage('page-a')?.title, '页面 A');
    assert.ok(fs.existsSync(json), 'the previous release can still start from its file');
    assert.equal(store.eventCursor(), 12, 'R1-4: the imported event cursor continues');
    store.createPage({ title: '新版本里的页面' });
    store = new WorkspaceStore(openWorkspaceDatabase(dir));
    assert.ok(store.listActivePages().some((p) => p.title === '新版本里的页面'), 'an unchanged file is not imported again');
    const rolledBack = legacyWorkspace();
    rolledBack.pages[0].title = '回滚期间改了标题';
    fs.writeFileSync(json, JSON.stringify(rolledBack));
    store = new WorkspaceStore(openWorkspaceDatabase(dir));
    assert.equal(store.getPage('page-a')?.title, '回滚期间改了标题');
    assert.ok(fs.readdirSync(dir).some((name) => name.endsWith('.bak')), 'the state before re-importing is saved');
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* sqlite may hold the file on Windows */ } }
});

test('R1-4 importing a workspace keeps its event cursor', () => {
  const sql = memorySql();
  ensureSchema(sql);
  sql.transaction(() => { importDatabase(sql, { ...legacyWorkspace(), eventCursor: 37 }); setMeta(sql, 'schema_version', String(SCHEMA_VERSION)); });
  const store = new WorkspaceStore(sql);
  assert.equal(store.eventCursor(), 37);
  assert.equal(store.eventsSince(37).reset, false);
});

test('R1-7 a BEGIN that fails does not leave later transactions running without BEGIN/COMMIT', () => {
  const executed: string[] = [];
  let failNext = true;
  const db: NodeDatabase = {
    prepare: () => ({ all: () => [], run: () => undefined }),
    exec: (query) => { executed.push(query); if (query === 'BEGIN' && failNext) { failNext = false; throw new Error('database is locked'); } },
  };
  const sql = nodeSql(db);
  assert.throws(() => sql.transaction(() => 1));
  sql.transaction(() => 2);
  assert.deepEqual(executed, ['BEGIN', 'BEGIN', 'COMMIT']);
});
