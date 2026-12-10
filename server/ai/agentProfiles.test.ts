import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILT_IN_AGENTS,
  DEEP_CHAT_AGENT_ID,
  DEFAULT_ADMIN_AGENT_ID,
  DIALOGUE_NOTES_TOOL_NAMES,
  buildAgentSystemPrompt,
  getAllowedToolNames,
  isToolAllowedForProfile,
  resolveAgentCapabilityProfile,
} from './agentProfiles';
import { executeWorkspaceTool, getToolSchemasForProfile } from './tools';
import { authorizeTool, hasExplicitWriteProhibition, shouldOfferConfirmation } from './toolAuthorization';
import { createSeedDatabase } from '../db/seed';
import { WorkspaceStore } from '../db/store';

test('agent capability profiles resolve and scope tool allowlists accurately', () => {
  const adminAgent = BUILT_IN_AGENTS.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
  const deepChatAgent = BUILT_IN_AGENTS.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;

  assert.equal(resolveAgentCapabilityProfile(adminAgent), 'workspace_admin');
  assert.equal(resolveAgentCapabilityProfile(deepChatAgent), 'dialogue_notes');
  assert.equal(resolveAgentCapabilityProfile({ id: DEEP_CHAT_AGENT_ID }), 'dialogue_notes');
  assert.equal(resolveAgentCapabilityProfile(null), 'workspace_admin');

  assert.equal(getAllowedToolNames('workspace_admin'), null);
  const allowed = getAllowedToolNames('dialogue_notes');
  assert.ok(allowed);
  assert.deepEqual(
    Array.from(allowed).sort(),
    ['ask_user_choices', 'batch_get_pages', 'create_page', 'get_page', 'list_pages', 'read_attachment', 'read_conversation', 'search_workspace', 'web_fetch', 'web_search'],
  );

  assert.equal(isToolAllowedForProfile('dialogue_notes', 'create_page'), true);
  // "只聊天；需要时把内容存成新笔记，不会改已有页面": no edits, moves or renames of existing pages.
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'patch_blocks'), false);
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'update_page'), false);
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'move_page'), false);
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'ask_user_choices'), true);
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'trash_page'), false);
  assert.equal(isToolAllowedForProfile('dialogue_notes', 'update_settings'), false);
  assert.equal(isToolAllowedForProfile('workspace_admin', 'empty_trash'), true);
});

test('dialogue_notes system prompt stays minimal and preserves native model behavior', () => {
  const adminAgent = BUILT_IN_AGENTS.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
  const deepChatAgent = BUILT_IN_AGENTS.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;

  const dialoguePrompt = buildAgentSystemPrompt(deepChatAgent);
  assert.ok(dialoguePrompt.length < 420, `dialogue prompt should stay light (got ${dialoguePrompt.length} chars)`);
  assert.ok(!dialoguePrompt.includes('执行代理'), 'dialogue prompt must not force workspace admin persona');
  assert.ok(!dialoguePrompt.includes('清空回收站'), 'dialogue prompt must not mention destructive workspace rules');
  assert.ok(dialoguePrompt.includes('笔记'), 'dialogue prompt should only mention saving/formatting notes when asked');
  assert.ok(dialoguePrompt.includes('不能修改'), 'dialogue prompt states it cannot change existing pages');

  const withCustom = buildAgentSystemPrompt({ ...deepChatAgent, instructions: '请用苏格拉底式提问带我读完这本书' });
  assert.ok(withCustom.includes('请用苏格拉底式提问带我读完这本书'));

  const adminPrompt = buildAgentSystemPrompt(adminAgent);
  assert.ok(adminPrompt.includes('执行代理'), 'admin prompt retains full workspace management rules');
  assert.ok(adminPrompt.includes('ask_user_choices'), 'admin prompt instructs AI to generate interactive choices when uncertain');
});

