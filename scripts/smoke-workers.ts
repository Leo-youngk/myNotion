import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const bundleRoot = resolve(process.argv[2] || '..');
const fixtureModel = `export default {async fetch(request) {
 const body=await request.json();
 const iconPrompt=body.messages?.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('vector-icon-runtime'));
 if(iconPrompt&&body.messages.at(-1)?.role!=='tool'){
  if(!JSON.stringify(body.tools).includes('小幽灵=ghost'))return new Response('icon catalog missing',{status:500});
  const match=/vector-icon-runtime page_id=(\\S+) revision=(\\d+)/.exec(iconPrompt.content);
  if(!match)return new Response('icon fixture target missing',{status:500});
  const tool={index:0,id:'fixture-icon-call',function:{name:'update_page',arguments:JSON.stringify({page_id:match[1],base_revision:Number(match[2]),icon:'symbol:planet'})}};
  return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[tool]}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'tool_calls'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 const effortTest=body.messages?.some(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('effort-runtime'));
 if(effortTest&&(!['low','high'].includes(body.reasoning_effort)||body.thinking?.type!=='enabled'))return new Response('effort mapping missing',{status:400});
 const text=effortTest?'强度：'+body.reasoning_effort:JSON.stringify(body).includes('内部解析测试正文')?'已读取内部解析测试正文':'模拟模型回复';
 const encoder=new TextEncoder();
 const stream=new ReadableStream({start(c){
  c.enqueue(encoder.encode('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\\n\\n'));
  setTimeout(()=>{c.enqueue(encoder.encode('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n'));c.close();},40);
 }});
 return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
}}`;
const mf = new Miniflare(convertV4MiniflareOptions({
  cf: false,
  rootPath: bundleRoot,
  workers: [
    { name: 'mynotion', modules: true, modulesRoot: bundleRoot + '/backend-worker-bundle', scriptPath: bundleRoot + '/backend-worker-bundle/index.js',
      compatibilityDate: '2026-10-15', compatibilityFlags: ['nodejs_compat'],
      durableObjects: { WORKSPACE: { className: 'WorkspaceDO', useSQLite: true } },
      serviceBindings: { PARSER: 'mynotion-parser', ASSETS: 'fixture-model' },
      outboundService: 'fixture-model',
      bindings: { ACCESS_CODE: 'local-test-access', OPENCODE_GO_API_KEY: 'local-model-fixture', OPENCODE_GO_BASE_URL: 'https://fixture-provider.test/v1' } },
    { name: 'mynotion-parser', modules: true, modulesRoot: bundleRoot + '/parser-worker-bundle', scriptPath: bundleRoot + '/parser-worker-bundle/parser.js', compatibilityDate: '2026-10-15', compatibilityFlags: ['nodejs_compat'] },
    { name: 'fixture-model', modules: true, script: fixtureModel, compatibilityDate: '2026-10-15' },
  ],
}));
try {
  await mf.ready;
  const worker = await mf.getWorker('mynotion');
  let cookie = '';
  const call = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => worker.fetch('https://local.test' + path, {
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await call('/api/bootstrap')).status, 401);
  const login = await call('/api/auth/login', { code: 'local-test-access' });
  assert.equal(login.status, 200);
  cookie = login.headers.get('Set-Cookie')!.split(';')[0];
  const boot = await call('/api/bootstrap').then((r) => r.json() as Promise<any>);
  assert.ok(boot.pages.length);
  const created = await call('/api/pages', { title: 'runtime-check', blocks: [{ type: 'paragraph', content: 'before', parentBlockId: null, props: {} }] }).then((r) => r.json() as Promise<any>);
  assert.ok(created.id);
  const saved = await call('/api/pages/' + created.id + '/ops', { baseRevision: created.revision, opId: 'runtime-change', operations: [{ type: 'update', blockId: created.blocks[0].id, content: 'runtime-after' }] });
  assert.equal(saved.status, 200, await saved.clone().text());
  const search = await call('/api/search?q=runtime-after').then((r) => r.json() as Promise<any>);
  assert.equal(search.contentMatches[0].id, created.id);
  const attachment = await call('/api/attachments', { fileName: 'fixture.txt', mimeType: 'text/plain', base64Data: Buffer.from('内部解析测试正文').toString('base64') }).then((r) => r.json() as Promise<any>);
  assert.ok(attachment.id);
  let status = '';
  for (let i = 0; i < 100; i++) {
    status = (await call('/api/attachments/' + attachment.id + '/status').then((r) => r.json() as Promise<any>)).parseStatus;
    if (status === 'ready' || status === 'failed') break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(status, 'ready');
  const started = await call('/api/ai/runs', { requestId: 'local-runtime-request', prompt: '读取测试附件', modelRef: 'opencode_go:deepseek-v4.1-flash', scope: { mode: 'workspace', pageIds: [] }, attachments: [{ id: attachment.id, name: 'fixture.txt', mimeType: 'text/plain', size: 30, parseStatus: 'ready' }] });
  assert.equal(started.status, 201, await started.clone().text());
  const run = await started.json() as any;
  const events = await call('/api/ai/runs/' + run.runId + '/events').then((r) => r.text());
  assert.ok(events.includes('已读取内部解析测试正文'), events);
  const thread = await call('/api/threads/' + run.threadId).then((r) => r.json() as Promise<any>);
  assert.equal(thread.latestRun.state, 'completed');
  assert.equal(thread.messages.at(-1).content, '已读取内部解析测试正文');
  const beforeIcon = await call('/api/pages/' + created.id).then((r) => r.json() as Promise<any>);
  const iconStarted = await call('/api/ai/runs', {
    requestId: 'local-runtime-icon-request',
    prompt: `修改页面图标为行星。vector-icon-runtime page_id=${created.id} revision=${beforeIcon.revision}`,
    modelRef: 'opencode_go:deepseek-v4.1-flash', scope: { mode: 'page', pageIds: [created.id] },
  });
  assert.equal(iconStarted.status, 201);
  const iconRun = await iconStarted.json() as any;
  const iconEvents = await call('/api/ai/runs/' + iconRun.runId + '/events').then((r) => r.text());
  assert.ok(iconEvents.includes('symbol:planet'), iconEvents);
  const afterIcon = await call('/api/pages/' + created.id).then((r) => r.json() as Promise<any>);
  assert.equal(afterIcon.icon, 'symbol:planet');
  assert.equal(afterIcon.blocks[0].content, 'runtime-after');
  const iconThread = await call('/api/threads/' + iconRun.threadId).then((r) => r.json() as Promise<any>);
  assert.equal(iconThread.latestRun.state, 'completed');
  assert.equal(iconThread.latestRun.receipts[0].status, 'success');
  const effortStarted = await call('/api/ai/runs', { requestId: 'local-runtime-effort-high', prompt: 'effort-runtime', modelRef: 'opencode_go:deepseek-v4.1-flash', reasoningEffort: 'high' });
  assert.equal(effortStarted.status, 201, await effortStarted.clone().text());
  const effortRun = await effortStarted.json() as any;
  assert.ok((await call('/api/ai/runs/' + effortRun.runId + '/events').then((r) => r.text())).includes('强度：high'));
  const effortThread = await call('/api/threads/' + effortRun.threadId).then((r) => r.json() as Promise<any>);
  assert.equal(effortThread.reasoningEffort, 'high');
  assert.equal(effortThread.latestRun.reasoningEffort, 'high');
  assert.equal((await call('/api/threads/' + effortRun.threadId, { reasoningEffort: 'low' }, 'PATCH')).status, 200);
  const inherited = await call('/api/ai/runs', { requestId: 'local-runtime-effort-low', threadId: effortRun.threadId, prompt: 'effort-runtime', modelRef: 'opencode_go:deepseek-v4.1-flash' });
  assert.equal(inherited.status, 201);
  const inheritedRun = await inherited.json() as any;
  assert.ok((await call('/api/ai/runs/' + inheritedRun.runId + '/events').then((r) => r.text())).includes('强度：low'));
  assert.equal((await call('/api/ai/runs', { requestId: 'local-invalid-effort', prompt: 'effort-runtime', modelRef: 'opencode_go:deepseek-v4.1-flash', reasoningEffort: 'medium' })).status, 400);
  assert.equal((await call('/api/ai/runs', { requestId: 'local-null-effort', prompt: 'effort-runtime', modelRef: 'opencode_go:deepseek-v4.1-flash', reasoningEffort: null })).status, 400);
  console.log('Workers runtime smoke passed: per-thread reasoning payload/persistence/validation, auth, SQLite writes/search, parser binding, scheduling, mock AI streaming, vector icon tool call and persistence.');
} finally { await mf.dispose(); }
