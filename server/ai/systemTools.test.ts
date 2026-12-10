import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceStore } from '../db/store';
import { executeWorkspaceTool } from './tools';
import { createApiApp } from '../app';
import { AgentOrchestrator } from './orchestrator';
import { ProviderSettings } from './providerSettings';
import { AttachmentService } from '../files/attachments';
import { parseAttachment } from '../files/parse';

test('AI can create, inspect, list, update, bind threads, and safely delete Projects via high-level and canonical tools', async () => {
  const store = new WorkspaceStore();
  const folder = store.createPage({ title: '播客笔记库' });
  const refNote = store.createPage({ title: '输出规范' });
  const thread = store.createThread({ title: '测试对话', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });

  // Create a project via manage_workspace(save_project)
  const created = await executeWorkspaceTool(
    store,
    'manage_workspace',
    {
      action: 'save_project',
      name: 'YouTube 播客助理',
      description: '自动提取播客字幕并结构化沉淀笔记',
      instructions: '先给核心观点，再按章节展开，默认存到播客笔记库',
      knowledge_page_ids: [refNote.id],
      default_parent_page_id: folder.id,
      permission: 'create_only',
      pinned: true,
    },
    { runId: 'sys-1', toolCallId: 'c1', userInstruction: '帮我新建一个 YouTube 播客助理项目空间' },
  );
  assert.equal(created.receipt.status, 'success');
  const projectId = String(created.modelOutput.project_id);
  assert.ok(projectId.startsWith('proj-'));
  assert.equal(created.modelOutput.permission, 'create_only');

  // Query projects via workspace_query(list_projects / get_project)
  const listed = await executeWorkspaceTool(
    store,
    'workspace_query',
    { action: 'list_projects' },
    { runId: 'sys-1', toolCallId: 'c2', userInstruction: '看看有哪些项目空间' },
  );
  assert.equal(listed.receipt.status, 'success');
  const projects = listed.modelOutput.projects as Array<{ id: string; name: string; permission: string }>;
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, 'YouTube 播客助理');
  assert.equal(projects[0].permission, 'create_only');

  // Bind current thread to the created project & switch permission via update_thread
  const bound = await executeWorkspaceTool(
    store,
    'manage_workspace',
    { action: 'update_thread', thread_id: thread.id, project_id: projectId, permission: 'read_only' },
    { runId: 'sys-1', toolCallId: 'c3', userInstruction: '把这个对话归到 YouTube 播客助理项目里并设为只读' },
  );
  assert.equal(bound.receipt.status, 'success');
  assert.equal(store.getThread(thread.id)?.projectId, projectId);
  assert.equal(store.getThread(thread.id)?.styleId, 'style-read-only');

  const detail = await executeWorkspaceTool(
    store,
    'workspace_query',
    { action: 'get_project', project_id: projectId },
    { runId: 'sys-1', toolCallId: 'c4', userInstruction: '查看项目详情' },
  );
  assert.equal(detail.receipt.status, 'success');
  assert.equal((detail.modelOutput.threads as Array<{ id: string }>).length, 1);

  // Ambiguous deletion turns into confirmation card
  const pendingDelete = await executeWorkspaceTool(
    store,
    'manage_workspace',
    { action: 'delete_project', project_id: projectId },
    { runId: 'sys-1', toolCallId: 'c5', userInstruction: '删掉那个项目' },
  );
  assert.equal(pendingDelete.receipt.status, 'pending_confirmation');
  assert.ok(store.getProject(projectId), 'project stays intact until confirmed');

  // Deleting a project cannot be undone (its instructions, knowledge list and presets go with it), so even an
  // explicit, named request only produces a card. "移除这条对话" style substring matches used to delete directly.
  const named = await executeWorkspaceTool(
    store,
    'manage_workspace',
    { action: 'delete_project', project_id: projectId },
    { runId: 'sys-1', toolCallId: 'c6', userInstruction: '删除项目 YouTube 播客助理' },
  );
  assert.equal(named.receipt.status, 'pending_confirmation');
  assert.ok(store.getProject(projectId));
  const deleted = await executeWorkspaceTool(store, 'delete_project', { project_id: projectId },
    { runId: 'confirm-c6', toolCallId: 'confirmed', userInstruction: '用户确认执行', confirmed: true, source: 'user' });
  assert.equal(deleted.receipt.status, 'success');
  assert.equal(store.getProject(projectId), null);
  assert.equal(store.getThread(thread.id)?.projectId, null);
});

test('AI can read/update global personal preferences and chain project creation + UI navigation in workspace_batch', async () => {
  const store = new WorkspaceStore();
  const updated = await executeWorkspaceTool(
    store,
    'manage_workspace',
    { action: 'update_settings', global_rules: '全程使用简洁中文，先给结论再展开要点。' },
    { runId: 'sys-2', toolCallId: 's1', userInstruction: '记住我的个人偏好：全程使用简洁中文，先给结论再展开要点' },
  );
  assert.equal(updated.receipt.status, 'success');
  assert.equal(store.getGlobalRules(), '全程使用简洁中文，先给结论再展开要点。');

  const settings = await executeWorkspaceTool(
    store,
    'workspace_query',
    { action: 'get_settings' },
    { runId: 'sys-2', toolCallId: 's2', userInstruction: '查看我的个人偏好' },
  );
  assert.equal(settings.modelOutput.global_rules, '全程使用简洁中文，先给结论再展开要点。');

  const batched = await executeWorkspaceTool(
    store,
    'workspace_batch',
    {
      steps: [
        {
          tool: 'manage_workspace',
          args: { action: 'save_project', name: '产品周报助理', instructions: '每周五自动汇总本周进展与风险' },
        },
        {
          tool: 'manage_workspace',
          args: { action: 'navigate', nav_action: 'open_project', project_id: '$prev.project_id' },
        },
      ],
    },
    { runId: 'sys-2', toolCallId: 'b1', userInstruction: '建一个产品周报助理项目并帮我打开' },
  );
  assert.equal(batched.receipt.status, 'success');
  assert.equal(batched.receipt.workspaceChanged, true);
  assert.equal(batched.receipt.clientAction?.type, 'open_project');

  // Backup export & restore preserves projects and globalRules
  const exported = store.exportWorkspace().data;
  const fresh = new WorkspaceStore();
  fresh.replaceDatabase(exported);
  assert.equal(fresh.getGlobalRules(), '全程使用简洁中文，先给结论再展开要点。');
  assert.equal(fresh.listProjects().length, 1);
  assert.equal(fresh.listProjects()[0].name, '产品周报助理');
});

