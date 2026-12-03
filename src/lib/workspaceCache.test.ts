import test from 'node:test';
import assert from 'node:assert/strict';
import type { BootstrapPayload, ChatMessage, ChatThreadWithMessages } from '../types/workspace';
import {
  computeVisibleMessageWindow,
  hasBootstrapChanged,
  mergeThreadMessages,
  mergeThreadRecord,
} from './workspaceCache';
import { WorkspaceStore } from '../../server/db/store';
import { createApiApp } from '../../server/app';
import { AgentOrchestrator } from '../../server/ai/orchestrator';
import { ProviderSettings } from '../../server/ai/providerSettings';
import { AttachmentService } from '../../server/files/attachments';

function msg(overrides: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    threadId: 'thread-1',
    role: 'assistant',
    content: '',
    status: 'complete',
    createdAt: '2026-12-02T00:00:00Z',
    ...overrides,
  };
}

test('mergeThreadMessages never truncates fresher streaming/local replies and respects compaction', () => {
  const local: ChatMessage[] = [
    msg({ id: 'u1', role: 'user', content: '一起读《人类简史》', createdAt: '2026-12-02T00:00:01Z' }),
    msg({ id: 'a1', role: 'assistant', content: '好的，我们从认知革命开始拆解...', status: 'streaming', createdAt: '2026-12-02T00:00:02Z' }),
  ];
  const staleServer: ChatMessage[] = [
    msg({ id: 'u1', role: 'user', content: '一起读《人类简史》', createdAt: '2026-12-02T00:00:01Z' }),
    msg({ id: 'a1', role: 'assistant', content: '', status: 'streaming', createdAt: '2026-12-02T00:00:02Z' }),
  ];

  const mergedStreaming = mergeThreadMessages(local, staleServer);
  assert.equal(mergedStreaming.length, 2);
  assert.equal(mergedStreaming[1].content, '好的，我们从认知革命开始拆解...');
  assert.equal(mergedStreaming[1].status, 'streaming');

  // Terminal server update promotes status and richer text
  const completeServer: ChatMessage[] = [
    msg({ id: 'u1', role: 'user', content: '一起读《人类简史》', createdAt: '2026-12-02T00:00:01Z' }),
    msg({ id: 'a1', role: 'assistant', content: '好的，我们从认知革命开始拆解，先看三个核心问题。', status: 'complete', createdAt: '2026-12-02T00:00:02Z' }),
  ];
  const mergedComplete = mergeThreadMessages(local, completeServer);
  assert.equal(mergedComplete[1].status, 'complete');
  assert.equal(mergedComplete[1].content, '好的，我们从认知革命开始拆解，先看三个核心问题。');

  // Compaction replaces timeline cleanly
  const compacted: ChatMessage[] = [
    msg({ id: 'sys-1', role: 'system', content: '上下文摘要', status: 'complete', compactedMessages: completeServer, createdAt: '2026-12-02T00:01:00Z' }),
  ];
  const mergedCompacted = mergeThreadMessages(mergedComplete, compacted);
  assert.equal(mergedCompacted.length, 1);
  assert.equal(mergedCompacted[0].id, 'sys-1');
});

test('mergeThreadRecord preserves latestRun and newest metadata across SWR updates', () => {
  const base: ChatThreadWithMessages = {
    id: 'thread-1',
    title: '共读笔记',
    modelRef: 'gemini:gemini-2.5-pro',
    agentId: 'agent-deep-chat',
    scope: { mode: 'workspace', pageIds: [] },
    pinned: false,
    draft: '',
    state: 'streaming',
    linkedPageId: null,
    createdAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:05Z',
    messages: [msg({ id: 'u1', role: 'user', content: '你好', createdAt: '2026-12-02T00:00:01Z' })],
  };
  const incoming: ChatThreadWithMessages = {
    ...base,
    state: 'idle',
    updatedAt: '2026-12-02T00:00:10Z',
    messages: [
      msg({ id: 'u1', role: 'user', content: '你好', createdAt: '2026-12-02T00:00:01Z' }),
      msg({ id: 'a1', role: 'assistant', content: '你好！今天想探讨什么？', createdAt: '2026-12-02T00:00:06Z' }),
    ],
    latestRun: null,
  };
  const merged = mergeThreadRecord(base, incoming);
  assert.equal(merged.state, 'idle');
  assert.equal(merged.messages.length, 2);
  assert.equal(merged.latestRun, null);
});

test('computeVisibleMessageWindow windows long threads cleanly while keeping short ones full', () => {
  assert.deepEqual(computeVisibleMessageWindow(10, 28), { startIndex: 0, hiddenCount: 0 });
  assert.deepEqual(computeVisibleMessageWindow(28, 28), { startIndex: 0, hiddenCount: 0 });
  assert.deepEqual(computeVisibleMessageWindow(100, 28), { startIndex: 72, hiddenCount: 72 });
  assert.deepEqual(computeVisibleMessageWindow(100, 58), { startIndex: 42, hiddenCount: 42 });
});

