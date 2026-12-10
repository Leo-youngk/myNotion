import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { WebSearchService } from './service';
import { MockSearchProvider } from './providers';
import { containsPrivatePassage, sanitizeSearchQuery } from './safety';
import { decideWebSearch } from './searchDecision';
import { localQueryFromPrompt, planSearchQueries } from './searchPlanner';
import { executeWorkspaceTool, workspaceTools } from '../ai/tools';
import { AgentOrchestrator } from '../ai/orchestrator';
import type { SearchProvider, WebSearchItem } from './types';

const ALL = new Set(workspaceTools.map((tool) => tool.name));
const item = (n: number, host = 'example.org'): WebSearchItem => ({ title: 'Result ' + n, url: `https://${host}/r${n}`, domain: host, snippet: 'snippet ' + n });

/** A provider whose calls the test controls: counts calls, holds them open, fails selected queries. */
function controllableProvider(options: { failOn?: RegExp; delayMs?: number } = {}) {
  const state = { calls: 0, active: 0, maxActive: 0, queries: [] as string[] };
  const provider: SearchProvider = {
    id: 'mock', name: 'Mock', isMock: true,
    async search(request) {
      state.calls += 1; const n = state.calls; state.active += 1; state.maxActive = Math.max(state.maxActive, state.active); state.queries.push(request.query);
      try {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 20));
        if (options.failOn?.test(request.query)) throw new Error('provider down');
        return { items: [item(n), item(n + 100, 'news.example.com')], estimatedCostUsd: 0 };
      } finally { state.active -= 1; }
    },
    async testConnection() { return { ok: true, latencyMs: 1, message: 'ok' }; },
  };
  return { provider, state };
}

test('queries leave the server as short keywords without private data', () => {
  const query = sanitizeSearchQuery('联系 zhang.san@example.com 13812345678 身份证 110101199003071234 key sk-abcdefghijklmnop1234 page-1f2e3d4c5b6a 最新 iPhone 价格 https://shop.example.com/p?id=42&token=x');
  for (const leaked of ['@example.com', '13812345678', '110101199003071234', 'sk-abcdefghijklmnop', 'page-1f2e3d4c5b6a', 'token=x', 'id=42']) {
    assert.ok(!query.includes(leaked), leaked + ' leaked: ' + query);
  }
  assert.match(query, /最新 iPhone 价格/);
  assert.match(query, /https:\/\/shop\.example\.com\/p/);
  assert.ok(Array.from(sanitizeSearchQuery('很长的问题'.repeat(80))).length <= 160);
  assert.throws(() => sanitizeSearchQuery('13812345678 zhang@example.com'), /不能为空/);
});

test('a query carrying a pasted passage of the user\'s notes is detected; short terms are not', () => {
  const note = '我们计划在第三季度把订阅价格从每月 29 元上调到 39 元，同时为老用户保留一年原价，这个决定暂时不对外公布。';
  assert.equal(containsPrivatePassage('订阅价格 上调 行业惯例', note), false);
  assert.equal(containsPrivatePassage('我们计划在第三季度把订阅价格从每月 29 元上调到 39 元，同时为老用户保留一年原价', note), true);
});

