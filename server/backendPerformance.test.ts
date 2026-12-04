import { parseAttachment } from './files/parse';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore, WorkspacePersistenceError } from './db/store';
import { createSeedDatabase } from './db/seed';
import { DurableWorkspacePersistence, type WorkspaceSqlStorage } from '../worker/persistence';
import { AttachmentService } from './files/attachments';
import { SseTransport } from './sseTransport';
import parser from '../worker/parser';
import { AgentOrchestrator } from './ai/orchestrator';
import { ProviderSettings } from './ai/providerSettings';
import { createApiApp } from './app';
import { listProviderModels, setProxiedFetch } from './ai/providers';

function sqliteStorage() {
  const db = new DatabaseSync(':memory:');
  const queries: { query: string; bindings: unknown[] }[] = [];
  let fail = false;
  const storage: WorkspaceSqlStorage = {
    sql: { exec(query, ...bindings) {
      queries.push({ query, bindings });
      if (fail && query.startsWith('INSERT')) throw new Error('injected SQL failure');
      return db.prepare(query).all(...bindings as never[]) as Record<string, unknown>[];
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: (async (key: string | string[]) => Array.isArray(key) ? new Map() : undefined) as WorkspaceSqlStorage['get'],
  };
  return { storage, queries, fail: () => { fail = true; }, close: () => db.close() };
}

test('one-block edits encode only the changed entity, survive reload/reorder/delete, and roll back atomically', async () => {
  const sql = sqliteStorage();
  try {
    const persistence = await DurableWorkspacePersistence.open(sql.storage);
    const store = new WorkspaceStore(persistence);
    const pages = Array.from({ length: 20 }, (_, p) => store.createPage({ title: 'page ' + p,
      blocks: Array.from({ length: 10 }, (_, b) => ({ type: 'paragraph' as const, content: `${p}:${b}`, parentBlockId: null, props: {} })) }));
    const page = pages[0];
    const block = page.blocks[0];
    sql.queries.length = 0;
    let encodes = 0;
    const stringify = JSON.stringify;
    JSON.stringify = ((value: unknown, ...args: unknown[]) => {
      if (value && typeof value === 'object' && 'pageId' in value && 'type' in value && 'orderKey' in value) encodes++;
      return (stringify as (...args: unknown[]) => string)(value, ...args);
    }) as typeof JSON.stringify;
    try { store.applyPageOps(page.id, { baseRevision: 1, operations: [{ type: 'update', blockId: block.id, content: 'changed' }] }); }
    finally { JSON.stringify = stringify; }
    assert.equal(encodes, 1, 'unrelated blocks must not be serialized');
    assert.deepEqual(sql.queries.filter((item) => item.query.startsWith('INSERT') && item.bindings[0] === 'blocks').map((item) => item.bindings[1]), [block.id]);
    store.applyPageOps(page.id, { operations: [{ type: 'reorder', blockIds: page.blocks.map((b) => b.id).reverse() }] });
    store.applyPageOps(page.id, { operations: [{ type: 'delete', blockId: block.id }] });
    const reopened = await DurableWorkspacePersistence.open(sql.storage);
    sql.queries.length = 0;
    const reloaded = new WorkspaceStore(reopened);
    assert.ok(!sql.queries.some((item) => item.bindings[0] === 'blocks' || item.bindings[0] === 'revisions' || item.bindings[0] === 'messages'), 'large fields stay lazy at startup');
    assert.deepEqual(reloaded.getPage(page.id), store.getPage(page.id));
    const before = reloaded.getPage(page.id)!;
    const cursor = reloaded.eventsSince(0).cursor;
    sql.fail();
    assert.throws(() => reloaded.applyPageOps(page.id, { operations: [{ type: 'update', blockId: before.blocks[0].id, content: 'must roll back' }] }), WorkspacePersistenceError);
    assert.deepEqual(reloaded.getPage(page.id), before);
    assert.equal(reloaded.eventsSince(0).cursor, cursor);
  } finally { sql.close(); }
});

test('search index invalidates after block/message edits, deletions and database replacement', () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: 'test', blocks: [{ type: 'paragraph', content: '搜索甲', parentBlockId: null, props: {} }] });
  assert.equal(store.searchWorkspace('搜索甲').contentMatches[0]?.id, page.id);
  store.applyPageOps(page.id, { operations: [{ type: 'update', blockId: page.blocks[0].id, content: '搜索乙' }] });
  assert.equal(store.searchWorkspace('搜索甲').contentMatches.length, 0);
  assert.equal(store.searchWorkspace('搜索乙').contentMatches[0]?.id, page.id);
  const thread = store.createThread({ title: 't', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  const msg = store.addMessage({ threadId: thread.id, role: 'user', content: '消息甲', status: 'complete' });
  assert.equal(store.searchWorkspace('消息甲').contentMatches[0]?.id, thread.id);
  store.updateMessage(msg.id, { content: '消息乙' });
  assert.equal(store.searchWorkspace('消息甲').contentMatches.length, 0);
  assert.equal(store.searchWorkspace('消息乙').contentMatches[0]?.id, thread.id);
  store.deleteThread(thread.id);
  assert.equal(store.searchWorkspace('消息乙').contentMatches.length, 0);
  store.replaceDatabase(createSeedDatabase());
  assert.equal(store.searchWorkspace('搜索乙').contentMatches.length, 0);
});

test('cached page responses and ETags follow children/backlinks and bootstrap follows settings', async () => {
  const store = new WorkspaceStore();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const providers = new ProviderSettings(store, () => undefined);
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments);
  const app = createApiApp({ store, blobs, providers, attachments, orchestrator, accessCode: () => undefined, scheduleWork: async () => {} });
  const page = store.createPage({ title: 'parent' });
  const before = await app.request('/api/pages/' + page.id);
  const etag = before.headers.get('ETag')!;
  const originalGet = store.getPage.bind(store);
  let builds = 0;
  store.getPage = (id) => { builds++; return originalGet(id); };
  assert.equal((await app.request('/api/pages/' + page.id, { headers: { 'If-None-Match': etag } })).status, 304);
  await app.request('/api/pages/' + page.id);
  assert.equal(builds, 0, 'cached/304 responses must skip page reconstruction');
  const source = store.createPage({ title: 'backlink', blocks: [{ type: 'paragraph', content: `[[${page.id}|parent]]`, parentBlockId: null, props: {} }] });
  const after = await app.request('/api/pages/' + page.id, { headers: { 'If-None-Match': etag } });
  assert.equal(after.status, 200);
  assert.equal((await after.json() as any).backlinks[0].pageId, source.id);
  assert.ok(after.headers.get('Server-Timing'));
  const first = await (await app.request('/api/bootstrap')).json() as any;
  store.setTheme('dark');
  const second = await (await app.request('/api/bootstrap')).json() as any;
  assert.notEqual(first.theme, second.theme);
});