test('hasBootstrapChanged detects cursor, thread, page, and agent mutations without JSON.stringify', () => {
  const sample: BootstrapPayload = {
    user: { initial: 'L', name: '个人工作区' },
    theme: 'dark',
    pages: [],
    trashedPages: [],
    threads: [
      {
        id: 't1',
        title: '第一条对话',
        modelRef: 'openai:gpt-5',
        agentId: 'agent-deep-chat',
        scope: { mode: 'workspace', pageIds: [] },
        pinned: false,
        draft: '',
        state: 'idle',
        linkedPageId: null,
        createdAt: '2026-12-02T00:00:00Z',
        updatedAt: '2026-12-02T00:00:01Z',
      },
    ],
    recent: [],
    agents: [],
    providers: [],
    defaultModelRef: 'openai:gpt-5',
    fastModelRef: '',
    eventCursor: 12,
  };

  const clone = structuredClone(sample);
  assert.equal(hasBootstrapChanged(sample, clone), false);

  const cursorMoved = structuredClone(sample);
  cursorMoved.eventCursor = 13;
  assert.equal(hasBootstrapChanged(sample, cursorMoved), true);

  const renamedThread = structuredClone(sample);
  renamedThread.threads[0].title = '重命名后的对话';
  assert.equal(hasBootstrapChanged(sample, renamedThread), true);

  const modelChanged = structuredClone(sample);
  modelChanged.threads[0].modelRef = 'anthropic:claude-sonnet-4';
  assert.equal(hasBootstrapChanged(sample, modelChanged), true);

  const providerAdded = structuredClone(sample);
  providerAdded.providers = [
    {
      id: 'openai',
      name: 'OpenAI',
      protocol: 'openai_compatible',
      baseUrlDisplay: 'https://api.openai.com/v1',
      envVarHint: 'OPENAI_API_KEY',
      configured: true,
      models: [],
    },
  ];
  assert.equal(hasBootstrapChanged(sample, providerAdded), true);
});

test('mergeThreadMessages handles second compaction cleanly and prefers terminal receipts over pending_confirmation', () => {
  const firstCompacted: ChatMessage[] = [
    msg({ id: 'sys-1', role: 'system', content: '第一次摘要', compactedMessages: [msg({ id: 'u1', role: 'user', content: '旧1' })] }),
    msg({ id: 'u2', role: 'user', content: '新问题' }),
  ];
  const secondCompacted: ChatMessage[] = [
    msg({ id: 'sys-2', role: 'system', content: '第二次摘要', compactedMessages: firstCompacted }),
  ];
  const merged = mergeThreadMessages(firstCompacted, secondCompacted);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'sys-2');

  const localConfirmed: ChatMessage[] = [
    msg({
      id: 'a-confirm',
      status: 'complete',
      content: '已处理',
      toolReceipts: [{ opId: 'confirm-op1:confirmed', toolName: 'trash_page', status: 'success', summary: '已移入回收站' }],
    }),
  ];
  const stalePending: ChatMessage[] = [
    msg({
      id: 'a-confirm',
      status: 'complete',
      content: '已处理',
      toolReceipts: [{ opId: 'op1', toolName: 'trash_page', status: 'pending_confirmation', summary: '待确认' }],
    }),
  ];
  const mergedReceipts = mergeThreadMessages(localConfirmed, stalePending);
  assert.equal(mergedReceipts[0].toolReceipts?.length, 1);
  assert.equal(mergedReceipts[0].toolReceipts?.[0].status, 'success');
});

test('GET /api/threads/:id embeds latestRun and hydrates live streaming text in a single O(1) request', async () => {
  const store = new WorkspaceStore();
  const thread = store.createThread({
    title: '深度探讨',
    modelRef: 'gemini:gemini-2.5-pro',
    agentId: 'agent-deep-chat',
    scope: { mode: 'workspace', pageIds: [] },
  });
  const userMsg = store.addMessage({
    id: 'msg-u-live',
    threadId: thread.id,
    role: 'user',
    content: '拆解这本书的核心论证',
    status: 'complete',
  });
  const assistantMsg = store.addMessage({
    id: 'msg-a-live',
    threadId: thread.id,
    role: 'assistant',
    content: '', // Not flushed to message table yet while run is active
    status: 'streaming',
    modelRef: 'gemini:gemini-2.5-pro',
    toolReceipts: [],
  });
  store.saveRun({
    runId: 'run-live-1',
    requestId: 'req-live-1',
    threadId: thread.id,
    userMessageId: userMsg.id,
    assistantMessageId: assistantMsg.id,
    modelRef: 'gemini:gemini-2.5-pro',
    state: 'running',
    seq: 4,
    text: '这本书的核心论证分为三层：第一层是制度演化...',
    receipts: [],
    startedAt: '2026-12-02T00:00:00Z',
    updatedAt: '2026-12-02T00:00:03Z',
    scope: { mode: 'workspace', pageIds: [] },
    agentId: 'agent-deep-chat',
  });

  // Also verify WorkspaceStore O(1) indexes reflect mutations immediately
  const pageA = store.createPage({
    title: '索引测试A',
    blocks: [{ parentBlockId: null, type: 'paragraph', content: '内容', props: {} }],
  });
  const pageB = store.createPage({
    title: '索引测试B',
    blocks: [{ parentBlockId: null, type: 'paragraph', content: `引用 [[${pageA.id}|索引测试A]]`, props: {} }],
  });
  const fetchedA = store.getPage(pageA.id);
  assert.equal(fetchedA?.backlinks.length, 1);
  assert.equal(fetchedA?.backlinks[0].pageId, pageB.id);

  const blobs = {
    put: async () => {},
    get: async () => null,
    delete: async () => {},
  };
  const providers = new ProviderSettings(store, () => undefined);
  const { parseAttachment } = await import('../../server/files/parse');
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

  const res = await app.request(`/api/threads/${encodeURIComponent(thread.id)}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as ChatThreadWithMessages;
  assert.ok(body.latestRun, 'latestRun must be embedded in GET /api/threads/:id');
  assert.equal(body.latestRun.runId, 'run-live-1');
  const hydratedAssistant = body.messages.find((m) => m.id === assistantMsg.id);
  assert.ok(hydratedAssistant);
  assert.equal(hydratedAssistant.content, '这本书的核心论证分为三层：第一层是制度演化...');
});
