import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { buildChatCacheKey, buildInlineCacheKey } from './responseCache';
import { conversationFingerprint } from './conversationContext';
import { getAllowedToolNamesForAgent } from './agentProfiles';
import { getCompactSchemasForAllowed, workspaceTools } from './tools';
import { PAGE_ICON_DESCRIPTION } from './pageIcons';
import { streamCompletionWithUsage } from './providers';

const model = 'openai_compatible:fixture';
const overrides = {openai_compatible:{apiKey:'fixture',endpoint:'https://fixture.example/v1',models:['fixture','other']}};
const response = (text = '完成') => new Response('data: '+JSON.stringify({choices:[{delta:{content:text},finish_reason:'stop'}]})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});

test('response identities preserve code whitespace, complete context, reasoning and provider configuration', () => {
  const chat = {modelRef:model,agentId:'agent-personal',agentInstructions:'',capabilityProfile:'workspace_admin',scopeKey:'a',prompt:'  x\n y',priorHistoryHash:'',dateKey:'2026-12-07',hasAttachments:false};
  assert.notEqual(buildChatCacheKey(chat),buildChatCacheKey({...chat,prompt:'x y'}));
  assert.notEqual(buildChatCacheKey(chat),buildChatCacheKey({...chat,reasoningEffort:'high'}));
  assert.notEqual(buildChatCacheKey(chat),buildChatCacheKey({...chat,providerFingerprint:'new-endpoint'}));
  const inline = {modelRef:model,action:'edit',text:'原稿',surroundingContext:'A'.repeat(1200)+'甲'};
  assert.notEqual(buildInlineCacheKey(inline),buildInlineCacheKey({...inline,surroundingContext:'A'.repeat(1200)+'乙'}));
  assert.notEqual(buildInlineCacheKey(inline),buildInlineCacheKey({...inline,requestFingerprint:'different-history-or-inline-format'}));
});

test('cached summary invalidates when an implicitly prefetched second document changes', async t => {
  const store = new WorkspaceStore();
  const a = store.createPage({title:'季度计划',blocks:[{type:'paragraph',content:'计划原文',props:{},parentBlockId:null}]});
  const b = store.createPage({title:'年度复盘',blocks:[{type:'paragraph',content:'原结论',props:{},parentBlockId:null}]});
  const agent = new AgentOrchestrator(store,()=>overrides,undefined,undefined,{fastPath:false});
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return response(store.getPage(b.id)!.blocks[0].content);});
  const run=async(n:number)=>{const id=agent.startRun({requestId:'prefetch-summary-'+n,prompt:'总结《年度复盘》',modelRef:model,agentId:'agent-personal',scope:{mode:'page',pageIds:[a.id]}});await agent.processQueue();return agent.getRun(id.runId)!;};
  assert.equal((await run(1)).text,'原结论');
  assert.equal((await run(2)).usage?.responseCacheHit,true);
  const current=store.getPage(b.id)!;
  store.applyPageOps(b.id,{baseRevision:current.revision,operations:[{type:'update',blockId:current.blocks[0].id,content:'修订后的结论'}]});
  assert.equal((await run(3)).text,'修订后的结论');
  assert.equal(calls,2);
});

test('warm context replays its full source and compaction rebuilds pruned frame dependencies', async t => {
  const store=new WorkspaceStore();
  const page=store.createPage({title:'上下文锚点',blocks:[{type:'paragraph',content:'唯一原文条件甲乙丙',props:{},parentBlockId:null}]});
  const agent=new AgentOrchestrator(store,()=>overrides,undefined,undefined,{fastPath:false,responseCache:false});
  const bodies:any[]=[];
  t.mock.method(globalThis,'fetch',async(_url:unknown,init?:RequestInit)=>{bodies.push(JSON.parse(String(init?.body)));return response();});
  const first=agent.startRun({requestId:'ledger-repair-first',prompt:'阅读这页',modelRef:model,agentId:'agent-personal',scope:{mode:'page',pageIds:[page.id]}});
  await agent.processQueue();
  const turn=async(id:string,selected=model)=>{agent.startRun({requestId:id,threadId:first.threadId,prompt:'继续解释原文',modelRef:selected,agentId:'agent-personal',scope:{mode:'page',pageIds:[page.id]}});await agent.processQueue();};
  await turn('ledger-repair-second');
  const originalFrame=store.getThread(first.threadId)!.messages[0].contextFrame!.text;
  assert.ok(bodies[1].messages[1].content.includes(originalFrame),'full original frame remains in warm transcript');
  const prefix=store.getThread(first.threadId)!.messages.slice(0,2);
  store.updateThread(first.threadId,{contextCheckpoint:{version:1,throughMessageId:prefix[1].id,sourceCount:2,sourceFingerprint:conversationFingerprint(prefix),summary:'已讨论原文条件',generatedAt:new Date().toISOString(),modelRef:model}});
  await turn('ledger-repair-third');
  assert.ok(bodies[2].messages.at(-1).content.includes('唯一原文条件甲乙丙'),'new full reference replaces pruned delta base');
  await turn('ledger-repair-switch','openai_compatible:other');
  assert.ok(bodies[3].messages.at(-1).content.includes('唯一原文条件甲乙丙'),'switching model rebuilds fresh context');
  assert.equal(store.getThread(first.threadId)!.messages.length,8,'every original exchange is retained');
});