test('the planner writes keyword queries, returns none when the web cannot help, and never falls back to the whole message', async () => {
  const signal = new AbortController().signal;
  const now = new Date('2026-12-10T08:00:00Z');
  const needed = decideWebSearch({ prompt: '英伟达最新财报的数据中心营收是多少？', now });
  let seenUser = '';
  const planned = await planSearchQueries({ prompt: '英伟达最新财报的数据中心营收是多少？', decision: needed, now, signal,
    complete: async (_system, user) => { seenUser = user; return '好的。{"queries": ["NVIDIA Q3 FY2027 data center revenue", "英伟达 财报 数据中心 营收 2026"]}'; } });
  assert.deepEqual(planned, { queries: ['NVIDIA Q3 FY2027 data center revenue', '英伟达 财报 数据中心 营收 2026'], source: 'planner' });
  assert.match(seenUser, /2026/, 'the planner knows today\'s date');

  const maybe = decideWebSearch({ prompt: '介绍一下 DeepSeek V4', now });
  assert.deepEqual(await planSearchQueries({ prompt: '介绍一下 DeepSeek V4', decision: maybe, now, signal, complete: async () => '{"queries": []}' }),
    { queries: [], source: 'skipped', skipReason: 'planner_none' });
  // A failed planner on an uncertain turn answers without the web; on a clear need it uses the request's keywords only.
  const broken = async () => { throw new Error('model down'); };
  assert.equal((await planSearchQueries({ prompt: '介绍一下 DeepSeek V4', decision: maybe, now, signal, complete: broken })).queries.length, 0);
  const fallback = await planSearchQueries({ prompt: '帮我查一下今天上海的天气\n另外我的手机号是 13812345678', decision: decideWebSearch({ prompt: '帮我查一下今天上海的天气', now }), now, signal, complete: broken });
  assert.equal(fallback.source, 'local');
  assert.deepEqual(fallback.queries, ['今天上海的天气']);
  // Plain chat never reaches the planner.
  let called = false;
  await planSearchQueries({ prompt: '你好', decision: decideWebSearch({ prompt: '你好', now }), now, signal, complete: async () => { called = true; return ''; } });
  assert.equal(called, false);
  // A slow planner is abandoned after its timeout.
  const started = Date.now();
  const slow = await planSearchQueries({ prompt: '今天油价', decision: decideWebSearch({ prompt: '今天油价', now }), now, signal, timeoutMs: 50,
    complete: (_s, _u, plannerSignal) => new Promise((_resolve, reject) => plannerSignal.addEventListener('abort', () => reject(new Error('aborted')))) });
  assert.ok(Date.now() - started < 1000);
  assert.equal(slow.source, 'local');
  assert.equal(localQueryFromPrompt('请帮我搜一下 Bun 1.3 有哪些新功能？'), 'Bun 1.3 有哪些新功能');
});

test('identical concurrent searches share one provider call; outbound calls are capped; results are cached across restarts', async () => {
  const store = new WorkspaceStore();
  const { provider, state } = controllableProvider({ delayMs: 40 });
  const service = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const results = await Promise.all([service.search({ query: 'same query' }), service.search({ query: 'same query' }), service.search({ query: 'same query' })]);
  assert.equal(state.calls, 1, 'coalesced');
  assert.equal(results.filter((result) => result.cached).length, 2);
  await Promise.all(Array.from({ length: 8 }, (_, n) => service.search({ query: 'distinct ' + n })));
  assert.ok(state.maxActive <= 3, 'at most 3 outbound searches at once, saw ' + state.maxActive);
  // A new service (Durable Object restart) reads the persisted result instead of paying again.
  const restarted = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const again = await restarted.search({ query: 'same query' });
  assert.equal(again.cached, true);
  assert.equal(state.calls, 9);
});

test('cancelling one waiter does not cancel the shared request for the others', async () => {
  const store = new WorkspaceStore();
  const { provider, state } = controllableProvider({ delayMs: 60 });
  const service = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const controller = new AbortController();
  const first = service.search({ query: 'shared', signal: controller.signal });
  const second = service.search({ query: 'shared' });
  controller.abort(new Error('user stopped'));
  await assert.rejects(first, /user stopped/);
  assert.equal((await second).results.length, 2);
  assert.equal(state.calls, 1);
});

test('one run cannot loop on search, and a failed query does not fail the others', async () => {
  const store = new WorkspaceStore();
  const { provider } = controllableProvider({ failOn: /broken/ });
  const service = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const mixed = await service.searchMany(['good one', 'broken one', 'good two'], { runKey: 'run-a' });
  assert.equal(mixed.failures.length, 1);
  assert.equal(mixed.responses.length, 2);
  assert.ok(mixed.results.length >= 3, 'interleaved and de-duplicated');
  for (let n = 0; n < 5; n++) await service.search({ query: 'loop ' + n, runKey: 'run-a' });
  await assert.rejects(service.search({ query: 'one too many', runKey: 'run-a' }), /本轮已搜索/);
  assert.ok(await service.search({ query: 'other run', runKey: 'run-b' }), 'another run has its own allowance');
  await assert.rejects(service.searchMany(['broken a', 'broken b'], {}), /联网搜索失败/);
});

