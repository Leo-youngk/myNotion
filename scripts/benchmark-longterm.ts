/**
 * Long-term workspace benchmark: a deterministic "years of use" workspace driven through the real Hono API
 * and the Durable Object SQLite persistence (node:sqlite stands in for DO SQLite).
 *
 *   node --import tsx scripts/benchmark-longterm.ts [sourceRoot] [--scale=1]
 *
 * The optional source root runs the identical fixture against another checkout (e.g. the baseline), so the
 * numbers compare code, not machines. All timings are server-side wall time on this host; they exclude network,
 * browser rendering and model inference.
 */
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const root = resolve(args.find((arg) => !arg.startsWith('--')) || '.');
const scale = Number(args.find((arg) => arg.startsWith('--scale='))?.slice(8) || 1);
const load = (path: string) => import(pathToFileURL(root + path).href);
const { WorkspaceStore } = await load('/server/db/store.ts');
const { createSeedDatabase } = await load('/server/db/seed.ts');
const { createApiApp } = await load('/server/app.ts');
const { AgentOrchestrator } = await load('/server/ai/orchestrator.ts');
const { ProviderSettings } = await load('/server/ai/providerSettings.ts');
const { AttachmentService } = await load('/server/files/attachments.ts');
const { setProxiedFetch } = await load('/server/ai/providers.ts');

// ---------------------------------------------------------------------------------------------
// Deterministic fixture
// ---------------------------------------------------------------------------------------------
let seed = 20261208;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = <T>(items: T[]) => items[Math.floor(rand() * items.length)];
const words = ['知识', '管理', '阅读', '笔记', '项目', '计划', '复盘', '会议', '想法', '摘要', '长期', '习惯', 'React', 'iPhone', '模型', '上下文', '架构', '数据', '同步', '设计'];
const sentence = (n: number) => Array.from({ length: n }, () => pick(words)).join('');
const iso = (dayOffset: number) => new Date(Date.UTC(2017, 0, 1) + dayOffset * 86_400_000).toISOString();

const PAGES = Math.round(2000 * scale);
const BLOCKS_PER_PAGE = 20;
const REVISED_PAGES = Math.round(400 * scale);
const REVISIONS_PER_PAGE = 40;
const THREADS = Math.round(1200 * scale);
const MESSAGES_PER_THREAD = 24;

function buildFixture() {
  const data = createSeedDatabase() as import('../server/db/seed').WorkspaceDatabase;
  data.pages = []; data.blocks = []; data.revisions = []; data.threads = []; data.messages = []; data.recent = []; data.aiRuns = [];
  for (let p = 0; p < PAGES; p++) {
    const parentId = p > 20 && rand() < 0.6 ? `p${Math.floor(rand() * p)}` : null;
    data.pages.push({ id: `p${p}`, parentId, title: `${sentence(3)} ${p}`, orderKey: p * 1000, revision: 1, icon: rand() < 0.3 ? 'symbol:book-open' : null, coverKey: null, favorite: rand() < 0.02, deletedAt: null, createdAt: iso(p), updatedAt: iso(p + 1) });
    for (let b = 0; b < BLOCKS_PER_PAGE; b++) {
      const link = rand() < 0.05 ? ` [[p${Math.floor(rand() * PAGES)}|引用]]` : '';
      data.blocks.push({ id: `b${p}-${b}`, pageId: `p${p}`, parentBlockId: null, type: b === 0 ? 'heading_2' : pick(['paragraph', 'paragraph', 'bullet_list', 'todo']), content: sentence(12 + Math.floor(rand() * 30)) + link, props: {}, orderKey: (b + 1) * 1000, updatedAt: iso(p + 1) });
    }
  }
  for (let p = 0; p < REVISED_PAGES; p++) {
    const blocks = data.blocks.slice(p * BLOCKS_PER_PAGE, (p + 1) * BLOCKS_PER_PAGE);
    for (let r = 0; r < REVISIONS_PER_PAGE; r++) {
      data.revisions.push({ id: `rev-${p}-${r}`, pageId: `p${p}`, baseRevision: r, newRevision: r + 1, title: data.pages[p].title, blocksSnapshot: blocks.map((block) => ({ ...block, content: block.content + r })), actor: 'user', summary: '编辑页面内容', createdAt: iso(p + r) });
    }
  }
  data.revisions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (let t = 0; t < THREADS; t++) {
    data.threads.push({ id: `t${t}`, title: `${sentence(2)}对话 ${t}`, modelRef: 'openai_compatible:fixture', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, pinned: false, draft: '', state: 'idle', linkedPageId: null, createdAt: iso(t), updatedAt: iso(t + 1) });
    for (let m = 0; m < MESSAGES_PER_THREAD; m++) {
      const user = m % 2 === 0;
      data.messages.push({ id: `m${t}-${m}`, threadId: `t${t}`, role: user ? 'user' : 'assistant', content: user ? sentence(20) : sentence(400 + Math.floor(rand() * 400)), status: 'complete', createdAt: new Date(Date.parse(iso(t)) + m * 60_000).toISOString(),
        ...(user && m === 0 ? { contextFrame: { text: sentence(800), sentAt: iso(t) } } : {}),
        ...(!user ? { usage: { inputTokens: 9000, outputTokens: 700 } } : {}) });
    }
  }
  for (let r = 0; r < 400; r++) {
    const t = THREADS - 1 - r;
    data.aiRuns.push({ runId: `run-${r}`, requestId: `req-${r}`, threadId: `t${t}`, userMessageId: `m${t}-22`, assistantMessageId: `m${t}-23`, modelRef: 'openai_compatible:fixture', state: 'completed', seq: 40, text: sentence(500), receipts: [], startedAt: iso(t), updatedAt: iso(t) });
  }
  return data;
}

