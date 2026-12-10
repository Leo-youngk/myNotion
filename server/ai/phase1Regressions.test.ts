import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import {
  applyRuleToolGuardrails,
  compileRuleContract,
  shouldForceConfirmWrites,
} from './ruleCompiler';
import {
  DEEP_CHAT_AGENT_ID,
  getAllowedToolNames,
} from './agentProfiles';
import {
  executeWorkspaceTool,
  getCompactSchemasForAllowed,
  workspaceTools,
} from './tools';
import { buildLedgerContextFrame } from './contextLedger';
import { AgentOrchestrator } from './orchestrator';
import { AttachmentService } from '../files/attachments';
import { parseAttachment } from '../files/parse';
import type { OutputStyle, RulePreset } from '../../src/types/workspace';

const ALL_TOOL_NAMES = workspaceTools.map((t) => t.name);
const COMPAT = { openai_compatible: { endpoint: 'https://compatible.example.org/v1', apiKey: 'fixture' } };
const MODEL = 'openai_compatible:fixture';

function sse(payloads: (object | string)[]) {
  const body = payloads.map((item) => 'data: ' + (typeof item === 'string' ? item : JSON.stringify(item)) + '\n\n').join('');
  return new Response(new TextEncoder().encode(body), { headers: { 'Content-Type': 'text/event-stream' } });
}

const textReply = (text: string) =>
  sse([{ choices: [{ delta: { content: text } }] }, { choices: [{ finish_reason: 'stop' }] }, '[DONE]']);

test('RuleWritePolicy guardrails enforce chat_only, create_new, ask_first and prevent compact schema leaks', async () => {
  const store = new WorkspaceStore();
  const existing = store.createPage({ title: '现有笔记' });

  const chatOnlyPreset: RulePreset = {
    id: 'preset-chat-only',
    name: '纯分析模板',
    icon: '💬',
    description: '只聊不落盘',
    promptInstruction: '输出三点结论',
    writePolicy: 'chat_only',
    updatedAt: '2026-12-01T00:00:00Z',
  };

  const createNewPreset: RulePreset = {
    id: 'preset-create-new',
    name: '新建复盘',
    icon: '📝',
    description: '只能新建',
    promptInstruction: '按固定大纲新建笔记',
    writePolicy: 'create_new',
    updatedAt: '2026-12-01T00:00:00Z',
  };

  const askFirstPreset: RulePreset = {
    id: 'preset-ask-first',
    name: '确认后写',
    icon: '🛡️',
    description: '写入前必须确认',
    promptInstruction: '先确认再写入',
    writePolicy: 'ask_first',
    updatedAt: '2026-12-01T00:00:00Z',
  };

  const readOnlyStyle: OutputStyle = {
    id: 'style-readonly',
    name: '只读',
    description: '只读模式',
    instructions: '不要改稿',
    writeMode: 'read_only',
  };

  // 1) chat_only preset & read_only style block create_page and edit tools, even in compact schema
  const chatOnlyAllowed = applyRuleToolGuardrails(null, ALL_TOOL_NAMES, null, chatOnlyPreset, { webSearchEnabled: true });
  assert.ok(chatOnlyAllowed);
  assert.equal(chatOnlyAllowed.has('create_page'), false);
  assert.equal(chatOnlyAllowed.has('patch_blocks'), false);
  assert.equal(chatOnlyAllowed.has('web_search'), true, 'web search stays independent of workspace write policy');

  const compactChatOnly = getCompactSchemasForAllowed(chatOnlyAllowed);
  assert.equal(
    compactChatOnly.openai.some((t) => t.function.name === 'create_page'),
    false,
    'compact schemas must never leak create_page under chat_only',
  );
  assert.equal(
    compactChatOnly.openai.some((t) => t.function.name === 'workspace_mutate'),
    false,
    'compact schemas must never leak workspace_mutate under chat_only',
  );

  const readOnlyAllowed = applyRuleToolGuardrails(null, ALL_TOOL_NAMES, readOnlyStyle, null, { webSearchEnabled: true });
  const compactReadOnly = getCompactSchemasForAllowed(readOnlyAllowed);
  assert.equal(compactReadOnly.openai.some((t) => t.function.name === 'create_page'), false);

  // 2) create_new preset allows create_page but blocks modifying existing pages
  const createOnlyAllowed = applyRuleToolGuardrails(null, ALL_TOOL_NAMES, null, createNewPreset, { webSearchEnabled: true });
  assert.ok(createOnlyAllowed);
  assert.equal(createOnlyAllowed.has('create_page'), true);
  assert.equal(createOnlyAllowed.has('patch_blocks'), false);
  assert.equal(createOnlyAllowed.has('trash_page'), false);

  // 3) ask_first forces confirmation card on create_page and patch_blocks
  assert.equal(shouldForceConfirmWrites(askFirstPreset, null), true);
  assert.equal(shouldForceConfirmWrites(chatOnlyPreset, null), false);
  assert.equal(shouldForceConfirmWrites(askFirstPreset, readOnlyStyle), false);

  const countBeforeConfirm = store.listActivePages().length;
  const askConfirmRes = await executeWorkspaceTool(
    store,
    'create_page',
    { title: '待确认的新笔记' },
    {
      runId: 'run-ask-1',
      toolCallId: 'tc-ask-1',
      userInstruction: '按模板帮我建一篇新笔记',
      ruleContext: { forceConfirmWrites: true, presetWritePolicy: 'ask_first' },
    },
  );
  assert.equal(askConfirmRes.receipt.status, 'pending_confirmation');
  assert.equal(store.listActivePages().length, countBeforeConfirm, 'page is not created until user confirms');

  // Existing page still untouched
  assert.equal(store.getPage(existing.id)?.revision, existing.revision);
});

