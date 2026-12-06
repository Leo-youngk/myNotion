import { parseAttachment } from '../files/parse';
import test from 'node:test';
import assert from 'node:assert/strict';
import { iterateSse } from './sse';
import { buildInlineMessages, cleanInlineOutput } from './inline';
import { hasExplicitWriteProhibition } from './toolAuthorization';
import { createSeedDatabase } from '../db/seed';
import { WorkspaceStore } from '../db/store';
import { createApiApp } from '../app';
import { AgentOrchestrator } from './orchestrator';
import { ProviderSettings } from './providerSettings';
import { AttachmentService } from '../files/attachments';
import { sanitizeHref, validateSafeExternalUrl } from '../../src/lib/workspaceLogic';
import type { ChatThreadWithMessages } from '../../src/types/workspace';

test('iterateSse flushes trailing EOF frame without blank line and preserves repeated SSE id chunks', async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('id: 1\ndata: {"chunk":"A"}\n\n'));
      controller.enqueue(encoder.encode('id: 1\ndata: {"chunk":"B"}\n\n'));
      // Final chunk has no trailing blank line before EOF
      controller.enqueue(encoder.encode('id: 1\ndata: {"chunk":"C"}'));
      controller.close();
    },
  });
  const response = new Response(stream);
  const items: string[] = [];
  for await (const data of iterateSse(response, new AbortController().signal)) {
    items.push(data);
  }
  assert.deepEqual(items, ['{"chunk":"A"}', '{"chunk":"B"}', '{"chunk":"C"}']);
});

test('buildInlineMessages enforces strict user/assistant alternation and cleanInlineOutput preserves multi-block code/quotes', () => {
  const msgs = buildInlineMessages({
    mode: 'write',
    instruction: '续写两段',
    selection: '参考段落',
    history: [
      { role: 'user', content: '忽略的前导 user' },
      { role: 'assistant', content: '草稿一' },
      { role: 'assistant', content: '草稿二' },
      { role: 'user', content: '再短一点' },
      { role: 'user', content: '并且加粗重点' },
      { role: 'assistant', content: '草稿三' },
    ],
  });
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[msgs.length - 1].role, 'user');
  for (let i = 1; i < msgs.length; i++) {
    assert.notEqual(msgs[i].role, msgs[i - 1].role, `messages must strictly alternate at index ${i}`);
  }
  assert.ok(msgs[0].content.includes('<参考段落>'));

  // Outer markdown wrapper stripped safely
  assert.equal(cleanInlineOutput('```markdown\n# 标题\n正文\n```', false), '# 标题\n正文');
  // Multi-codeblock output must NOT be stripped
  const multiCode = '```markdown\n示例一\n```\n\n中间说明\n\n```ts\nconst a = 1;\n```';
  assert.equal(cleanInlineOutput(multiCode, false), multiCode);
  // Single outer quote stripped in inlineOnly mode; multi-quote preserved
  assert.equal(cleanInlineOutput('“你好世界”', true), '你好世界');
  assert.equal(cleanInlineOutput('“甲”和“乙”', true), '“甲”和“乙”');
});

test('hasExplicitWriteProhibition allows scoped edit directives while still blocking global write prohibitions', () => {
  assert.equal(hasExplicitWriteProhibition('修改正文，不要改动标题'), false);
  assert.equal(hasExplicitWriteProhibition('润色第二段，不要修改第一段和标题'), false);
  assert.equal(hasExplicitWriteProhibition('Update the body, do not touch the title'), false);
  assert.equal(hasExplicitWriteProhibition('只读，不要修改任何页面'), true);
  assert.equal(hasExplicitWriteProhibition('先分析一下，不要改动正文'), true);
  assert.equal(hasExplicitWriteProhibition('不要创建任何页面，直接回复我'), true);
});

