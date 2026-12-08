// C10/C11: the chat cache reconciles against the server copy and never keeps optimistic state forever.
// Run: node --import tsx --test src/lib/chatCacheReconcile.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeThreadMessages, mergeThreadRecord, threadCache } from './workspaceCache';
import { OptimisticSends, requestIdOfMessage, settleSentDraft } from './chatOutbox';
import type { AiRunSnapshot, ChatMessage, ChatThreadWithMessages } from '../types/workspace';
const msg = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, threadId: 't1', role: 'assistant', content: id, status: 'complete', createdAt: '2026-12-08T00:00:0' + id.length + '.000Z', ...extra,
});

test('C10 an optimistic message the server never accepted must eventually disappear from the cached thread', () => {
  // AiChatPanel.handleSend adds msg-user-R / msg-assistant-R, the user switches thread (persistLiveThread caches them),
  // then startAiRun fails (409 "当前对话已有运行中的任务" / offline). The catch branch returns early because the epoch changed.
  const local = [msg('u1', { role: 'user' }), msg('a1'), msg('msg-user-R', { role: 'user', content: 'lost prompt' }), msg('msg-assistant-R', { content: '', status: 'streaming' })];
  const server = [msg('u1', { role: 'user' }), msg('a1')];
  const merged = mergeThreadMessages(local, server);
  assert.deepEqual(merged.map((m) => m.id), ['u1', 'a1'], 'ghost user prompt and a forever-"streaming" reply survive every refetch');
});

test('C11 an optimistic supersededBy (regenerate) that the server never applied must be cleared by the server copy', () => {
  const local = [msg('u1', { role: 'user' }), msg('a1', { supersededBy: 'msg-assistant-R' })];
  const server = [msg('u1', { role: 'user' }), msg('a1')];
  const merged = mergeThreadMessages(local, server);
  assert.equal(merged.find((m) => m.id === 'a1')?.supersededBy, undefined, 'the only reply stays hidden forever on this device');
});

test('C10-b an optimistic message of a send that is still pending (or was acknowledged a moment ago) survives a refresh', () => {
  const sends = new OptimisticSends(() => clock);
  let clock = 1_000;
  const local = [msg('u1', { role: 'user' }), msg('msg-user-R1', { role: 'user', content: '刚发的问题' }), msg('msg-assistant-R1', { content: '', status: 'streaming' })];
  const server = [msg('u1', { role: 'user' })];
  sends.begin('R1');
  assert.deepEqual(mergeThreadMessages(local, server, sends).map((m) => m.id).sort(), ['msg-assistant-R1', 'msg-user-R1', 'u1'], 'in flight');
  sends.ack('R1');
  clock += 30_000;
  assert.equal(mergeThreadMessages(local, server, sends).length, 3, 'a read that started before the ack may not list it yet');
  clock += 10 * 60_000;
  assert.deepEqual(mergeThreadMessages(local, server, sends).map((m) => m.id), ['u1'], 'long after the ack the server is authoritative');
  sends.begin('R2');
  sends.fail('R2');
  assert.equal(mergeThreadMessages([msg('msg-user-R2', { role: 'user' })], server, sends).some((m) => m.id === 'msg-user-R2'), false, 'a failed send is garbage');
});

test('C11-b an optimistic supersededBy survives only while its regenerate is in flight', () => {
  const sends = new OptimisticSends();
  const local = [msg('u1', { role: 'user' }), msg('a1', { supersededBy: 'msg-assistant-R9' }), msg('msg-assistant-R9', { content: '', status: 'streaming' })];
  const server = [msg('u1', { role: 'user' }), msg('a1')];
  sends.begin('R9');
  assert.equal(mergeThreadMessages(local, server, sends).find((m) => m.id === 'a1')?.supersededBy, 'msg-assistant-R9');
  sends.fail('R9');
  assert.equal(mergeThreadMessages(local, server, sends).find((m) => m.id === 'a1')?.supersededBy, undefined);
});

test('streamed text and receipts are still never truncated by a stale server copy', () => {
  const local = [msg('a1', { content: '已经收到的更长内容', status: 'streaming' })];
  const merged = mergeThreadMessages(local, [msg('a1', { content: '已经', status: 'streaming' })], new OptimisticSends());
  assert.equal(merged[0].content, '已经收到的更长内容');
});