// ---------------------------------------------------------------------------------------------
// SQLite stand-in with write accounting
// ---------------------------------------------------------------------------------------------
const sqlite = new DatabaseSync(':memory:');
const io = { reads: 0, writes: 0, rows: 0, writtenBytes: 0 };
const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
const storage = {
  sql: {
    exec(query: string, ...bindings: unknown[]) {
      let statement = statements.get(query);
      if (!statement) { statement = sqlite.prepare(query); statements.set(query, statement); }
      if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(query)) {
        io.writes++;
        for (const value of bindings) if (typeof value === 'string') io.writtenBytes += Buffer.byteLength(value);
        io.rows += Number(statement.run(...(bindings as never[])).changes);
        return [];
      }
      if (/^\s*SELECT/i.test(query)) io.reads++;
      return statement.all(...(bindings as never[])) as Record<string, unknown>[];
    },
  },
  transactionSync<T>(fn: () => T): T {
    sqlite.exec('BEGIN');
    try { const result = fn(); sqlite.exec('COMMIT'); return result; } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  },
  get: async (key: string | string[]) => (Array.isArray(key) ? new Map() : undefined),
};

/** Writes the fixture in the v1 row format (`workspace_records`), exactly as deployed workspaces store it today. */
function seedV1Rows(data: Record<string, unknown>) {
  const ids: Record<string, string> = { pages: 'id', blocks: 'id', revisions: 'id', threads: 'id', messages: 'id', agents: 'id', attachments: 'id', aiRuns: 'runId', workspaceEvents: 'seq' };
  sqlite.exec('CREATE TABLE IF NOT EXISTS workspace_records (field TEXT, entity TEXT, part INTEGER, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (field, entity, part)) WITHOUT ROWID');
  const insert = sqlite.prepare('INSERT INTO workspace_records VALUES (?, ?, ?, ?, ?)');
  const put = (field: string, entity: string, position: number, json: string) => {
    for (let start = 0, part = 0; start < json.length; start += 350_000, part++) insert.run(field, entity, start, position, json.slice(start, start + 350_000));
  };
  sqlite.exec('BEGIN');
  for (const [field, value] of Object.entries(data)) {
    const key = ids[field];
    if (key && Array.isArray(value) && value.length) {
      value.forEach((item: Record<string, unknown>, index) => put(field, String(item[key]), field === 'revisions' ? -Number(item.newRevision) : field === 'workspaceEvents' ? Number(item.seq) : ['agents', 'attachments'].includes(field) ? index : 0, JSON.stringify(item)));
    } else if ((field === 'appliedOps' || field === 'toolOperations') && value && Object.keys(value).length) {
      for (const [entity, item] of Object.entries(value)) put(field, entity, 0, JSON.stringify(item));
    } else put(field, '', 0, JSON.stringify(value ?? null));
  }
  sqlite.exec('COMMIT');
}

const fixtureStarted = performance.now();
seedV1Rows(buildFixture() as unknown as Record<string, unknown>);
const fixtureMs = performance.now() - fixtureStarted;
const storedBytes = Number((sqlite.prepare('SELECT SUM(LENGTH(CAST(value AS BLOB))) AS n FROM workspace_records').get() as { n: number }).n);
global.gc?.();
const heapBefore = process.memoryUsage().heapUsed;