test('SSE coalesces chunks without losing frames, drains terminal data, and cleans up on cancel', async () => {
  const transport = new SseTransport();
  let cleaned = 0;
  transport.onClose(() => cleaned++);
  const frames = Array.from({ length: 100 }, (_, i) => `id: ${i}\ndata: ${JSON.stringify({ delta: '字' + i })}\n\n`);
  transport.send(frames[0], true);
  for (const frame of frames.slice(1)) transport.send(frame);
  transport.close();
  const reader = transport.stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) { const next = await reader.read(); if (next.done) break; chunks.push(next.value); }
  assert.equal(chunks.map((chunk) => new TextDecoder().decode(chunk)).join(''), frames.join(''));
  assert.ok(chunks.length < frames.length);
  assert.equal(cleaned, 1);
  const slow = new SseTransport();
  slow.onClose(() => cleaned++);
  slow.send('data: pending\n\n');
  await slow.stream.cancel();
  assert.equal(cleaned, 2);
});

test('attachment parsing is injected and waiting runs wake on parser completion without a poll interval', async () => {
  const store = new WorkspaceStore();
  const data = new Map<string, Uint8Array>();
  const blobs = { put: async (key: string, bytes: Uint8Array) => { data.set(key, bytes); }, get: async (key: string) => data.get(key) ?? null, delete: async (key: string) => { data.delete(key); } };
  let finish!: (text: string) => void;
  const service = new AttachmentService(store, blobs, () => new Promise((resolve) => { finish = resolve; }));
  const record = await service.upload('test.txt', 'text/plain', Buffer.from('original').toString('base64'));
  const processing = service.process();
  await Promise.resolve();
  const controller = new AbortController();
  let ready = false;
  const waiting = service.waitForParsed([record.id], controller.signal, 1000).then(() => { ready = true; });
  assert.equal(ready, false);
  finish('parsed');
  await Promise.all([processing, waiting]);
  assert.equal(store.getAttachment(record.id)?.extractedText, 'parsed');
  assert.equal(ready, true);
  const response = await parser.fetch(new Request('https://internal/parse', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '正文' }));
  assert.deepEqual(await response.json(), { text: '正文' });
  assert.equal((await parser.fetch(new Request('https://internal/parse'))).status, 404);
});

test('model discovery shares in-flight requests and invalidates when endpoint credentials change', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setProxiedFetch(async () => {
    calls++;
    await gate;
    return Response.json({ data: [{ id: 'fixture-model' }] });
  });
  try {
    const overrides = { opencode_go: { apiKey: 'local-discovery-fixture', endpoint: 'https://fixture-discovery.test/v1' } };
    const first = listProviderModels('opencode_go', overrides);
    const second = listProviderModels('opencode_go', overrides);
    assert.equal(calls, 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, ['fixture-model']); assert.deepEqual(a, b);
    a.push('client-mutation');
    assert.deepEqual(await listProviderModels('opencode_go', overrides), ['fixture-model']);
    assert.equal(calls, 1);
    await listProviderModels('opencode_go', { opencode_go: { ...overrides.opencode_go, apiKey: 'local-rotated-fixture' } });
    assert.equal(calls, 2);
  } finally { setProxiedFetch(null); }
});