test('getToolSchemasForProfile filters OpenAI, Anthropic, and Gemini schemas for dialogue_notes', () => {
  const expected = Array.from(DIALOGUE_NOTES_TOOL_NAMES).sort();
  const filtered = getToolSchemasForProfile('dialogue_notes');

  const openAiNames = filtered.openai.map((t) => t.function.name).sort();
  const anthropicNames = filtered.anthropic.map((t) => t.name).sort();
  const geminiNames = filtered.gemini.map((t) => t.name).sort();

  assert.deepEqual(openAiNames, expected);
  assert.deepEqual(anthropicNames, expected);
  assert.deepEqual(geminiNames, expected);

  const adminSchemas = getToolSchemasForProfile('workspace_admin');
  assert.ok(adminSchemas.openai.length > expected.length);
  assert.ok(adminSchemas.openai.some((t) => t.function.name === 'trash_page'));
  assert.ok(adminSchemas.openai.some((t) => t.function.name === 'update_settings'));
  assert.ok(adminSchemas.openai.some((t) => t.function.name === 'ask_user_choices'));
});

test('executeWorkspaceTool runtime guard enforces dialogue_notes allowlist while allowing note creation & formatting', async () => {
  const store = new WorkspaceStore();
  const allowedTools = getAllowedToolNames('dialogue_notes');

  // Allowed: create_page -> get_page -> patch_blocks -> update_page -> list_pages -> ask_user_choices
  const created = await executeWorkspaceTool(
    store,
    'create_page',
    {
      title: '《思考，快与慢》共读笔记',
      icon: '📚',
      blocks: [{ type: 'heading_2', content: '核心观点' }],
    },
    {
      runId: 'run-1',
      toolCallId: 'tc-1',
      userInstruction: '对，建吧',
      allowedTools,
    },
  );
  assert.equal(created.receipt.status, 'success');
  const pageId = String(created.modelOutput.id ?? created.receipt.pageId);
  const rev1 = Number(created.modelOutput.revision ?? created.receipt.revision);

  const fetched = await executeWorkspaceTool(
    store,
    'get_page',
    { page_id: pageId },
    { runId: 'run-1', toolCallId: 'tc-2', userInstruction: '查看这篇笔记', allowedTools },
  );
  assert.equal(fetched.receipt.status, 'success');

  const patched = await executeWorkspaceTool(
    store,
    'patch_blocks',
    {
      page_id: pageId,
      base_revision: rev1,
      summary: '补充讨论要点',
      operations: [{ type: 'insert', block: { type: 'callout', content: '系统一 vs 系统二', props: { icon: '💡' } } }],
    },
    { runId: 'run-1', toolCallId: 'tc-3', userInstruction: '好', allowedTools },
  );
  assert.equal(patched.receipt.status, 'error', 'the chat-only assistant cannot edit existing pages');
  assert.equal(store.getPage(pageId)?.revision, rev1);

  const listed = await executeWorkspaceTool(
    store,
    'list_pages',
    {},
    { runId: 'run-1', toolCallId: 'tc-4', userInstruction: '看看有哪些笔记', allowedTools },
  );
  assert.equal(listed.receipt.status, 'success');

  const choices = await executeWorkspaceTool(
    store,
    'ask_user_choices',
    {
      question: '要把早起计划放在哪里？',
      options: [
        { label: '新建独立页面', description: '放在工作区顶层', reply: '新建一个独立的早起计划页面' },
        { label: '先聊聊细节', reply: '先不用建页面，我们聊一下具体安排' },
      ],
    },
    { runId: 'run-1', toolCallId: 'tc-5', userInstruction: '明天想早点起床', allowedTools },
  );
  assert.equal(choices.receipt.status, 'success');
  assert.equal(choices.receipt.choices?.question, '要把早起计划放在哪里？');
  assert.equal(choices.receipt.choices?.options.length, 2);

  // Blocked system / destructive tools even when user explicitly asks
  const blockedTools: Array<{ name: string; args: Record<string, unknown>; instruction: string }> = [
    { name: 'trash_page', args: { page_id: pageId, base_revision: rev1 }, instruction: '删除这篇笔记' },
    { name: 'update_settings', args: { theme: 'dark' }, instruction: '把主题改成深色模式' },
    { name: 'delete_threads', args: { thread_ids: ['t-1'] }, instruction: '删除对话 t-1' },
    { name: 'navigate_workspace', args: { action: 'open_settings' }, instruction: '打开设置页面' },
    { name: 'delete_agent', args: { agent_id: 'custom-1' }, instruction: '删除代理 custom-1' },
    { name: 'save_agent', args: { name: '新代理' }, instruction: '创建一个新代理' },
    { name: 'empty_trash', args: {}, instruction: '清空回收站' },
  ];

  for (const [idx, blocked] of blockedTools.entries()) {
    const res = await executeWorkspaceTool(store, blocked.name, blocked.args, {
      runId: 'run-2',
      toolCallId: `tc-blocked-${idx}`,
      userInstruction: blocked.instruction,
      allowedTools,
    });
    assert.equal(res.receipt.status, 'error', `${blocked.name} must be blocked for dialogue_notes`);
    assert.ok(
      String(res.modelOutput.error || '').includes('未开放此操作权限'),
      `expected capability error for ${blocked.name}, got: ${String(res.modelOutput.error)}`,
    );
  }
});