// ---------------------------------------------------------------------------------------------
// Cold start: new DO instance over existing storage
// ---------------------------------------------------------------------------------------------
const results: Record<string, number | string> = {};
const time = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
  const before = { ...io };
  const started = performance.now();
  const value = await fn();
  results[name + 'Ms'] = Number((performance.now() - started).toFixed(2));
  const writes = io.writes - before.writes;
  if (writes) { results[name + 'SqlStatements'] = writes; results[name + 'RowsWritten'] = io.rows - before.rows; results[name + 'WrittenKB'] = Number(((io.writtenBytes - before.writtenBytes) / 1024).toFixed(1)); }
  return value;
};
const median = async (name: string, runs: number, fn: (index: number) => Promise<unknown>) => {
  const samples: number[] = [];
  const before = { ...io };
  for (let i = 0; i < runs; i++) { const started = performance.now(); await fn(i); samples.push(performance.now() - started); }
  samples.sort((a, b) => a - b);
  results[name + 'MedianMs'] = Number(samples[Math.floor(runs / 2)].toFixed(2));
  results[name + 'P95Ms'] = Number(samples[Math.min(runs - 1, Math.floor(runs * 0.95))].toFixed(2));
  const writes = io.writes - before.writes;
  if (writes) { results[name + 'RowsWrittenPerOp'] = Number(((io.rows - before.rows) / runs).toFixed(1)); results[name + 'WrittenKBPerOp'] = Number(((io.writtenBytes - before.writtenBytes) / 1024 / runs).toFixed(1)); }
};

// v2 checkouts keep workspace data in SQLite tables and migrate v1 rows once; v1 checkouts load them into memory.
const sqlModule = existsSync(root + '/server/db/sql.ts') ? await load('/server/db/sql.ts') : null;
const openStore = async () => sqlModule
  ? new WorkspaceStore(sqlModule.durableObjectSql(storage))
  : new WorkspaceStore(await (await load('/worker/persistence.ts')).DurableWorkspacePersistence.open(storage));
if (sqlModule) {
  global.gc?.();
  const heapBeforeMigration = process.memoryUsage().heapUsed;
  await time('oneTimeMigration', openStore);
  global.gc?.();
  results.migrationHeapRetainedMB = Number(((process.memoryUsage().heapUsed - heapBeforeMigration) / 1048576).toFixed(1));
}

const compat = { openai_compatible: { endpoint: 'https://compatible.example.org/v1', apiKey: 'fixture' } };
const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
const { app, store, orchestrator } = await time('coldStart', async () => {
  const store = await openStore();
  const providers = new ProviderSettings(store, () => 'benchmark-secret');
  const attachments = new AttachmentService(store, blobs, async () => '');
  const orchestrator = new AgentOrchestrator(store, () => compat, blobs, attachments);
  const app = createApiApp({ store, orchestrator, providers, attachments, blobs, accessCode: () => undefined, scheduleWork: async () => { await orchestrator.processQueue(); } });
  return { app, store, orchestrator };
});
const headers = { 'Content-Type': 'application/json', 'X-MyNotion-Icons': 'symbol-v1' };
const get = (path: string, extra: Record<string, string> = {}) => app.request(path, { headers: { ...headers, ...extra } });
const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });

const boot = await time('firstBootstrap', async () => { const response = await get('/api/bootstrap'); const text = await response.text(); results.bootstrapKB = Number((text.length / 1024).toFixed(1)); return JSON.parse(text); });
await median('warmBootstrap', 9, async () => (await get('/api/bootstrap')).text());
const cursor = boot.eventCursor;
await median('idleEventsPoll', 21, async () => (await get('/api/workspace/events?after=' + cursor)).text());

const recentPage = `p${PAGES - 1}`;
await time('firstPageOpen', async () => (await get('/api/pages/' + recentPage)).text());
await median('warmPageOpen', 21, async (i) => (await get('/api/pages/p' + (PAGES - 2 - i))).text());

