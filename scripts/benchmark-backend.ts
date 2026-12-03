import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Optional source root lets the exact same fixture run against a previous checkout.
const root = resolve(process.argv[2] || '.');
const { WorkspaceStore } = await import(pathToFileURL(root + '/server/db/store.ts').href);
const { createSeedDatabase } = await import(pathToFileURL(root + '/server/db/seed.ts').href);
const { DurableWorkspacePersistence } = await import(pathToFileURL(root + '/worker/persistence.ts').href);
const now = '2026-12-03T00:00:00Z';
const data = createSeedDatabase();
data.pages = []; data.blocks = []; data.revisions = []; data.threads = []; data.messages = []; data.recent = [];
for (let p = 0; p < 1000; p++) {
  data.pages.push({ id: `p${p}`, parentId: null, title: `测试页面${p}`, orderKey: p, revision: 1, icon: null, coverKey: null, favorite: false, deletedAt: null, createdAt: now, updatedAt: now });
  for (let b = 0; b < 10; b++) data.blocks.push({ id: `b${p}-${b}`, pageId: `p${p}`, parentBlockId: null, type: 'paragraph', content: `用于检索基准的正文 ${p}:${b}`, props: {}, orderKey: (b + 1) * 1000, updatedAt: now });
}
const db = new DatabaseSync(':memory:');
const storage = {
  sql: { exec: (query: string, ...bindings: never[]) => db.prepare(query).all(...bindings) },
  transactionSync: (fn: () => unknown) => { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } },
  get: async (key: string | string[]) => Array.isArray(key) ? new Map() : undefined,
};
const persistence = await DurableWorkspacePersistence.open(storage);
persistence.save(data, new Set(Object.keys(data)));
const store = new WorkspaceStore(persistence);
let started = performance.now();
store.searchWorkspace('没有出现的检索词');
const coldSearchMs = performance.now() - started;
const samples: number[] = [];
for (let i = 0; i < 9; i++) { started = performance.now(); store.searchWorkspace('没有出现的检索词'); samples.push(performance.now() - started); }
samples.sort((a, b) => a - b);
const stringify = JSON.stringify;
let serializedBlocks = 0;
JSON.stringify = ((value: unknown, ...args: unknown[]) => {
  if (value && typeof value === 'object' && 'pageId' in value && 'type' in value && 'orderKey' in value) serializedBlocks++;
  return (stringify as (...args: unknown[]) => string)(value, ...args);
}) as typeof JSON.stringify;
started = performance.now();
try { store.applyPageOps('p0', { baseRevision: 1, opId: 'benchmark-edit', operations: [{ type: 'update', blockId: 'b0-0', content: '只修改这个块' }] }); }
finally { JSON.stringify = stringify; }
console.log(JSON.stringify({ pages: 1000, blocks: 10000, coldSearchMs, warmSearchMedianMs: samples[4], editOneBlockMs: performance.now() - started, serializedBlocks }));
db.close();