test('dialogue_notes auto-files create_page into presetTargetParentPageId ?? project.defaultParentPageId', async () => {
  const store = new WorkspaceStore();
  const projectFolder = store.createPage({ title: '投资研究归档夹' });
  const presetFolder = store.createPage({ title: '财报专题夹' });
  const allowedTools = getAllowedToolNames('dialogue_notes');

  // Falls back to project.defaultParentPageId when parent_id omitted
  const inProject = await executeWorkspaceTool(
    store,
    'create_page',
    { title: '微软 Q4 纪要' },
    {
      runId: 'run-proj-file-1',
      toolCallId: 'tc-1',
      userInstruction: '把今天聊的存成笔记',
      allowedTools,
      capabilityProfile: 'dialogue_notes',
      // The orchestrator resolves the folder (template target folder, else project default) into defaultParentPageId.
      defaultParentPageId: projectFolder.id,
    },
  );
  assert.equal(inProject.receipt.status, 'success');
  assert.equal(store.getPage(String(inProject.receipt.pageId))?.parentId, projectFolder.id);

  // Preset targetParentPageId takes priority over project.defaultParentPageId
  const inPreset = await executeWorkspaceTool(
    store,
    'create_page',
    { title: '财报深挖' },
    {
      runId: 'run-proj-file-2',
      toolCallId: 'tc-2',
      userInstruction: '按财报模板保存',
      allowedTools,
      capabilityProfile: 'dialogue_notes',
      defaultParentPageId: presetFolder.id,
    },
  );
  assert.equal(inPreset.receipt.status, 'success');
  assert.equal(store.getPage(String(inPreset.receipt.pageId))?.parentId, presetFolder.id);

  // The chat-only assistant cannot put a new page under any other existing page: that edits the parent (link block).
  const elsewhere = await executeWorkspaceTool(
    store,
    'create_page',
    { title: '随手记', parent_id: projectFolder.id },
    {
      runId: 'run-proj-file-3',
      toolCallId: 'tc-3',
      userInstruction: '把今天聊的存成笔记',
      allowedTools,
      capabilityProfile: 'dialogue_notes',
      defaultParentPageId: presetFolder.id,
    },
  );
  assert.equal(elsewhere.receipt.status, 'success');
  assert.equal(store.getPage(String(elsewhere.receipt.pageId))?.parentId, null);
});

test('context ledger emits explicit [参考笔记读取状态] distinguishing loaded vs unread bound project pages', () => {
  const store = new WorkspaceStore();
  const pages = Array.from({ length: 8 }, (_, idx) =>
    store.createPage({
      title: `研究资料 ${idx + 1}`,
      blocks: [
        {
          type: 'paragraph',
          content: `第 ${idx + 1} 篇研究正文内容。`.repeat(120),
          parentBlockId: null,
          props: {},
        },
      ],
    }),
  );

  const project = store.upsertProject({
    name: '深度投资研究',
    knowledgePageIds: pages.map((p) => p.id),
  });

  const built = buildLedgerContextFrame({
    store,
    prompt: '总结项目资料',
    scope: { mode: 'workspace', pageIds: pages.map((p) => p.id) },
    attachments: [],
    priorMessages: [],
    now: new Date('2026-12-09T12:00:00Z'),
    timeZone: 'Asia/Shanghai',
    projectKnowledgePageIds: project.knowledgePageIds,
  });

  assert.match(built.frame.text, /\[参考笔记读取状态\]/);
  assert.match(built.frame.text, /已完整加载.*研究资料 1/);
  assert.match(built.frame.text, /尚未加载.*研究资料 6/);
  // Contract also tells the model not to claim it read unloaded files
  const contract = compileRuleContract({
    store,
    project,
    now: new Date('2026-12-09T12:00:00Z'),
    timeZone: 'Asia/Shanghai',
  });
  assert.match(contract, /严禁声称已阅读尚未加载的资料/);
});