test('web_search tool: multiple queries run in parallel and a pasted note passage is refused', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '定价备忘', blocks: [{ type: 'paragraph', content: '我们计划在第三季度把订阅价格从每月 29 元上调到 39 元，同时为老用户保留一年原价。', parentBlockId: null, props: {} }] });
  const { provider, state } = controllableProvider();
  const webSearch = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const context = { runId: 'run-tool', toolCallId: 'c1', userInstruction: '查一下订阅涨价的行业惯例', allowedTools: ALL, webSearch,
    scope: { mode: 'page' as const, pageIds: [page.id] } };
  const ok = await executeWorkspaceTool(store, 'web_search', { queries: ['订阅 涨价 惯例', 'subscription price increase best practice'] }, context);
  assert.equal(ok.receipt.status, 'success');
  assert.equal(state.calls, 2);
  assert.ok((ok.receipt.citations?.length ?? 0) >= 2);
  const leak = await executeWorkspaceTool(store, 'web_search', { query: '我们计划在第三季度把订阅价格从每月 29 元上调到 39 元，同时为老用户保留一年原价' }, { ...context, toolCallId: 'c2' });
  assert.equal(leak.receipt.status, 'error');
  assert.equal(state.calls, 2, 'nothing was sent');
});

// ---------------------------------------------------------------------------------------------------------
// Orchestrator: routing per model type, with a scripted OpenAI-compatible provider.
// ---------------------------------------------------------------------------------------------------------
const sse = (payloads: (object | string)[]) => new Response(new TextEncoder().encode(
  payloads.map((p) => 'data: ' + (typeof p === 'string' ? p : JSON.stringify(p)) + '\n\n').join('')), { headers: { 'Content-Type': 'text/event-stream' } });
const textReply = (text: string) => sse([{ choices: [{ delta: { content: text } }] }, { choices: [{ finish_reason: 'stop' }] }, '[DONE]']);
const toolReply = (name: string, args: object) => sse([
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ finish_reason: 'tool_calls' }] }, '[DONE]']);
const providerConfig = { openai_compatible: { endpoint: 'https://compatible.example.org/v1', apiKey: 'fixture',
  models: ['tool-model', 'plain-model'], modelSettings: { 'plain-model': { tools: false } } } };

function setup(t: import('node:test').TestContext, configured = true) {
  const store = new WorkspaceStore();
  const { provider, state } = controllableProvider();
  const webSearch = configured ? new WebSearchService(store, () => 's', () => ({}), { customProvider: provider }) : new WebSearchService(store, () => 's', () => ({}));
  const orchestrator = new AgentOrchestrator(store, () => providerConfig, undefined, undefined, { webSearch });
  const bodies: Array<{ messages: Array<{ role: string; content: string }>; tools?: Array<{ function: { name: string } }> }> = [];
  const replies: Array<(body: (typeof bodies)[number]) => Response> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const next = replies.shift();
    return next ? next(body) : textReply('好的。');
  });
  const ask = async (prompt: string, modelRef: string, threadId?: string) => {
    const started = orchestrator.startRun({ requestId: 'req-' + Math.random().toString(36).slice(2, 10), prompt, modelRef,
      agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, timeZone: 'Asia/Shanghai', ...(threadId ? { threadId } : {}) });
    await orchestrator.processQueue();
    return { ...started, message: store.getMessage(started.assistantMessageId)! };
  };
  return { store, state, bodies, replies, ask, orchestrator };
}
const isPlanner = (body: { messages: Array<{ content: string }> }) => String(body.messages[0]?.content).includes('搜索查询规划器');
const lastUser = (body: { messages: Array<{ role: string; content: string }> }) => body.messages.filter((m) => m.role === 'user').at(-1)?.content || '';

