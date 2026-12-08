import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from './db/store';
import { recordingStorage } from './db/testing';
import type { AiRunSnapshot } from '../src/types/workspace';

const run = (runId: string, text: string): AiRunSnapshot => ({
  runId, requestId: 'req-' + runId, threadId: 't', userMessageId: 'u', assistantMessageId: 'm-' + runId, modelRef: 'x:y',
  state: 'completed', seq: 1, text, receipts: [], startedAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
});

test('Durable Object storage rewrites only the changed run while streaming and reloads identically', () => {
  const storage = recordingStorage();
  try {
    const store = new WorkspaceStore(storage.sql);
    for (let index = 0; index < 50; index++) store.saveRun(run('run-' + index, 'done ' + index));
    storage.statements.length = 0;

    const live = { ...run('run-live', ''), state: 'running' as const };
    for (const chunk of ['一', '二', '三']) {
      live.text += chunk;
      store.saveRun(live);
    }
    const runWrites = storage.writes('ai_runs');
    assert.ok(runWrites.every((entry) => entry.bindings[0] === 'run-live'), 'only the streaming run is re-serialized');
    assert.equal(runWrites.length, 3);
    assert.equal(storage.writes('messages').length + storage.writes('pages').length + storage.writes('blocks').length, 0);

    // Messages: adding one message writes that message (plus the thread row), not every message.
    const thread = store.createThread({ title: 't', modelRef: 'x:y', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
    for (let index = 0; index < 20; index++) store.addMessage({ threadId: thread.id, role: 'user', content: 'm' + index, status: 'complete' });
    storage.statements.length = 0;
    const last = store.addMessage({ threadId: thread.id, role: 'assistant', content: '最后一条', status: 'complete' });
    assert.deepEqual(storage.writes('messages').map((entry) => entry.bindings[0]), [last.id]);
    assert.deepEqual(storage.writes('threads').map((entry) => entry.bindings[0]), [thread.id]);

    const reloaded = new WorkspaceStore(storage.sql);
    assert.equal(reloaded.listRuns().length, 51);
    assert.equal(reloaded.listRuns().find((item) => item.runId === 'run-live')?.text, '一二三');
    assert.equal(reloaded.getThread(thread.id)?.messages.length, 21);
    assert.equal(reloaded.getThread(thread.id)?.messages.at(-1)?.content, '最后一条');

    store.deleteThread(thread.id);
    assert.equal(new WorkspaceStore(storage.sql).getThread(thread.id), null);
  } finally { storage.close(); }
});