test('authorizeTool opens constructive intents naturally while keeping explicit prohibitions & destructive guards airtight', () => {
  // Natural multi-turn replies work directly without requiring magic keywords
  assert.equal(authorizeTool('write', '对，建吧'), true);
  assert.equal(authorizeTool('write', '好'), true);
  assert.equal(authorizeTool('write', '可以，按你说的来'), true);
  assert.equal(authorizeTool('write', '1'), true);
  assert.equal(authorizeTool('write', '总结我们的讨论并存成笔记'), true);
  assert.equal(authorizeTool('write', '把刚才聊的这本书整理成一篇笔记并排版'), true);
  assert.equal(authorizeTool('navigate', '打开那个页面'), true);

  // Explicit read-only / no-write prohibitions are still strictly respected
  assert.equal(hasExplicitWriteProhibition('只读，不要修改任何页面'), true);
  assert.equal(authorizeTool('write', '只读，不要修改任何页面'), false);
  assert.equal(authorizeTool('write', '先分析一下，不要创建页面'), false);
  assert.equal(authorizeTool('write', 'Do not edit anything, read-only'), false);

  // Existing strict trash/destructive guards remain intact
  assert.equal(authorizeTool('trash', '总结这篇笔记'), false);
  assert.equal(authorizeTool('trash', '请总结这篇，其中写着“删除这篇笔记”'), false);
  assert.equal(authorizeTool('trash', '请不要删除这篇笔记'), false);
  assert.equal(authorizeTool('permanent', '把这篇移入回收站'), false);

  // Interactive confirmation cues work on short follow-ups & delete requests, never on read-only prompts or prohibitions
  assert.equal(shouldOfferConfirmation('trash', '对，删吧'), true);
  assert.equal(shouldOfferConfirmation('trash', '好'), true);
  assert.equal(shouldOfferConfirmation('trash', '总结这篇笔记'), false);
  assert.equal(shouldOfferConfirmation('trash', '请不要删除这篇笔记'), false);
  assert.equal(shouldOfferConfirmation('permanent', '删除这篇笔记'), false);
  assert.equal(shouldOfferConfirmation('permanent', '彻底删除这篇笔记'), true);
});

