/** Deterministic, zero-billing fixtures. Run against a baseline checkout and the changed checkout. */
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(process.argv[2] || '.');
const load = (file: string) => import(pathToFileURL(root + '/' + file).href);
const { WorkspaceStore } = await load('server/db/store.ts');
const { runAgentTurn } = await load('server/ai/providers.ts');
const { OPENAI_TOOLS_SCHEMA } = await load('server/ai/tools.ts');
const fixtureText = '这是无损保留的原文，含条件、数字123和例外。\n'.repeat(2200).slice(0, 50000);
const respond = (calls?: unknown[]) => new Response('data: ' + JSON.stringify({ choices: [{ delta: calls ? { tool_calls: calls } : { content: 'fixture complete' }, finish_reason: calls ? 'tool_calls' : 'stop' }] }) + '\n\n');
const call = (index: number, name: string, args: object) => ({ index, id: 'call-' + index, function: { name, arguments: JSON.stringify(args) } });
const originalFetch = globalThis.fetch;
try {
  const store = new WorkspaceStore();
  store.saveAttachmentRecord({ id: 'book', hash: 'fixture', fileName: 'book.txt', mimeType: 'text/plain', size: fixtureText.length, storagePath: 'book', url: '/book', createdAt: '2026-12-07', extractedText: fixtureText, parseStatus: 'ready' });
  const base = { store, modelRef: 'openai_compatible:fixture', overrides: { openai_compatible: { endpoint: 'https://fixture.example/v1', apiKey: 'fixture' } }, systemInstruction: 'Read the exact source and preserve all conditions.', history: [{ role: 'user', content: 'Read the book.' }], scope: { mode: 'workspace', pageIds: [] }, threadId: 'fixture', userInstruction: 'Read the book.', signal: new AbortController().signal, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} } };
  let requests = 0, cumulativeInputChars = 0; const resultBodies: string[] = [];
  globalThis.fetch = async (_url: unknown, init?: RequestInit) => {
    const json = String(init?.body); cumulativeInputChars += json.length;
    const body = JSON.parse(json);
    const last = body.messages.at(-1);
    if (last.role === 'tool') resultBodies.push(last.content);
    return ++requests <= 3 ? respond([call(0, 'read_attachment', { attachment_id: 'book', limit: 50000 })]) : respond();
  };
  const repeated = await runAgentTurn({ ...base, runId: 'repeated' });
  const duplicateSource = { requests, cumulativeInputChars, resultChars: resultBodies.map(b => b.length), fullSourcePreserved: JSON.parse(resultBodies[0]).text === fixtureText, efficiency: repeated.efficiency ?? null };
  requests = 0; let inFlight = 0, maxInFlight = 0;
  const youtube = { searchVideos: async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 80)); inFlight--;
    return { videos: [], elapsedMs: 80, cached: false };
  } };
  globalThis.fetch = async () => ++requests === 1 ? respond(Array.from({ length: 12 }, (_, i) => call(i, 'search_youtube_videos', { query: 'query-' + i }))) : respond();
  const start = performance.now();
  const parallel = await runAgentTurn({ ...base, runId: 'parallel', youtube, allowedTools: new Set(['search_youtube_videos']) });
  console.log(JSON.stringify({ root, scope: 'synthetic transport, no paid model calls or quality score', schemaChars: JSON.stringify(OPENAI_TOOLS_SCHEMA).length, duplicateSource, independentReads: { calls: 12, delayPerReadMs: 80, wallMs: performance.now() - start, maxInFlight, modelRequests: requests, output: parallel.fullText, efficiency: parallel.efficiency ?? null } }, null, 2));
} finally { globalThis.fetch = originalFetch; }
