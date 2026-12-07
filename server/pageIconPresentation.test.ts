import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AgentAvatarBadge} from '../src/components/AiAvatars';
import {PAGE_SYMBOLS,formatPageSymbol,legacyPageIcon,parsePageSymbol,PAGE_ICON_FORMAT_HEADER,PAGE_ICON_FORMAT} from '../src/lib/pageSymbols';
import {legacyIconMetadata} from './pageIconPresentation';
import {WorkspaceStore} from './db/store';
import {AgentOrchestrator} from './ai/orchestrator';
import {ProviderSettings} from './ai/providerSettings';
import {AttachmentService} from './files/attachments';
import {createApiApp} from './app';

test('every catalog icon has a compact legacy representation and avatar slots never print the identifier',()=>{
  for(const symbol of PAGE_SYMBOLS){
    const icon=formatPageSymbol(symbol.id);
    const legacy=legacyPageIcon(icon);
    assert.ok(legacy.length>0 && !parsePageSymbol(legacy));
    const html=renderToStaticMarkup(createElement(AgentAvatarBadge,{icon,size:28}));
    assert.ok(html.includes('<svg'));
    assert.ok(!html.includes('symbol:'));
  }
  const payload={icon:'symbol:sun-horizon',nested:[{icon:'symbol:ghost',content:'symbol:ghost 是代码示例'}],agent:{icon:'notion-ai'},avatar:{icon:'avatar:cat'},pendingArgs:{icon:'symbol:planet'}};
  const result=legacyIconMetadata(payload) as typeof payload;
  assert.equal(result.icon,'🌅'); assert.equal(result.nested[0].icon,'👻');
  assert.equal(result.nested[0].content,payload.nested[0].content);
  assert.equal(result.agent.icon,'notion-ai');assert.equal(result.avatar.icon,'avatar:cat');
  assert.equal(result.pendingArgs.icon,'symbol:planet');assert.equal(payload.icon,'symbol:sun-horizon');
});

test('old cached clients receive display icons, new clients receive vectors, and ETags cannot mix formats',async()=>{
  const store=new WorkspaceStore();
  const page=store.createPage({title:'图标兼容',icon:'symbol:sun-horizon'});
  store.touchRecent('page',page.id);
  const providers=new ProviderSettings(store,()=>undefined);
  const blobs={put:async()=>{},get:async()=>null,delete:async()=>{}};
  const app=createApiApp({store,providers,blobs,attachments:new AttachmentService(store,blobs,async()=>''),
    orchestrator:new AgentOrchestrator(store),scheduleWork:async()=>{},accessCode:()=>undefined});
  const nativeHeaders={[PAGE_ICON_FORMAT_HEADER]:PAGE_ICON_FORMAT};
  const oldBoot=await app.request('/api/bootstrap');
  assert.ok(oldBoot.headers.get('Vary')?.includes(PAGE_ICON_FORMAT_HEADER));
  const oldData=await oldBoot.json();
  assert.equal(oldData.pages.find((p:any)=>p.id===page.id).icon,'🌅');
  assert.equal(oldData.recent.find((p:any)=>p.targetId===page.id).icon,'🌅');
  assert.equal(oldData.agents.find((p:any)=>p.id==='agent-personal').icon,'notion-ai');
  const fresh=await (await app.request('/api/bootstrap',{headers:nativeHeaders})).json();
  assert.equal(fresh.pages.find((p:any)=>p.id===page.id).icon,'symbol:sun-horizon');
  const oldPage=await app.request('/api/pages/'+page.id);
  const etag=oldPage.headers.get('ETag')!;
  assert.equal((await oldPage.json()).icon,'🌅');
  const newPage=await app.request('/api/pages/'+page.id,{headers:{...nativeHeaders,'If-None-Match':etag}});
  assert.equal(newPage.status,200);assert.notEqual(newPage.headers.get('ETag'),etag);
  assert.equal((await newPage.json()).icon,'symbol:sun-horizon');
  assert.equal((await app.request('/api/pages/'+page.id,{headers:{'If-None-Match':etag}})).status,304);
  assert.equal(store.getPage(page.id)!.icon,'symbol:sun-horizon');
  assert.equal(store.exportWorkspace().data.pages.find(p=>p.id===page.id)!.icon,'symbol:sun-horizon');
});
