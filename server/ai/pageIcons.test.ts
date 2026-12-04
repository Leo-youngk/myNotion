import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PageIcon } from '../../src/components/PageIcon';
import { PAGE_SYMBOLS, formatPageSymbol } from '../../src/lib/pageSymbols';
import { WorkspaceStore } from '../db/store';
import { buildAgentSystemPrompt, BUILT_IN_AGENTS, getAllowedToolNames } from './agentProfiles';
import { PAGE_ICON_DESCRIPTION, normalizeAiPageIcon } from './pageIcons';
import { executeWorkspaceTool, getToolSchemasForProfile } from './tools';

let call = 0;
const context = (userInstruction = '修改这篇页面的图标') => ({ runId: 'icon-test-' + ++call, toolCallId: 'call', userInstruction });

test('every picker symbol is available to all provider tool schemas and uses the same rendering', () => {
  for (const profile of ['workspace_admin', 'dialogue_notes'] as const) {
    const schemas = getToolSchemasForProfile(profile);
    const wires = [JSON.stringify(schemas.openai), JSON.stringify(schemas.anthropic), JSON.stringify(schemas.gemini)];
    for (const symbol of PAGE_SYMBOLS) {
      assert.ok(PAGE_ICON_DESCRIPTION.includes(symbol.name + '=' + symbol.id));
      for (const wire of wires) assert.ok(wire.includes(symbol.name + '=' + symbol.id));
      const value = formatPageSymbol(symbol.id);
      assert.equal(normalizeAiPageIcon(value), value);
      assert.equal(normalizeAiPageIcon(symbol.id), value);
      assert.equal(normalizeAiPageIcon(symbol.name + '图标'), value);
      const html = renderToStaticMarkup(createElement(PageIcon, { icon: value }));
      assert.ok(html.includes('<svg'));
      assert.ok(html.includes(symbol.name + '图标'));
    }
    assert.ok(buildAgentSystemPrompt(BUILT_IN_AGENTS.find((agent) => agent.capabilityProfile === profile)).includes('symbol:ID'));
  }
  const schemas = getToolSchemasForProfile('workspace_admin');
  const agentSchema = schemas.openai.find((tool) => tool.function.name === 'save_agent')!;
  assert.ok(!JSON.stringify(agentSchema).includes(PAGE_ICON_DESCRIPTION), 'page catalog does not leak into agent-avatar or block-icon fields');
});

test('AI creates and updates all selectable symbols with canonical persisted values and receipts', async () => {
  const store = new WorkspaceStore();
  const created = await executeWorkspaceTool(store, 'create_page', { title: '图标验收', icon: '小幽灵' }, context('新建一篇图标验收页面，选择小幽灵图标'));
  assert.equal(created.receipt.status, 'success');
  assert.equal(created.modelOutput.icon, 'symbol:ghost');
  const id = created.receipt.pageId!;
  for (const symbol of PAGE_SYMBOLS) {
    const before = store.getPage(id)!;
    const updated = await executeWorkspaceTool(store, 'update_page', {
      page_id: id, base_revision: before.revision, icon: formatPageSymbol(symbol.id),
    }, context());
    assert.equal(updated.receipt.status, 'success');
    assert.equal(updated.receipt.pageIcon, formatPageSymbol(symbol.id));
    assert.equal(updated.modelOutput.icon_name, symbol.name);
    assert.equal(store.getPage(id)!.icon, formatPageSymbol(symbol.id));
    const read = await executeWorkspaceTool(store, 'get_page', { page_id: id }, context('查看页面图标'));
    assert.equal(read.modelOutput.icon, formatPageSymbol(symbol.id));
  }
});

test('unknown symbol tokens and malformed icon arguments fail atomically without changing page metadata', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '保留标题', icon: 'symbol:planet' });
  for (const icon of ['symbol:missing', 'symbol:planet:extra', { id: 'planet' }, 42]) {
    const result = await executeWorkspaceTool(store, 'update_page', {
      page_id: page.id, base_revision: page.revision, title: '不得落地', icon,
    }, context());
    assert.equal(result.receipt.status, 'error');
    assert.deepEqual(store.getPage(page.id), page);
  }
  const count = store.listActivePages().length;
  const result = await executeWorkspaceTool(store, 'create_page', { title: '不得创建', icon: 'symbol:missing' }, context('新建一个页面'));
  assert.equal(result.receipt.status, 'error');
  assert.equal(store.listActivePages().length, count);
});

test('move metadata, clear, omission, legacy emoji and undo retain their existing behavior', async () => {
  const store = new WorkspaceStore();
  let page = store.createPage({ title: '图标', icon: '📚' });
  const changed = await executeWorkspaceTool(store, 'move_page', { page_id: page.id, base_revision: page.revision, icon: 'PLANET' }, context());
  assert.equal(changed.receipt.status, 'success');
  assert.equal(changed.modelOutput.icon, 'symbol:planet');
  const undone = await executeWorkspaceTool(store, 'undo_operation', { operation_id: changed.receipt.opId }, context('撤销刚才的修改'));
  assert.equal(undone.receipt.status, 'success');
  assert.equal(store.getPage(page.id)!.icon, '📚');
  for (const icon of ['', null, 'symbol:ghost', '📚']) {
    page = store.getPage(page.id)!;
    const result = await executeWorkspaceTool(store, 'update_page', { page_id: page.id, base_revision: page.revision, icon }, context());
    assert.equal(result.receipt.status, 'success');
    assert.equal(store.getPage(page.id)!.icon, icon || null);
  }
  page = store.getPage(page.id)!;
  const renamed = await executeWorkspaceTool(store, 'update_page', { page_id: page.id, base_revision: page.revision, title: '只改标题' }, context('把页面标题改为只改标题'));
  assert.equal(renamed.receipt.status, 'success');
  assert.equal(store.getPage(page.id)!.icon, '📚');
});

test('dialogue agent can select a new-note symbol while existing-page editing stays permission-gated', async () => {
  const store = new WorkspaceStore();
  const ctx = { ...context('新建笔记，用行星图标'), allowedTools: getAllowedToolNames('dialogue_notes'), capabilityProfile: 'dialogue_notes' as const };
  const created = await executeWorkspaceTool(store, 'create_page', { title: '新笔记', icon: '行星' }, ctx);
  assert.equal(created.receipt.status, 'success');
  assert.equal(created.receipt.pageIcon, 'symbol:planet');
  const blocked = await executeWorkspaceTool(store, 'update_page', { page_id: created.receipt.pageId, base_revision: created.receipt.revision, icon: 'symbol:ghost' }, { ...ctx, ...context() });
  assert.equal(blocked.receipt.status, 'error');
  assert.equal(store.getPage(created.receipt.pageId!)!.icon, 'symbol:planet');
});
