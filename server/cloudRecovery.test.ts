import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from './db/store';
import { memorySql } from './db/sql';
import { PageMemoryCache } from '../src/lib/workspaceCache';
import { api } from '../src/lib/api';
import { applyWorkspaceEvents } from '../src/lib/workspaceEvents';
import { executeWorkspaceTool } from './ai/tools';
import { buildLedgerContextFrame } from './ai/contextLedger';

const para = (content: string) => ({ type: 'paragraph' as const, content, parentBlockId: null, props: {} });

test('restoring an older backup supersedes every page cache and persists a new workspace epoch across restarts', async () => {
  const sql = memorySql();
  const store = new WorkspaceStore(sql);
  const page = store.createPage({ title: 'backed up', blocks: [para('old text')] });
  const backup = structuredClone(store.exportWorkspace().data);
  store.applyPageOps(page.id, { title: 'later title', operations: [{ type: 'update', blockId: page.blocks[0].id, content: 'later text' }] });
  const current = store.getPage(page.id)!;
  const cache = new PageMemoryCache(); cache.set(current);
  const cursor = store.eventCursor();
  const epoch = store.workspaceEpoch();
  store.replaceDatabase(backup);
  const events = store.eventsSince(cursor);
  const data = { pages: [current], trashedPages: [], threads: [], recent: [], agents: [], providers: [] } as any;
  assert.equal(applyWorkspaceEvents(data, events.events, events.cursor).pages[0].title, 'backed up');
  const getPage = api.getPage;
  api.getPage = async () => store.getPage(page.id)!;
  assert.equal((await cache.fetchFresh(page.id)).blocks[0].content, 'old text');
  api.getPage = getPage;
  assert.notEqual(events.workspaceEpoch, epoch);
  assert.equal(new WorkspaceStore(sql).workspaceEpoch(), events.workspaceEpoch);
});

test('a short block ID delete remains idempotent after the block it named no longer exists', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: 'delete', blocks: [para('keep'), para('remove')] });
  const args = { page_id: page.id, base_revision: page.revision, operations: [{ type: 'delete', blockId: page.blocks[1].id.slice(0, 12) }] };
  const ctx = { runId: 'run-idempotent', toolCallId: 'one-call', userInstruction: '删除第二段' };
  const first = await executeWorkspaceTool(store, 'patch_blocks', args, ctx);
  const revision = store.getPage(page.id)!.revision;
  assert.equal(first.receipt.status, 'success');
  assert.deepEqual(await executeWorkspaceTool(store, 'patch_blocks', args, ctx), first);
  assert.equal(store.getPage(page.id)!.revision, revision);
  const changed = await executeWorkspaceTool(store, 'patch_blocks', { ...args, operations: [] }, ctx);
  assert.equal(changed.receipt.status, 'error', 'true request changes remain rejected');
});

test('every explicit page remains discoverable when the body preload budget only covers five pages', () => {
  const store = new WorkspaceStore();
  const pages = Array.from({ length: 20 }, (_, i) => store.createPage({ title: 'reference ' + i, blocks: [para('text ' + i)] }));
  const ledger = buildLedgerContextFrame({ store, prompt: '比较全部引用文档', scope: { mode: 'page', pageIds: pages.map((p) => p.id) }, priorMessages: [], now: new Date() });
  for (const p of pages) assert.ok(ledger.frame.text.includes(p.id), p.title);
  assert.match(ledger.frame.text, /尚未附带正文/);
  assert.match(ledger.frame.text, /get_pages/);
});