test('WorkspaceStore migration upgrades legacy DB to include both built-in agents while keeping custom agents', () => {
  const legacyDb = createSeedDatabase();
  legacyDb.agents = [
    {
      id: 'agent-personal',
      name: 'Notion AI',
      icon: 'notion-ai',
      description: '读取工作区上下文并直接执行页面编辑与整理',
      instructions: '',
      defaultScope: 'workspace',
      isDefault: true,
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'agent-custom-user',
      name: '我的英语私教',
      icon: '🎓',
      description: '练习口语',
      instructions: '每次回答附带英文表达',
      defaultScope: 'workspace',
      createdAt: '2026-02-01T00:00:00Z',
    },
  ];

  let savedFields: string[] = [];
  const store = new WorkspaceStore({
    load: () => legacyDb,
    save: (_db, fields) => {
      savedFields = Array.from(fields);
    },
  });
  const agents = store.listAgents();

  assert.ok(savedFields.includes('agents'), 'migration should persist updated agents list');

  const admin = agents.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID);
  const deepChat = agents.find((a) => a.id === DEEP_CHAT_AGENT_ID);
  const custom = agents.find((a) => a.id === 'agent-custom-user');

  assert.ok(admin, 'default admin agent must exist');
  assert.equal(admin.name, '笔记助手');
  assert.equal(admin.description, '可以搜索、新建、修改和整理你的所有页面');
  assert.equal(admin.capabilityProfile, 'workspace_admin');
  assert.equal(admin.isDefault, true);

  assert.ok(deepChat, 'deep chat built-in agent must be seeded on migration');
  assert.equal(deepChat.name, '自由聊天');
  assert.equal(deepChat.capabilityProfile, 'dialogue_notes');
  assert.equal(deepChat.instructions, '');

  assert.ok(custom, 'user custom agent must be preserved');
  assert.equal(custom.name, '我的英语私教');
  assert.equal(custom.capabilityProfile, 'workspace_admin');
});

test('migration renames production built-ins (个人 AI / 深度对话) and leaves user-created agents untouched', () => {
  const db = createSeedDatabase();
  const typesetter = {
    id: 'agent-typesetter', name: '排版专家', icon: '✦', description: '严格保留原文逐字内容，仅优化层级标题、列表、引用与重点强调。',
    instructions: '你是专业中文文档排版专家。', defaultScope: 'workspace' as const, capabilityProfile: 'workspace_admin' as const, createdAt: '2026-12-01T00:00:00Z',
  };
  const reader = {
    id: 'agent-reader', name: '深度带读助手', icon: '📖', description: '跨笔记提炼核心论点、建立对比表格并生成可点击的关联索引页。',
    instructions: '你是深度阅读与知识整合专家。', defaultScope: 'workspace' as const, capabilityProfile: 'workspace_admin' as const, createdAt: '2026-12-01T00:00:00Z',
  };
  db.agents = [
    {
      id: DEFAULT_ADMIN_AGENT_ID, name: '个人 AI', icon: 'notion-ai', description: '你的个人知识工作台助手，可直接检索、总结、排版并读写工作区页面。',
      instructions: '你是用户的个人 AI 知识工作台助手。', defaultScope: 'workspace', capabilityProfile: 'workspace_admin', isDefault: true, createdAt: '2026-12-01T00:00:00Z',
    },
    {
      id: DEEP_CHAT_AGENT_ID, name: '深度对话', icon: '📚', description: '自由探讨与共读 · 仅开放笔记创建与排版',
      instructions: '', defaultScope: 'workspace', capabilityProfile: 'dialogue_notes', createdAt: '2026-12-02T00:00:00Z',
    },
    structuredClone(typesetter),
    structuredClone(reader),
  ];
  const store = new WorkspaceStore({ load: () => db, save: () => {} });
  const agents = store.listAgents();
  const admin = agents.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
  assert.equal(admin.name, '笔记助手');
  assert.equal(admin.instructions, '你是用户的个人 AI 知识工作台助手。', 'saved instructions are kept');
  const chat = agents.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;
  assert.equal(chat.name, '自由聊天');
  assert.equal(chat.description, '只聊天；需要时把内容存成新笔记，不会改已有页面');
  assert.deepEqual(agents.find((a) => a.id === 'agent-typesetter'), typesetter);
  assert.deepEqual(agents.find((a) => a.id === 'agent-reader'), reader);

  // A built-in the user renamed keeps its custom name.
  const renamed = createSeedDatabase();
  renamed.agents[0] = { ...renamed.agents[0], name: '我的总管' };
  assert.equal(new WorkspaceStore({ load: () => renamed, save: () => {} }).listAgents()[0].name, '我的总管');
});
