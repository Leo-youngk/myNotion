// C13 (run A's events applied to thread B after a switch) and C14 (sent prompt resurrected as a draft).
// Run: node --import tsx --test src/lib/chatPanelSwitch.test.ts
import { dom, nextFrame, sleep } from './chatTestDom';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import type { AiRunSnapshot, ChatThreadWithMessages } from '../types/workspace';

/** Controllable EventSource: the test decides when (and whether) frames arrive. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static OPEN = 1; static CLOSED = 2; static CONNECTING = 0;
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeEventSource.instances.push(this); }
  addEventListener() {}
  close() { this.closed = true; this.readyState = 2; }
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
}
Object.defineProperty(globalThis, 'EventSource', { value: FakeEventSource, configurable: true, writable: true });
Object.defineProperty(dom, 'EventSource', { value: FakeEventSource, configurable: true, writable: true });

const { createRoot } = await import('react-dom/client');
const { AiChatPanel } = await import('../components/AiChatPanel');
const { threadCache } = await import('./workspaceCache');
const { api, ApiError } = await import('./api');
const { offlineStore } = await import('./offlineStore');

after(async () => { await dom.happyDOM.cancelAsync(); });

const idb = new Map<string, unknown>();
offlineStore.read = (async (key: string) => structuredClone(idb.get(key))) as typeof offlineStore.read;
offlineStore.write = (async (key: string, value: unknown) => { idb.set(key, structuredClone(value)); return key; }) as typeof offlineStore.write;
offlineStore.remove = (async (key: string) => { idb.delete(key); }) as typeof offlineStore.remove;
api.touchRecent = (async () => ({ recent: [] })) as typeof api.touchRecent;

const T0 = '2026-12-08T00:00:00.000Z';
const run = (threadId: string, state: AiRunSnapshot['state'], text: string, seq: number): AiRunSnapshot => ({
  runId: 'run-' + threadId, requestId: 'req-' + threadId + '-000000', threadId, userMessageId: threadId + '-u', assistantMessageId: threadId + '-a',
  modelRef: 'openai_compatible:fixture', reasoningEffort: 'auto', state, seq, text, receipts: [], startedAt: T0, updatedAt: T0,
} as AiRunSnapshot);
const thread = (id: string, question: string, answer: string, latestRun: AiRunSnapshot | null, status: 'complete' | 'streaming' = 'complete'): ChatThreadWithMessages => ({
  id, title: id, modelRef: 'openai_compatible:fixture', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] },
  state: status === 'streaming' ? 'streaming' : 'idle', pinned: false, draft: '', linkedPageId: null, createdAt: T0, updatedAt: T0, latestRun,
  messages: [
    { id: id + '-u', threadId: id, role: 'user', content: question, status: 'complete', createdAt: T0 },
    { id: id + '-a', threadId: id, role: 'assistant', content: answer, status, createdAt: '2026-12-08T00:00:01.000Z' },
  ],
} as ChatThreadWithMessages);

const baseProps = {
  initialScope: { mode: 'workspace' as const, pageIds: [] as string[] }, initialAgentId: 'agent-personal', defaultModelRef: 'openai_compatible:fixture',
  pages: [], agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace' as const, isDefault: true, createdAt: T0 }],
  providers: [], onClose() {}, onOpenHistory() {}, onOpenPage() {}, onNewChat() {}, onThreadChanged() {}, onWorkspaceMutated() {}, onNotify() {},
};

async function render(threadId: string | null) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(AiChatPanel, { ...baseProps, threadId })); });
  await act(async () => { await nextFrame(); await sleep(10); });
  return {
    host, root,
    async rerender(id: string | null) { await act(async () => { root.render(React.createElement(AiChatPanel, { ...baseProps, threadId: id })); }); await act(async () => { await nextFrame(); await sleep(10); }); },
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

test('C13 after switching to thread B, a late frame of thread A\'s run must not touch B (view or caches)', async () => {
  FakeEventSource.instances = [];
  // Cached copy of A was taken while its background run was still streaming; it has finished since.
  threadCache.replaceExact(thread('thread-A', 'A 的问题', 'A 部分回答…', run('thread-A', 'running', 'A 部分回答…', 3), 'streaming'));
  threadCache.replaceExact(thread('thread-B', 'B 的问题', 'B 的回答', null));
  const freshA = thread('thread-A', 'A 的问题', 'A 最终回答', run('thread-A', 'completed', 'A 最终回答', 9));
  threadCache.fetchFresh = (async (id: string) => (id === 'thread-A' ? structuredClone(freshA) : threadCache.getSync(id)!)) as typeof threadCache.fetchFresh;
  api.getRun = (async () => ({ run: freshA.latestRun! })) as typeof api.getRun;

  const panel = await render('thread-A');
  try {
    assert.equal(FakeEventSource.instances.length, 1, 'memory cache said "running" -> panel subscribed to run A');
    const streamA = FakeEventSource.instances[0];
    assert.match(panel.host.textContent || '', /A 最终回答/, 'HTTP refresh applied the completed run');
    // The SSE for A has not delivered anything yet (slow EventSource handshake / flaky mobile network). User opens thread B.
    await panel.rerender('thread-B');
    assert.match(panel.host.textContent || '', /B 的回答/);
    const leaked = !streamA.closed;
    // A's terminal snapshot finally arrives on the old EventSource.
    await act(async () => {
      streamA.emit({ type: 'snapshot', seq: 9, runId: 'run-thread-A', threadId: 'thread-A', messageId: 'thread-A-a', timestamp: T0, state: 'completed', run: freshA.latestRun });
      await nextFrame();
    });
    const shownInB = panel.host.textContent || '';
    const cachedA = threadCache.getSync('thread-A')!.messages.map((m) => m.content);
    assert.deepEqual(
      { leakedSubscription: leaked, aShownInB: shownInB.includes('A 最终回答'), bCachedAsA: cachedA.includes('B 的回答') },
      { leakedSubscription: false, aShownInB: false, bCachedAsA: false },
      `thread B view: ${JSON.stringify(shownInB.slice(0, 120))}; thread A cache: ${JSON.stringify(cachedA)}`,
    );
  } finally { await panel.close(); }
});

test('C16 a slower HTTP thread refresh must not roll back text already delivered by the run stream', async () => {
  FakeEventSource.instances = [];
  threadCache.replaceExact(thread('thread-C', 'C 的问题', '第一段。', run('thread-C', 'running', '第一段。', 1), 'streaming'));
  let releaseFetch!: (value: ChatThreadWithMessages) => void;
  threadCache.fetchFresh = ((id: string) => (id === 'thread-C'
    ? new Promise<ChatThreadWithMessages>((resolve) => { releaseFetch = resolve; })
    : Promise.resolve(threadCache.getSync(id)!))) as typeof threadCache.fetchFresh;
  const panel = await render('thread-C');
  try {
    const stream = FakeEventSource.instances[0];
    assert.ok(stream);
    // SSE (tiny, fast) delivers the server snapshot at seq 5 ...
    await act(async () => {
      stream.emit({ type: 'snapshot', seq: 5, runId: 'run-thread-C', threadId: 'thread-C', messageId: 'thread-C-a', timestamp: T0, state: 'running', run: run('thread-C', 'running', '第一段。第二段。', 5) });
      await nextFrame();
    });
    // ... then the (large) GET /api/threads/:id computed at seq 3 finally arrives.
    await act(async () => { releaseFetch(thread('thread-C', 'C 的问题', '第一段。', run('thread-C', 'running', '第一段。', 3), 'streaming')); await sleep(5); });
    await act(async () => {
      stream.emit({ type: 'delta', seq: 6, runId: 'run-thread-C', threadId: 'thread-C', messageId: 'thread-C-a', timestamp: T0, delta: '第三段。' });
      await nextFrame(); await nextFrame();
    });
    assert.match(panel.host.textContent || '', /第一段。第二段。第三段。/, `display: ${JSON.stringify((panel.host.textContent || '').slice(0, 80))}`);
  } finally { await panel.close(); }
});

test('C14 closing the panel while the first message is being sent must not leave the sent prompt behind as a composer draft', async () => {
  FakeEventSource.instances = [];
  idb.clear();
  let releaseStart!: (value: { runId: string; threadId: string; userMessageId: string; assistantMessageId: string }) => void;
  api.startAiRun = ((payload: { requestId: string }) => new Promise((resolve) => {
    releaseStart = resolve as typeof releaseStart;
    void payload;
  })) as unknown as typeof api.startAiRun;
  const panel = await render(null);
  const textarea = panel.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="向 Claude 提问"]')!;
  assert.ok(textarea);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '帮我总结今天的会议');
    textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () => {
    textarea.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    await sleep(5);
  });
  const draftKey = 'chat-draft:blank:';
  assert.ok(idb.has(draftKey), 'send wrote the crash-safe draft {text, request}');
  // iPhone: user swipes the chat away right after tapping send (the run continues in the background).
  await panel.close();
  await act(async () => { releaseStart({ runId: 'run-x', threadId: 'thread-x', userMessageId: 'u', assistantMessageId: 'a' }); await sleep(10); });
  assert.equal(idb.has(draftKey), false, `the already-sent prompt stays in IndexedDB as the next blank chat's draft: ${JSON.stringify(idb.get(draftKey))}`);
});

async function typeAndSend(host: HTMLElement, text: string) {
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="向 Claude 提问"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
    textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () => {
    textarea.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    await sleep(5);
  });
}

test('C10 a send that is rejected after the user left the thread leaves no ghost prompt or endless "streaming" reply behind', async () => {
  FakeEventSource.instances = [];
  idb.clear();
  threadCache.replaceExact(thread('thread-X', 'X 的问题', 'X 的回答', null));
  threadCache.replaceExact(thread('thread-Y', 'Y 的问题', 'Y 的回答', null));
  threadCache.fetchFresh = (async (id: string) => structuredClone(threadCache.getSync(id)!)) as typeof threadCache.fetchFresh;
  let rejectStart!: (error: Error) => void;
  api.startAiRun = (() => new Promise((_, reject) => { rejectStart = reject; })) as unknown as typeof api.startAiRun;
  const panel = await render('thread-X');
  try {
    await typeAndSend(panel.host, '这条消息会被服务器拒绝');
    await panel.rerender('thread-Y'); // the send is still in flight; the optimistic messages are persisted with X
    assert.ok(threadCache.getSync('thread-X')!.messages.some((m) => m.content === '这条消息会被服务器拒绝'), 'precondition: the optimistic prompt was cached');
    await act(async () => { rejectStart(new ApiError('当前对话已有运行中的任务', 409)); await sleep(10); });
    const cached = threadCache.getSync('thread-X')!.messages;
    assert.deepEqual(cached.map((m) => m.content), ['X 的问题', 'X 的回答'], 'the cached thread forgot the optimistic messages');
    // And a later server read never resurrects them.
    const refreshed = await threadCache.fetchFresh('thread-X');
    assert.equal(refreshed.messages.length, 2);
  } finally { await panel.close(); }
});

test('C13-b closing the panel closes the run stream, and frames that arrive afterwards change nothing', async () => {
  FakeEventSource.instances = [];
  const running = thread('thread-R', 'R 的问题', '部分', run('thread-R', 'running', '部分', 2), 'streaming');
  threadCache.replaceExact(running);
  threadCache.fetchFresh = (async () => structuredClone(running)) as typeof threadCache.fetchFresh;
  const panel = await render('thread-R');
  const stream = FakeEventSource.instances[0];
  assert.ok(stream && !stream.closed);
  await panel.close();
  assert.equal(stream.closed, true, 'unmount unsubscribes');
  const before = JSON.stringify(threadCache.getSync('thread-R')!.messages);
  stream.emit({ type: 'delta', seq: 3, runId: 'run-thread-R', threadId: 'thread-R', messageId: 'thread-R-a', timestamp: T0, delta: '迟到的字' });
  assert.equal(JSON.stringify(threadCache.getSync('thread-R')!.messages), before);
});

test('F5 the page picker does not build one button per page while its sheet is closed', async () => {
  FakeEventSource.instances = [];
  const quiet = thread('thread-P', 'P 的问题', 'P 的回答', null);
  threadCache.replaceExact(quiet);
  threadCache.fetchFresh = (async () => structuredClone(quiet)) as typeof threadCache.fetchFresh;
  let mapCalls = 0;
  const pages = new Proxy(Array.from({ length: 300 }, (_, i) => ({ id: `p${i}`, title: `页面 ${i}`, icon: null, parentId: null, favorite: false, revision: 1, orderKey: String(i).padStart(4, '0'), createdAt: T0, updatedAt: T0 })), {
    get(target, key, receiver) { if (key === 'map') mapCalls += 1; return Reflect.get(target, key, receiver); },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(AiChatPanel, { ...baseProps, pages: pages as never, threadId: 'thread-P' })); });
  await act(async () => { await nextFrame(); await sleep(10); });
  const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="向 Claude 提问"]')!;
  const afterMount = mapCalls;
  for (let i = 1; i <= 5; i++) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '输入'.repeat(i));
      textarea.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    });
  }
  try {
    assert.equal(mapCalls, afterMount, `5 keystrokes re-rendered the panel and rebuilt the page list ${mapCalls - afterMount} times`);
    assert.ok(afterMount <= 2, `page list built ${afterMount} times while closed`);
  } finally { await act(async () => root.unmount()); host.remove(); }
});