test('unchanged messages keep their identity, so memoized rows do not re-render after a refresh (frontend finding 1)', () => {
  const sends = new OptimisticSends();
  const local = [msg('u1', { role: 'user' }), msg('a1', { content: '回复', toolReceipts: [{ opId: 'op1', toolName: 't', status: 'success', summary: 's' } as never] })];
  const incoming = structuredClone(local);
  const merged = mergeThreadMessages(local, incoming, sends);
  assert.equal(merged, local as unknown, 'nothing changed: the very same array comes back, React bails out');
  assert.equal(merged[0], local[0]);
  assert.equal(merged[1], local[1]);
  const changed = structuredClone(local);
  changed[1].content = '回复，还有一句';
  const next = mergeThreadMessages(local, changed, sends);
  assert.equal(next[0], local[0], 'the untouched message is reused');
  assert.notEqual(next[1], local[1]);
  assert.equal(next[1].content, '回复，还有一句');
});

const threadWith = (messages: ChatMessage[], latestRun?: AiRunSnapshot | null): ChatThreadWithMessages => ({
  id: 't1', title: 't', modelRef: 'm', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, pinned: false, draft: '', state: 'idle',
  linkedPageId: null, createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z', messages, latestRun,
});
const runAt = (seq: number, state: AiRunSnapshot['state'], text = ''): AiRunSnapshot => ({
  runId: 'run-1', requestId: 'req', threadId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', modelRef: 'm', state, seq, text, receipts: [],
  startedAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
});

test('a slower thread read cannot move the cached latestRun back to an older checkpoint of the same run', () => {
  const existing = threadWith([msg('u1', { role: 'user' })], runAt(8, 'running', '八'));
  assert.equal(mergeThreadRecord(existing, threadWith([msg('u1', { role: 'user' })], runAt(3, 'running', '三'))).latestRun?.seq, 8);
  assert.equal(mergeThreadRecord(existing, threadWith([msg('u1', { role: 'user' })], runAt(12, 'completed', '完'))).latestRun?.state, 'completed');
  assert.equal(mergeThreadRecord(threadWith([], runAt(12, 'completed', '完')), threadWith([], runAt(9, 'running', '九'))).latestRun?.state, 'completed', 'terminal wins within a run');
  assert.equal(mergeThreadRecord(existing, threadWith([msg('u1', { role: 'user' })], null)).latestRun, null, 'the server says there is no run');
});

test('discardOptimisticSend removes the ghost and un-hides the superseded reply in the cached thread', () => {
  const id = 't-discard';
  const messages = [
    { ...msg('u1', { role: 'user' }), threadId: id },
    { ...msg('a1', { supersededBy: 'msg-assistant-R5' }), threadId: id },
    { ...msg('msg-assistant-R5', { content: '', status: 'streaming' }), threadId: id },
  ];
  threadCache.replaceExact({ ...threadWith(messages), id });
  threadCache.discardOptimisticSend(id, ['', 'msg-assistant-R5'], 'a1');
  const cached = threadCache.getSync(id)!;
  assert.deepEqual(cached.messages.map((m) => m.id), ['u1', 'a1']);
  assert.equal(cached.messages[1].supersededBy, undefined);
  threadCache.remove(id);
});

test('outbox ids and the crash-safety draft', async () => {
  assert.equal(requestIdOfMessage('msg-user-abc-123'), 'abc-123');
  assert.equal(requestIdOfMessage('msg-assistant-abc-123'), 'abc-123');
  assert.equal(requestIdOfMessage('u1'), null);
  const store = new Map<string, unknown>([['chat-draft:blank:', { text: '已发送', request: { id: 'R1', fingerprint: 'f' } }], ['chat-draft:other', { text: '新草稿', request: { id: 'R2' } }]]);
  const api = { read: async <T,>(key: string) => store.get(key) as T | undefined, remove: async (key: string) => { store.delete(key); } };
  await settleSentDraft(api, 'chat-draft:blank:', 'R1');
  assert.equal(store.has('chat-draft:blank:'), false, 'the sent request is removed');
  await settleSentDraft(api, 'chat-draft:other', 'R1');
  assert.equal(store.has('chat-draft:other'), true, 'a draft that carries a different request is never touched');
});
