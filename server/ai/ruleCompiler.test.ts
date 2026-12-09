import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import {
  applyRuleToolGuardrails,
  compileRuleContract,
  mergeRuleContextScope,
} from './ruleCompiler';
import type { OutputStyle, RulePreset, WorkspaceProject } from '../../src/types/workspace';

function createTestStore() {
  const store = new WorkspaceStore();
  const folder = store.createPage({ title: '周报归档', parentId: null });
  const refNote = store.createPage({ title: '核心术语表', parentId: null });
  return { store, folder, refNote };
}

const ALL_TOOLS = [
  'search_workspace',
  'list_pages',
  'get_page',
  'batch_get_pages',
  'create_page',
  'edit_page',
  'patch_blocks',
  'trash_page',
  'move_page',
  'ask_user_choices',
];

test('applyRuleToolGuardrails strips all write/delete tools in read_only style or chat_only preset', () => {
  const readOnlyStyle: OutputStyle = {
    id: 'style-ro',
    name: '仅探讨不改稿',
    description: '',
    instructions: '只聊天不写稿',
    writeMode: 'read_only',
  };
  const restricted = applyRuleToolGuardrails(null, ALL_TOOLS, readOnlyStyle, null);
  assert.ok(restricted);
  assert.equal(restricted.has('search_workspace'), true);
  assert.equal(restricted.has('get_page'), true);
  assert.equal(restricted.has('create_page'), false);
  assert.equal(restricted.has('edit_page'), false);
  assert.equal(restricted.has('patch_blocks'), false);
  assert.equal(restricted.has('trash_page'), false);

  const chatOnlyPreset: RulePreset = {
    id: 'preset-chat',
    name: '仅对话分析',
    icon: 'message',
    description: '',
    promptInstruction: '只输出分析',
    writePolicy: 'chat_only',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const restrictedByPreset = applyRuleToolGuardrails(null, ALL_TOOLS, null, chatOnlyPreset);
  assert.ok(restrictedByPreset);
  assert.equal(restrictedByPreset.has('create_page'), false);
  assert.equal(restrictedByPreset.has('edit_page'), false);
});

test('applyRuleToolGuardrails enforces create_only without widening agent permissions', () => {
  const createOnlyStyle: OutputStyle = {
    id: 'style-create',
    name: '只新建不覆盖',
    description: '',
    instructions: '',
    writeMode: 'create_only',
  };
  const restricted = applyRuleToolGuardrails(null, ALL_TOOLS, createOnlyStyle, null);
  assert.ok(restricted);
  assert.equal(restricted.has('create_page'), true);
  assert.equal(restricted.has('get_page'), true);
  assert.equal(restricted.has('edit_page'), false);
  assert.equal(restricted.has('patch_blocks'), false);
  assert.equal(restricted.has('trash_page'), false);

  // Never widens beyond a narrower baseAllowed set
  const narrowBase = new Set(['get_page', 'search_workspace']);
  const stillNarrow = applyRuleToolGuardrails(narrowBase, ALL_TOOLS, createOnlyStyle, null);
  assert.ok(stillNarrow);
  assert.equal(stillNarrow.has('create_page'), false);
  assert.equal(stillNarrow.has('get_page'), true);
});

test('mergeRuleContextScope merges project knowledge and preset target page without duplicates', () => {
  const { store, folder, refNote } = createTestStore();
  const project: WorkspaceProject = {
    id: 'proj-1',
    name: '产品思考',
    icon: 'folder',
    description: '',
    instructions: '',
    knowledgePageIds: [refNote.id, 'non-existent-id'],
    defaultParentPageId: folder.id,
    createdAt: '2026-12-09T00:00:00Z',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const preset: RulePreset = {
    id: 'preset-1',
    name: '周报',
    icon: 'file-text',
    description: '',
    promptInstruction: '',
    targetPageId: folder.id,
    writePolicy: 'append_target',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const merged = mergeRuleContextScope(
    { mode: 'page', pageIds: [refNote.id] },
    project,
    preset,
    store,
  );
  assert.deepEqual(merged.pageIds, [refNote.id, folder.id]);
});

test('compileRuleContract compiles 4 layers and switches between Level 1 index and Level 2 active preset', () => {
  const { store, folder, refNote } = createTestStore();
  const project: WorkspaceProject = {
    id: 'proj-weekly',
    name: '周复盘',
    icon: 'folder',
    description: '每周节奏复盘',
    instructions: '所有指标保留百分比两位小数。',
    knowledgePageIds: [refNote.id],
    defaultParentPageId: folder.id,
    createdAt: '2026-12-09T00:00:00Z',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const preset: RulePreset = {
    id: 'preset-weekly',
    name: '周报归档',
    icon: 'file-text',
    description: '标准周报',
    triggerHint: '整理周报或周复盘时',
    promptInstruction: '提炼本周产出、阻塞与下周计划',
    structureOutline: ['本周完成', '核心问题', '下周行动'],
    titleTemplate: '{{date}} 周报 - {{topic}}',
    targetParentPageId: folder.id,
    writePolicy: 'create_new',
    updatedAt: '2026-12-09T00:00:00Z',
  };
  const style: OutputStyle = {
    id: 'style-concise',
    name: '精简直答',
    description: '',
    instructions: '结论先行，每条不超过 40 字。',
    writeMode: 'inherit',
  };

  const now = new Date('2026-12-09T10:00:00Z');

  // Active preset -> Level 2 full contract
  const activeContract = compileRuleContract({
    store,
    globalRules: '禁止寒暄，中文使用全角标点。',
    project,
    preset,
    style,
    availablePresets: [preset],
    now,
    timeZone: 'Asia/Shanghai',
  });
  assert.match(activeContract, /全局固定规则/);
  assert.match(activeContract, /禁止寒暄/);
  assert.match(activeContract, /当前项目空间：周复盘/);
  assert.match(activeContract, new RegExp(folder.id));
  assert.match(activeContract, /核心术语表/);
  assert.match(activeContract, /已激活固定规则模板：周报归档/);
  assert.match(activeContract, /2026-12-09 周报 - \{\{topic\}\}/);
  assert.match(activeContract, /1\. 本周完成/);
  assert.match(activeContract, /当前输出风格：精简直答/);

  // No active preset -> Level 1 progressive discovery index
  const passiveContract = compileRuleContract({
    store,
    project,
    preset: null,
    style,
    availablePresets: [preset],
    now,
    timeZone: 'Asia/Shanghai',
  });
  assert.match(passiveContract, /可用个人规则模板目录/);
  assert.match(passiveContract, /周报归档（适用：整理周报或周复盘时）/);
  assert.doesNotMatch(passiveContract, /已激活固定规则模板/);
});

test('project context never drops explicit references when adding knowledge', () => {
  const { store, folder, refNote } = createTestStore();
  const ids = Array.from({ length: 21 }, (_, i) => store.createPage({ title: '测试页' + i }).id);
  const project = store.upsertProject({ name: '项目', knowledgePageIds: [refNote.id, folder.id] });
  assert.deepEqual(mergeRuleContextScope({ mode: 'page', pageIds: ids }, project, null, store).pageIds, ids);
});