test('Fast Path does not bypass globalRules or active style instructions', async (t) => {
  const store = new WorkspaceStore();
  store.setGlobalRules('所有回答末尾必须附带一行：［已遵守全局规则］');

  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, () => COMPAT, blobs, attachments);

  const capturedBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init.body)));
    return textReply('你好！［已遵守全局规则］');
  });

  const run = orchestrator.startRun({
    requestId: 'req-fastpath-rules-1',
    prompt: '你好',
    modelRef: MODEL,
    agentId: DEEP_CHAT_AGENT_ID,
    scope: { mode: 'workspace', pageIds: [] },
    timeZone: 'Asia/Shanghai',
  });
  await orchestrator.processQueue();

  assert.equal(capturedBodies.length, 1);
  const systemMsg = capturedBodies[0].messages[0].content;
  assert.match(systemMsg, /已遵守全局规则/, 'globalRules must be injected even for short greeting prompts');
  assert.equal(store.getMessage(run.assistantMessageId)?.content, '你好！［已遵守全局规则］');
});

test('deleteAgent cleans up dangling references in projects and threads, and createProjectKnowledgePage is atomic', () => {
  const store = new WorkspaceStore();
  const customAgent = store.upsertAgent({
    name: '临时分析助手',
    icon: '🧪',
    description: '测试删除清理',
    instructions: '输出要点',
    defaultScope: 'workspace',
  });

  const project = store.upsertProject({
    name: '测试项目',
    defaultAgentId: customAgent.id,
  });
  const thread = store.createThread({
    title: '项目对话',
    modelRef: MODEL,
    scope: { mode: 'workspace', pageIds: [] },
    projectId: project.id,
    agentId: customAgent.id,
  });

  store.deleteAgent(customAgent.id);

  assert.equal(store.getProject(project.id)?.defaultAgentId, null, 'project.defaultAgentId cleared on agent delete');
  assert.notEqual(store.getThread(thread.id)?.agentId, customAgent.id, 'thread.agentId falls back to default agent');

  // Atomic createProjectKnowledgePage creates page + binds to project
  const created = store.createProjectKnowledgePage(project.id, {
    title: '项目核心参考',
    icon: '📑',
  });
  assert.equal(created.page.title, '项目核心参考');
  assert.ok(created.project.knowledgePageIds.includes(created.page.id));

  // Verify 30-page limit rolls back without leaving orphan page
  const extraPages = Array.from({ length: 29 }, (_, idx) => store.createPage({ title: `参考 ${idx + 2}` }));
  store.upsertProject({
    id: project.id,
    name: project.name,
    knowledgePageIds: [created.page.id, ...extraPages.map((p) => p.id)],
  });
  assert.equal(store.getProject(project.id)?.knowledgePageIds.length, 30);

  const countBefore = store.listActivePages().length;
  assert.throws(
    () => store.createProjectKnowledgePage(project.id, { title: '第 31 篇应回滚' }),
    /最多可添加 30 篇/,
  );
  assert.equal(store.listActivePages().length, countBefore, 'failed knowledge page creation must not leave orphan page');
});

test('workspace_batch supports atomic rollback on failure and undo_operation reverts completed batch steps', async () => {
  const store = new WorkspaceStore();
  const countInitial = store.listActivePages().length;

  // 1) Atomic rollback: step 1 creates page, step 2 fails -> step 1 is rolled back
  const rolledBack = await executeWorkspaceTool(
    store,
    'workspace_batch',
    {
      atomic: true,
      steps: [
        { tool: 'create_page', args: { title: '原子批处理测试页' } },
        { tool: 'patch_blocks', args: { page_id: 'page-does-not-exist', base_revision: 1, operations: [] } },
      ],
    },
    {
      runId: 'run-batch-atomic',
      toolCallId: 'tc-batch-1',
      userInstruction: '批量新建并修改页面',
    },
  );
  assert.equal(rolledBack.receipt.status, 'error');
  assert.equal(rolledBack.receipt.batchSummary?.rolledBack, true);
  assert.equal(store.listActivePages().length, countInitial, 'atomic rollback restores workspace state cleanly');

  // 2) Successful batch returns undoOpIds and undo_operation reverts all steps
  const succeeded = await executeWorkspaceTool(
    store,
    'workspace_batch',
    {
      steps: [
        { tool: 'create_page', args: { title: '批处理页 A' } },
        { tool: 'create_page', args: { title: '批处理页 B' } },
      ],
    },
    {
      runId: 'run-batch-ok',
      toolCallId: 'tc-batch-2',
      userInstruction: '批量新建两篇页面',
    },
  );
  assert.equal(succeeded.receipt.status, 'success');
  assert.equal(succeeded.receipt.batchSummary?.completed, 2);
  assert.equal(succeeded.receipt.batchSummary?.total, 2);
  assert.equal(store.listActivePages().length, countInitial + 2);

  const undoRes = await executeWorkspaceTool(
    store,
    'undo_operation',
    { operation_id: succeeded.receipt.opId },
    {
      runId: 'run-batch-undo',
      toolCallId: 'tc-batch-undo',
      userInstruction: '撤销刚才的批量操作',
    },
  );
  assert.equal(undoRes.receipt.status, 'success');
  assert.equal(store.listActivePages().length, countInitial, 'undo_operation reverts every page created in batch');
});