test('Backend /api/health, reverse-proxy Origin verification, and HTTPS iframe cookie attributes work cleanly', async () => {
  const store = new WorkspaceStore();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const app = createApiApp({
    store,
    blobs,
    orchestrator: new AgentOrchestrator(store, () => ({})),
    providers: { read: () => ({}) } as unknown as ProviderSettings,
    attachments: new AttachmentService(store, blobs, parseAttachment),
    scheduleWork: async () => {},
    accessCode: () => 'secret-pass-123',
    requireAuthentication: true,
  });

  // /api/health succeeds without auth cookie
  const health = await app.request('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, status: 'healthy' });

  // Cross-origin POST is rejected with 403
  const evil = await app.request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Host: 'localhost:3000' },
    body: JSON.stringify({ code: 'secret-pass-123' }),
  });
  assert.equal(evil.status, 403);

  // HTTPS reverse-proxied POST matching X-Forwarded-Host succeeds and sets SameSite=None; Secure; HttpOnly
  const proxiedLogin = await app.request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://preview.example.run.app',
      'X-Forwarded-Host': 'preview.example.run.app',
      'X-Forwarded-Proto': 'https',
    },
    body: JSON.stringify({ code: 'secret-pass-123' }),
  });
  assert.equal(proxiedLogin.status, 200);
  const setCookie = proxiedLogin.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=None/i);
});

test('an ask-first run requires confirmation for edits and enforces the project filing location', async (t) => {
  const store = new WorkspaceStore();
  const folder = store.createPage({ title: '项目归档' });
  const original = store.createPage({ title: '待编辑', parentId: folder.id });
  const project = store.upsertProject({ name: '项目规则', defaultParentPageId: folder.id });
  const preset = store.upsertRulePreset({ name: '先看后写', promptInstruction: '先给方案', writePolicy: 'ask_first' });
  const modelRef = 'openai_compatible:fixture';
  const orchestrator = new AgentOrchestrator(store, () => ({ openai_compatible: { apiKey: 'fixture', endpoint: 'https://fixture.example/v1' } }));
  const editArgs = { page_id: original.id, base_revision: original.revision, title: '改名后', append_markdown: '追加内容' };
  let call: { name: string; arguments: string } | null = null;
  t.mock.method(globalThis, 'fetch', async () => {
    const toolCall = call;
    call = null;
    const delta = toolCall
      ? { tool_calls: [{ index: 0, id: 'fixture-call', function: toolCall }] }
      : { content: '完成' };
    const data = JSON.stringify({ choices: [{ delta, finish_reason: toolCall ? 'tool_calls' : 'stop' }] });
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });

  const run = async (requestId: string, prompt: string, name: string, args: object, presetId?: string) => {
    call = { name, arguments: JSON.stringify(args) };
    const { runId } = orchestrator.startRun({
      requestId, prompt, modelRef, projectId: project.id, presetId, agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] },
    });
    await orchestrator.processQueue();
    return orchestrator.getRun(runId)!.receipts[0];
  };

  const pending = await run('ask-first-edit', '请修改现有笔记', 'edit_page', editArgs, preset.id);
  assert.equal(pending.status, 'pending_confirmation');
  assert.equal(store.getPage(original.id)?.title, '待编辑');
  assert.equal(store.getPage(original.id)?.revision, original.revision);
  const confirmed = await executeWorkspaceTool(store, pending.toolName, pending.pendingArgs!, {
    runId: 'confirm-edit', toolCallId: 'confirmed', userInstruction: '用户确认执行', confirmed: true,
  });
  assert.equal(confirmed.receipt.status, 'success');
  assert.equal(store.getPage(original.id)?.title, '改名后');
  assert.ok(store.getPage(original.id)?.blocks.some((block) => block.content.includes('追加内容')));

  const filed = await run('default-project-folder', '请新建一篇笔记', 'create_page', { title: '默认归档' });
  assert.equal(store.getPageMeta(filed.pageId!)?.parentId, folder.id);
  const root = await run('explicit-root-folder', '请在根目录新建一篇笔记', 'create_page', { title: '根目录笔记', parent_id: '' });
  assert.equal(store.getPageMeta(root.pageId!)?.parentId, null);
});

test('independent project knowledge changes compose and remain idempotent', () => {
  const store = new WorkspaceStore();
  const first = store.createPage({ title: '甲' });
  const second = store.createPage({ title: '乙' });
  const project = store.upsertProject({ name: '参考笔记' });
  store.setProjectKnowledgePage(project.id, first.id, true);
  store.setProjectKnowledgePage(project.id, second.id, true);
  store.setProjectKnowledgePage(project.id, second.id, true);
  assert.deepEqual(store.getProject(project.id)?.knowledgePageIds, [first.id, second.id]);
  store.setProjectKnowledgePage(project.id, first.id, false);
  assert.deepEqual(store.getProject(project.id)?.knowledgePageIds, [second.id]);
});