test('compact schemas retain archive lookup, icon catalog and agent-specific YouTube permissions', () => {
  const store=new WorkspaceStore();
  for(const id of ['agent-personal','agent-deep-chat','agent-deep-read']) {
    const agent=store.listAgents().find(a=>a.id===id)!;
    const schemas=getCompactSchemasForAllowed(getAllowedToolNamesForAgent(agent,workspaceTools.map(t=>t.name)));
    const names=schemas.openai.map(t=>t.function.name);
    assert.ok(names.includes('read_conversation'));
    assert.ok(JSON.stringify(schemas).includes(PAGE_ICON_DESCRIPTION));
    assert.equal(names.includes('get_youtube_transcript'),id==='agent-deep-read');
    assert.equal(names.includes('edit_page'),id==='agent-personal');
  }
});

test('providers that omit usage receive nonzero estimates clearly marked as estimated', async t => {
  t.mock.method(globalThis,'fetch',async()=>response('可计量输出'));
  const result=await streamCompletionWithUsage({modelRef:model,overrides,system:'system',messages:[{role:'user',content:'正文'.repeat(100)}],signal:new AbortController().signal,onDelta(){}});
  assert.equal(result.usage?.usageSource,'estimated');
  assert.ok(result.usage!.inputTokens!>0);
  assert.ok(result.usage!.outputTokens!>0);
});

test('combined edit explains and undoes both content and metadata; pending rewrite leaves metadata untouched', async () => {
  const {executeWorkspaceTool}=await import('./tools');
  const store=new WorkspaceStore();
  const page=store.createPage({title:'原标题',blocks:Array.from({length:4},(_,i)=>({type:'paragraph' as const,content:'需要保留的原文'.repeat(60)+i,props:{},parentBlockId:null}))});
  const context={runId:'combined-edit',toolCallId:'c1',userInstruction:'请修改标题为新标题并追加结尾',scope:{mode:'page' as const,pageIds:[page.id]}};
  const result=await executeWorkspaceTool(store,'edit_page',{page_id:page.id,base_revision:page.revision,title:'新标题',append_markdown:'结尾'},context);
  assert.equal(result.receipt.status,'success');
  assert.ok(result.receipt.changes?.some(s=>s.includes('标题')));
  assert.ok(result.receipt.changes?.some(s=>s.includes('新增')));
  const undo=await executeWorkspaceTool(store,'undo_operation',{operation_id:result.receipt.opId},{...context,toolCallId:'undo',userInstruction:'撤销刚才的修改'});
  assert.equal(undo.receipt.status,'success');
  assert.equal(store.getPage(page.id)!.title,'原标题');
  assert.equal(store.getPage(page.id)!.blocks.length,4);
  assert.equal(store.getPage(page.id)!.blocks[0].content,page.blocks[0].content);
  const current=store.getPage(page.id)!;
  const pending=await executeWorkspaceTool(store,'edit_page',{page_id:page.id,base_revision:current.revision,title:'不应先改',markdown:'替代正文'},
    {...context,toolCallId:'pending',userInstruction:'看看这篇文章',forceConfirm:true});
  assert.equal(pending.receipt.status,'pending_confirmation');
  assert.equal(store.getPage(page.id)!.title,'原标题');
});