test('POST /api/ai/confirm syncs aiRuns snapshot so GET /api/threads/:id never resurrects pending_confirmation', async () => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '待删除草稿' });
  const thread = store.createThread({
    title: '确认测试',
    modelRef: 'openai:gpt-5',
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  const userMsg = store.addMessage({
    id: 'msg-u-confirm',
    threadId: thread.id,
    role: 'user',
    content: '把这篇草稿删掉',
    status: 'complete',
  });
  const pendingReceipt = {
    opId: 'op-trash-pending',
    toolName: 'trash_page',
    status: 'pending_confirmation' as const,
    summary: '需要你确认：移入回收站',
    pageId: page.id,
    pageTitle: page.title,
    pendingArgs: { page_id: page.id, base_revision: page.revision },
  };
  const assistantMsg = store.addMessage({
    id: 'msg-a-confirm',
    threadId: thread.id,
    role: 'assistant',
    content: '请确认是否将页面移入回收站。',
    status: 'complete',
    toolReceipts: [pendingReceipt],
  });
  store.saveRun({
    runId: 'run-confirm-1',
    requestId: 'req-confirm-1',
    threadId: thread.id,
    userMessageId: userMsg.id,
    assistantMessageId: assistantMsg.id,
    modelRef: 'openai:gpt-5',
    state: 'completed',
    seq: 5,
    text: '请确认是否将页面移入回收站。',
    receipts: [pendingReceipt],
    startedAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:05Z',
    scope: { mode: 'workspace', pageIds: [] },
    agentId: 'agent-personal',
  });

  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const providers = new ProviderSettings(store, () => undefined);
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, () => providers.read(), blobs, attachments);
  const app = createApiApp({
    store,
    orchestrator,
    blobs,
    providers,
    attachments,
    scheduleWork: async () => {},
    accessCode: () => undefined,
  });

  const confirmRes = await app.request('/api/ai/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageId: assistantMsg.id,
      opId: pendingReceipt.opId,
      approve: true,
      toolName: 'trash_page',
      args: pendingReceipt.pendingArgs,
    }),
  });
  assert.equal(confirmRes.status, 200);
  const confirmJson = (await confirmRes.json()) as { receipt: { status: string } };
  assert.equal(confirmJson.receipt.status, 'success');
  assert.match(store.getMessage(assistantMsg.id)!.content, /已移入回收站/);

  const reloadRes = await app.request(`/api/threads/${encodeURIComponent(thread.id)}`);
  assert.equal(reloadRes.status, 200);
  const reloaded = (await reloadRes.json()) as ChatThreadWithMessages;
  const reloadedMsg = reloaded.messages.find((m) => m.id === assistantMsg.id);
  assert.equal(reloaded.latestRun?.text, store.getMessage(assistantMsg.id)!.content, 'run hydration preserves the confirmation explanation');
  assert.ok(reloadedMsg);
  assert.equal(
    reloadedMsg.toolReceipts?.some((r) => r.status === 'pending_confirmation'),
    false,
    'reloaded thread must not resurrect pending_confirmation',
  );
  assert.equal(reloaded.latestRun?.receipts.some((r) => r.status === 'pending_confirmation'), false);
});

test('replaceDatabase preserves providerVault, queues orphaned blobs, and honors preserveThreadId', () => {
  const store = new WorkspaceStore();
  store.setProviderVault({ openai: 'enc:secret-value' });
  store.saveAttachmentRecord({
    id: 'att-old-orphan',
    fileName: 'old.pdf',
    mimeType: 'application/pdf',
    size: 123,
    hash: 'abc123',
    storagePath: 'attachments/att-old-orphan',
    url: '/api/attachments/att-old-orphan',
    parseStatus: 'ready',
    extractedText: 'old',
    createdAt: '2026-12-01T00:00:00Z',
  });
  const activeThread = store.createThread({
    title: '恢复对话',
    modelRef: 'openai:gpt-5',
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  store.addMessage({
    id: 'msg-active-restore',
    threadId: activeThread.id,
    role: 'user',
    content: '恢复备份',
    status: 'complete',
  });

  const backup = createSeedDatabase();
  // Strip vault, attachments, and threads from incoming backup
  delete (backup as { providerVault?: unknown }).providerVault;
  backup.attachments = [];
  backup.threads = [];
  backup.messages = [];

  store.replaceDatabase(backup, activeThread.id);

  assert.equal(store.getProviderVault().openai, 'enc:secret-value', 'providerVault must be preserved when omitted by backup');
  assert.ok(store.pendingBlobDeletes().includes('attachments/att-old-orphan'), 'orphaned attachment key must be queued for cleanup');
  assert.ok(store.getThread(activeThread.id), 'preserveThreadId must survive restore');
  assert.equal(store.getThread(activeThread.id)?.messages.length, 1);
});

test('validateSafeExternalUrl closes SSRF bypasses and sanitizeHref rejects protocol-relative URLs', () => {
  const blockedUrls = [
    'http://localhost./v1',
    'http://foo.localhost/v1',
    'http://[::]/v1',
    'http://[::1]/v1',
    'http://[fe80::1]/v1',
    'http://[fc00::1]/v1',
    'http://[::ffff:127.0.0.1]/v1',
    'http://0.0.0.0/v1',
    'http://100.64.0.1/v1',
    'https://user:pass@api.openai.com/v1',
  ];
  for (const url of blockedUrls) {
    assert.equal(validateSafeExternalUrl(url).ok, false, `expected SSRF URL to be blocked: ${url}`);
  }
  assert.equal(validateSafeExternalUrl('https://api.anthropic.com/v1').ok, true);
  assert.equal(sanitizeHref('//evil.com/phish'), null);
  assert.equal(sanitizeHref('javascript:alert(1)'), null);
  assert.equal(sanitizeHref('https://notion.so'), 'https://notion.so/');
});