// Autosave: first save after cold start, then steady-state single-block edits on a page with history.
let page = await (await get('/api/pages/p1')).json();
await time('firstSave', async () => {
  const response = await post('/api/pages/p1/ops', { baseRevision: page.revision, opId: 'first-save', operations: [{ type: 'update', blockId: page.blocks[1].id, content: '第一次保存' }] });
  const body = await response.json();
  if (!body.page) throw new Error('first save failed: ' + JSON.stringify(body).slice(0, 300));
  page = body.page;
});
await median('warmSave', 31, async (i) => {
  const response = await post('/api/pages/p1/ops', { baseRevision: page.revision, opId: 'warm-save-' + i, operations: [{ type: 'update', blockId: page.blocks[1].id, content: '连续输入 ' + i }] });
  const body = await response.json();
  if (!body.page) throw new Error('save failed: ' + JSON.stringify(body).slice(0, 200));
  page = body.page;
});

// Enter key: the editor sends the whole page (replace_all) with one new block in the middle.
await median('enterKeySave', 11, async (i) => {
  const blocks = page.blocks.map(({ id, type, content, props, parentBlockId }: Record<string, unknown>) => ({ id, type, content, props, parentBlockId }));
  blocks.splice(5, 0, { id: `enter-${i}`, type: 'paragraph', content: '', props: {}, parentBlockId: null });
  const response = await post('/api/pages/p1/ops', { baseRevision: page.revision, opId: 'enter-' + i, operations: [{ type: 'replace_all', blocks }] });
  const body = await response.json();
  if (!body.page) throw new Error('enter save failed: ' + JSON.stringify(body).slice(0, 200));
  page = body.page;
});
results.historyEntriesForPageAfterSaves = (await (await get('/api/pages/p1/revisions')).json()).revisions.length;

// Revalidating an unrelated, unchanged page after someone edited another page.
const other = await get('/api/pages/p5');
const etag = other.headers.get('ETag') || '';
await post('/api/pages/p1/ops', { baseRevision: page.revision, opId: 'etag-edit', operations: [{ type: 'update', blockId: page.blocks[2].id, content: '另一页的编辑' }] }).then(async (r: Response) => { page = (await r.json()).page; });
const revalidated = await get('/api/pages/p5', { 'If-None-Match': etag });
results.unrelatedPageRevalidation = revalidated.status === 304 ? '304' : String(revalidated.status) + ' (full body)';

// Chat history.
const recentThread = `t${THREADS - 1}`;
await time('firstThreadOpen', async () => (await get('/api/threads/' + recentThread)).text());
await median('warmThreadOpen', 21, async (i) => (await get('/api/threads/t' + (THREADS - 2 - i))).text());

// Search over the whole workspace (pages + chat history).
await time('firstSearch', async () => (await get('/api/search?q=' + encodeURIComponent('不存在的检索词'))).text());
await median('warmSearch', 9, async (i) => (await get('/api/search?q=' + encodeURIComponent('架构' + i))).text());

// One AI turn with a streamed reply (mock provider, 120 deltas), then reads that follow it.
let modelRequests = 0;
setProxiedFetch(null);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  modelRequests++;
  const deltas = Array.from({ length: 120 }, (_, i) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: '回答片段' + i + '，' } }] }) + '\n\n');
  const body = deltas.join('') + 'data: ' + JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 9000, completion_tokens: 600 } }) + '\n\ndata: [DONE]\n\n';
  void init;
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}) as typeof fetch;
try {
  await time('aiTurn', async () => {
    const started = await (await post('/api/ai/runs', { requestId: 'bench-run-1', threadId: recentThread, prompt: '总结一下这段对话', modelRef: 'openai_compatible:fixture', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } })).json();
    if (!started.runId) throw new Error('run failed: ' + JSON.stringify(started).slice(0, 300));
    await orchestrator.processQueue();
    const events = await (await get('/api/ai/runs/' + started.runId + '/events')).text();
    if (!events.includes('回答片段119')) throw new Error('stream incomplete');
  });
} finally { globalThis.fetch = realFetch; }
results.aiModelRequests = modelRequests;
await time('threadOpenAfterAiTurn', async () => (await get('/api/threads/t' + (THREADS - 30))).text());
await time('searchAfterAiTurn', async () => (await get('/api/search?q=' + encodeURIComponent('架构'))).text());

global.gc?.();
results.heapMB = Number(((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(1));
console.log(JSON.stringify({ root, scale, pages: PAGES, blocks: PAGES * BLOCKS_PER_PAGE, revisions: REVISED_PAGES * REVISIONS_PER_PAGE, threads: THREADS, messages: THREADS * MESSAGES_PER_THREAD, storedMB: Number((storedBytes / 1048576).toFixed(1)), fixtureMs: Math.round(fixtureMs), ...results }, null, 2));
void store;
sqlite.close();
