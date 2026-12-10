import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { resolve } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const bundleRoot = resolve(process.argv[2] || '..');
const fixtureModel = `let requests=0;export default {async fetch(request) {
 if(new URL(request.url).pathname==='/stats')return Response.json({requests});
 if(new URL(request.url).hostname==='api.exa.ai'){
  if(request.headers.get('x-api-key')!=='fixture-exa-key')return new Response('{"error":"bad key"}',{status:401});
  return Response.json({results:[{title:'Node.js 发布计划',url:'https://nodejs.org/en/about/previous-releases',text:'Node.js v26 is the active LTS line.',publishedDate:'2026-12-01'}],costDollars:{total:0.005}});
 }
 requests++;
 const body=await request.json();
 if(body.messages?.[0]?.content?.startsWith('你只负责整理对话数据')){
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'用户要求保留金额42，禁止删除；已核对原始条件，继续比较。'},finish_reason:'stop'}],usage:{prompt_tokens:4000,completion_tokens:40}})+'\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 if(body.messages?.some(m=>m.role==='user'&&m.content?.includes('checkpoint-switch-runtime'))){
  const text=(m)=>JSON.stringify(m.content??'');if(!body.messages.some(m=>m.role==='user'&&text(m).includes('保留金额42，禁止删除'))||text(body.messages[0]).includes('保留金额42')||body.messages.some(m=>m.role==='user'&&text(m).includes('context-original-0')))return new Response('checkpoint replay mismatch',{status:400});
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'已复用摘要'},finish_reason:'stop'}]})+'\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 if(body.messages?.some(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('ui-runtime'))){
  const fence=String.fromCharCode(96).repeat(3);
  const text=fence+'mynotion-ui\\n'+JSON.stringify({v:1,id:'runtime-plan',type:'plan',title:'运行时阅读计划',items:[{id:'t1',text:'读第一章'}]})+'\\n'+fence;
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 const bookPrompt=body.messages?.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('book-runtime'));
 if(bookPrompt){
  if(body.messages.at(-1)?.role!=='tool'){
   const target=/book-runtime id=(\\S+)/.exec(bookPrompt.content);
   const tool={index:0,id:'book-read-call',function:{name:'read_attachment',arguments:JSON.stringify({attachment_id:target[1],offset:0,limit:50000})}};
   return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[tool]}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{finish_reason:'tool_calls'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
  }
  const result=JSON.parse(body.messages.at(-1).content);
  if(!result.text?.includes('书籍正文终点')||result.next_offset!==null)return new Response('book text incomplete',{status:400});
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'已读取书籍正文终点'}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }

 const iconPrompt=body.messages?.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('vector-icon-runtime'));
 if(iconPrompt&&body.messages.at(-1)?.role!=='tool'){
  if(!JSON.stringify(body.tools).includes('小幽灵=ghost'))return new Response('icon catalog missing',{status:500});
  const match=/vector-icon-runtime page_id=(\\S+) revision=(\\d+)/.exec(iconPrompt.content);
  if(!match)return new Response('icon fixture target missing',{status:500});
  const tool={index:0,id:'fixture-icon-call',function:{name:'update_page',arguments:JSON.stringify({page_id:match[1],base_revision:Number(match[2]),icon:'symbol:planet'})}};
  return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[tool]}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'tool_calls'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 const webPrompt=body.messages?.findLast(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('web-runtime'));
 if(webPrompt){
  if(body.messages.at(-1)?.role!=='tool'){
   if(!JSON.stringify(body.tools||[]).includes('web_search'))return new Response('web tools missing',{status:500});
   const tool={index:0,id:'web-search-call',function:{name:'web_search',arguments:JSON.stringify({query:'Node.js LTS'})}};
   return new Response('data: '+JSON.stringify({choices:[{delta:{tool_calls:[tool]}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{finish_reason:'tool_calls'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
  }
  const result=JSON.parse(body.messages.at(-1).content);
  if(!result.ok||!String(result.results?.[0]?.url).includes('nodejs.org'))return new Response('web result missing: '+body.messages.at(-1).content.slice(0,300),{status:400});
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'联网结果：'+result.results[0].title}}]})+'\\n\\ndata: '+JSON.stringify({choices:[{finish_reason:'stop'}]})+'\\n\\ndata: [DONE]\\n\\n',{headers:{'Content-Type':'text/event-stream'}});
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
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-MyNotion-Icons':'symbol-v1' }, body: body === undefined ? undefined : JSON.stringify(body),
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
  let contextThreadId: string | undefined;
  const originalPrompt = 'context-original-0 ' + '金额42，不能删除，保留原始条件。'.repeat(80);
  const contextBefore = await requestCountForContext();
  async function requestCountForContext() { const model = await mf.getWorker('fixture-model'); return model.fetch('https://fixture/stats').then(r => r.json() as Promise<any>).then(r => r.requests); }
  for (let index = 0; index < 3; index++) {
    const started = await call('/api/ai/runs', { requestId: 'context-runtime-' + index, threadId: contextThreadId,
      prompt: index === 0 ? originalPrompt : 'context-original-' + index + ' 继续核对条件。',
      modelRef: 'opencode_go:deepseek-v4.1-flash', agentId: 'agent-deep-chat' }).then(r => r.json() as Promise<any>);
    contextThreadId = started.threadId;
    await call('/api/ai/runs/' + started.runId + '/events').then(r => r.text());
  }
  const compacted = await call('/api/threads/' + contextThreadId + '/compact', {}).then(r => r.json() as Promise<any>);
  assert.equal(compacted.messages.length, 6); assert.equal(compacted.messages[0].content, originalPrompt);
  assert.equal(compacted.contextCheckpoint.sourceCount, 2);
  assert.ok(compacted.contextCheckpoint.summary.includes('金额42'));
  const switched = await call('/api/ai/runs', { requestId: 'checkpoint-model-switch', threadId: contextThreadId, prompt: 'checkpoint-switch-runtime', modelRef: 'opencode_go:kimi-k3', agentId: 'agent-deep-chat' }).then(r => r.json() as Promise<any>);
  assert.ok((await call('/api/ai/runs/' + switched.runId + '/events').then(r => r.text())).includes('已复用摘要'));
  const contextReload = await call('/api/threads/' + contextThreadId).then(r => r.json() as Promise<any>);
  assert.equal(contextReload.messages.length, 8); assert.equal(contextReload.messages[0].content, originalPrompt);
  assert.equal(contextReload.latestRun.contextInfo.modelChanged, true);
  assert.equal(contextReload.latestRun.contextInfo.summaryCreated, false);
  assert.equal(await requestCountForContext() - contextBefore, 5, 'three replies, one summary, one switched-model reply');
  const uiStart = await call('/api/ai/runs', { requestId: 'local-ui-runtime', prompt: '做个阅读计划 ui-runtime', modelRef: 'opencode_go:deepseek-v4.1-flash' }).then(r => r.json() as Promise<any>);
  await call('/api/ai/runs/' + uiStart.runId + '/events').then(r => r.text());
  const uiThread = await call('/api/threads/' + uiStart.threadId).then(r => r.json() as Promise<any>);
  const uiMessage = uiThread.messages.at(-1);
  assert.equal(uiMessage.status, 'complete'); assert.ok(uiMessage.content.includes('mynotion-ui'));
  const model = await mf.getWorker('fixture-model');
  const requestCount = () => model.fetch('https://fixture/stats').then(r => r.json() as Promise<any>).then(r => r.requests);
  const beforeUiRequests = await requestCount();
  const uiPayload = { messageId: uiMessage.id, cardId: 'runtime-plan', items: [{ id: 't1', text: '编辑后的章节', date: '2026-12-08' }] };
  const uiSaved = await call('/api/ai/ui-action', uiPayload);
  assert.equal(uiSaved.status, 200, await uiSaved.clone().text());
  const uiReceipt = (await uiSaved.json() as any).receipt;
  const uiDuplicate = await call('/api/ai/ui-action', uiPayload).then(r => r.json() as Promise<any>);
  assert.equal(uiDuplicate.receipt.opId, uiReceipt.opId);
  const uiPage = await call('/api/pages/' + uiReceipt.pageId).then(r => r.json() as Promise<any>);
  assert.equal(uiPage.blocks[0].type, 'todo'); assert.equal(uiPage.blocks[0].content, '2026-12-08 · 编辑后的章节');
  const uiReload = await call('/api/threads/' + uiStart.threadId).then(r => r.json() as Promise<any>);
  assert.equal(uiReload.latestRun.receipts[0].uiCardId, 'runtime-plan');
  assert.equal((await call('/api/ai/ui-action', { ...uiPayload, undo: true }).then(r => r.json() as Promise<any>)).receipt.status, 'cancelled');
  assert.equal(await requestCount(), beforeUiRequests, 'save, retry and undo must not call the model');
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
  const makeBook = (body: string) => zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OPS/package"/></rootfiles></container>'),
    'OPS/package': strToU8('<package><manifest><item id="c" href="chapter" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>'),
    'OPS/chapter': strToU8('<html><body>' + body + '</body></html>'),
  });
  const awaitAttachment = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const meta = await call('/api/attachments/' + id + '/status').then((r) => r.json() as Promise<any>);
      if (meta.parseStatus === 'ready' || meta.parseStatus === 'failed') return meta;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('Book parsing did not finish');
  };
  const repairedBook = await call('/api/attachments', { fileName: 'runtime-book.epub', mimeType: 'application/epub+zip', base64Data: Buffer.from(makeBook('<h1>测试书</h1><p>书籍正文起点</p><p>书籍正文终点</p>')).toString('base64') }).then((r) => r.json() as Promise<any>);
  assert.equal((await awaitAttachment(repairedBook.id)).parseStatus, 'ready');
  const bookStarted = await call('/api/ai/runs', { requestId: 'local-runtime-book-request', prompt: 'book-runtime id=' + repairedBook.id, modelRef: 'opencode_go:deepseek-v4.1-flash', attachments: [{ id: repairedBook.id, name: repairedBook.fileName, mimeType: repairedBook.mimeType, size: repairedBook.size }] });
  assert.equal(bookStarted.status, 201);
  const bookRun = await bookStarted.json() as any;
  assert.ok((await call('/api/ai/runs/' + bookRun.runId + '/events').then((r) => r.text())).includes('已读取书籍正文终点'));
  for (const [name, bytes] of [['image-only.epub', makeBook('<div><img src="cover.jpg"/></div>')], ['empty.txt', strToU8('  \n\t')]] as const) {
    const record = await call('/api/attachments', { fileName: name, mimeType: '', base64Data: Buffer.from(bytes).toString('base64') }).then((r) => r.json() as Promise<any>);
    const status = await awaitAttachment(record.id);
    assert.equal(status.parseStatus, 'failed');
    assert.match(status.parseError, /没有可提取.*文字正文/);
    assert.equal((await call('/api/attachments/' + record.id + '/retry', {})).status, 200);
    assert.equal((await awaitAttachment(record.id)).parseStatus, 'failed');
  }
  // Exa through workerd: the connection test, a saved key and a real tool-call search (regression: "Illegal invocation"
  // when the provider called the global fetch as its own method).
  const exaTest = await call('/api/web-search/test', { provider: 'exa', apiKey: 'fixture-exa-key' });
  assert.equal(exaTest.status, 200, await exaTest.clone().text());
  assert.equal((await call('/api/web-search/settings', { provider: 'exa', apiKey: 'fixture-exa-key' }, 'PUT')).status, 200);
  const savedExaTest = await call('/api/web-search/test', { provider: 'exa' });
  assert.equal(savedExaTest.status, 200, await savedExaTest.clone().text());
  const webRun = await call('/api/ai/runs', { requestId: 'local-runtime-web-search', prompt: 'web-runtime 帮我搜一下 Node.js 最新 LTS', modelRef: 'opencode_go:deepseek-v4.1-flash' }).then((r) => r.json() as Promise<any>);
  const webEvents = await call('/api/ai/runs/' + webRun.runId + '/events').then((r) => r.text());
  assert.ok(webEvents.includes('联网结果：Node.js 发布计划'), webEvents.slice(-600));
  const webThread = await call('/api/threads/' + webRun.threadId).then((r) => r.json() as Promise<any>);
  assert.equal(webThread.messages.at(-1).citations?.[0]?.url, 'https://nodejs.org/en/about/previous-releases');
  console.log('Workers runtime smoke passed: Exa connection test/saved key/tool-call search, generated UI save/dedup/undo/run hydration without model calls, extensionless EPUB parsing/tool reading, empty-text rejection/retry, per-thread reasoning payload/persistence/validation, auth, SQLite writes/search, parser binding, scheduling, mock AI streaming, vector icon tool call and persistence.');
} finally { await mf.dispose(); }
