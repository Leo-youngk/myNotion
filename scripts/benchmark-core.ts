import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = resolve(process.argv[2] || '.');
const load = (file: string) => import(pathToFileURL(root + '/' + file).href);
const { WorkspaceStore } = await load('server/db/store.ts');
const { createSeedDatabase } = await load('server/db/seed.ts');
const { StreamingMarkdownBlocks } = await load('src/lib/markdownBlocks.ts');
const db = createSeedDatabase({ welcome: false });
for (let i = 0; i < 1000; i++) {
  db.pages.push({ id: 'p' + i, parentId: null, title: '读书笔记' + i, orderKey: i, revision: 1, icon: null, coverKey: null, favorite: false, deletedAt: null, createdAt: '2026-12-06', updatedAt: '2026-12-06' });
  for (let b = 0; b < 10; b++) db.blocks.push({ id: `b${i}-${b}`, pageId: 'p' + i, parentBlockId: null, type: 'paragraph', content: '可检索的中文正文' + b, props: {}, orderKey: b, updatedAt: '2026-12-06' });
}
const store = new WorkspaceStore({ load: () => db, save() {} });
function measure(run: () => void, n = 80, warm = 10) {
  for (let i = 0; i < warm; i++) run(); const samples: number[] = [];
  for (let i = 0; i < n; i++) { const start = performance.now(); run(); samples.push(performance.now() - start); }
  samples.sort((a, b) => a - b); return { medianMs: samples[Math.floor(n / 2)], p95Ms: samples[Math.floor(n * .95)] };
}
const searchHit = measure(() => store.searchWorkspace('中文正文'));
const searchMiss = measure(() => store.searchWorkspace('没有出现的查询'));
const text = '```text\n' + 'x = 中文段落内容\n'.repeat(2000) + '\n```';
const prefixes: string[] = []; for (let i = 128; i < text.length; i += 128) prefixes.push(text.slice(0, i)); prefixes.push(text);
const stream = measure(() => { const scanner = new StreamingMarkdownBlocks(); for (const prefix of prefixes) scanner.update(prefix); }, 5, 1);
console.log(JSON.stringify({ root, fixture: { pages: 1000, blocks: 10000, replyChars: text.length, chunkChars: 128 }, searchHit, searchMiss, stream }));