test('tool-calling model: web tools are always declared; a clear need adds a hint, plain chat adds nothing and runs no planner', async (t) => {
  const env = setup(t);
  await env.ask('写一首关于秋天的短诗', 'openai_compatible:tool-model');
  assert.equal(env.bodies.length, 1, 'one model call, no planner');
  assert.ok(env.bodies[0].tools?.some((tool) => tool.function.name === 'web_search'), 'tools stay declared (stable, cached prefix)');
  assert.doesNotMatch(lastUser(env.bodies[0]), /联网判断/);
  assert.equal(env.state.calls, 0);

  env.replies.push(() => toolReply('web_search', { query: '上海 天气 今天' }), () => textReply('今天上海多云。[来源](https://example.org/r1)'));
  const weather = await env.ask('今天上海天气怎么样', 'openai_compatible:tool-model');
  assert.match(lastUser(env.bodies[1]), /\[联网判断\]/);
  assert.equal(env.state.calls, 1, 'the model decided to search');
  assert.equal(weather.message.citations?.[0].url, 'https://example.org/r1');
  assert.equal(weather.message.citations?.[0].cited, true, 'the source the answer links comes first');
});

test('model without tools: the server searches only when needed, with planner keywords instead of the message', async (t) => {
  const env = setup(t);
  await env.ask('把这句话翻译成英文：我们下周开会', 'openai_compatible:plain-model');
  assert.equal(env.bodies.length, 1, 'translation: no planner, no search');
  assert.equal(env.state.calls, 0);

  env.replies.push(() => textReply('{"queries": ["英伟达 股价 今天"]}'), () => textReply('英伟达今天收涨。'));
  const answer = await env.ask('英伟达现在股价多少？我的账户是 zhang@example.com', 'openai_compatible:plain-model');
  assert.ok(isPlanner(env.bodies[1]), 'one planner call');
  assert.deepEqual(env.state.queries, ['英伟达 股价 今天'], 'only keywords reach the search provider');
  assert.match(lastUser(env.bodies[2]), /联网检索结果/);
  assert.ok(answer.message.toolReceipts?.some((receipt) => receipt.toolName === 'web_search' && receipt.status === 'success'));

  // Follow-up to a searched turn: an ambiguous short question asks the planner, which may decline.
  env.replies.push(() => textReply('{"queries": []}'), () => textReply('好的。'));
  await env.ask('那它的创始人是谁？', 'openai_compatible:plain-model', answer.threadId);
  assert.ok(isPlanner(env.bodies[3]));
  assert.equal(env.state.calls, 1, 'planner said no search');
});

test('not configured: everything works; only a turn that needs the web mentions it, once, under the reply', async (t) => {
  const env = setup(t, false);
  const poem = await env.ask('写一首关于秋天的短诗', 'openai_compatible:tool-model');
  assert.equal(poem.message.webSearchNotice, undefined);
  assert.ok(!env.bodies[0].tools?.some((tool) => tool.function.name === 'web_search'), 'no web tools without a key');
  const weather = await env.ask('今天上海天气怎么样', 'openai_compatible:tool-model');
  assert.equal(weather.message.webSearchNotice, 'not_configured');
  assert.match(lastUser(env.bodies[1]), /联网搜索尚未配置/);
});

test('tool_start events carry the real query and site for the live status line', async (t) => {
  const env = setup(t);
  const events: Array<{ type: string; toolName?: string; detail?: string }> = [];
  env.replies.push(() => toolReply('web_search', { query: 'Cloudflare Workers 定价 2026' }), () => textReply('见来源。'));
  const started = env.orchestrator.startRun({ requestId: 'req-events-1', prompt: '帮我搜一下 Cloudflare Workers 的最新定价', modelRef: 'openai_compatible:tool-model',
    agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, timeZone: 'Asia/Shanghai' });
  const unsubscribe = env.orchestrator.subscribe(started.runId, 0, (event) => events.push(event));
  await env.orchestrator.processQueue();
  unsubscribe();
  const detailed = events.find((event) => event.type === 'tool_start' && event.detail);
  assert.equal(detailed?.toolName, 'web_search');
  assert.equal(detailed?.detail, 'Cloudflare Workers 定价 2026');
  assert.ok(events.some((event) => event.type === 'tool_result'));
  // The UI binds a running node to its result: the start event's id is the opId the receipt carries.
  const result = events.find((event) => event.type === 'tool_result') as { receipt?: { opId: string } } | undefined;
  assert.equal((detailed as { toolCallId?: string }).toolCallId, result?.receipt?.opId);
});
