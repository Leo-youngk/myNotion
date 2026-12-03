import test from 'node:test';
import assert from 'node:assert/strict';
import { DurableWorkspacePersistence, type WorkspaceSqlStorage } from '../worker/persistence';
import { WorkspaceStore } from './db/store';
import type { AiRunSnapshot } from '../src/types/workspace';

/** Minimal in-memory stand-in for DurableObjectStorage's SQL API, counting row writes. */
function fakeStorage() {
  const rows = new Map<string, { field: string; entity: string; part: number; position: number; value: string }>();
  const stats = { inserts: 0, insertedFields: [] as string[] };
  const sql = {
    exec(query: string, ...params: unknown[]) {
      if (query.startsWith('CREATE')) return [];
      if (query.startsWith('SELECT DISTINCT')) return [...new Set([...rows.values()].map((row) => row.field))].map((field) => ({ field }));
      if (query.startsWith('SELECT')) return [...rows.values()].filter((row) => !query.includes('WHERE field=?') || row.field === params[0]).sort((a, b) => (a.field + a.entity + a.part).localeCompare(b.field + b.entity + b.part));
      if (query.startsWith('DELETE')) {
        const [field, entity] = params as string[];
        for (const [key, row] of rows) if (row.field === field && row.entity === entity) rows.delete(key);
        return [];
      }
      if (query.startsWith('INSERT')) {
        const [field, entity, part, position, value] = params as [string, string, number, number, string];
        rows.set(field + '\0' + entity + '\0' + part, { field, entity, part, position, value });
        stats.inserts += 1;
        stats.insertedFields.push(field + ':' + entity);
        return [];
      }
      throw new Error('unexpected query ' + query);
    },
  };
  const storage = { sql, transactionSync: (fn: () => void) => fn(), get: async () => undefined };
  return { storage: storage as unknown as WorkspaceSqlStorage, stats, rows };
}

const run = (runId: string, text: string): AiRunSnapshot => ({
  runId, requestId: 'req-' + runId, threadId: 't', userMessageId: 'u', assistantMessageId: 'm-' + runId, modelRef: 'x:y',
  state: 'completed', seq: 1, text, receipts: [], startedAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
});

test('Durable Object persistence rewrites only the changed run while streaming and reloads identically', async () => {
  const { storage, stats } = fakeStorage();
  const persistence = await DurableWorkspacePersistence.open(storage);
  const store = new WorkspaceStore(persistence);
  for (let index = 0; index < 50; index++) store.saveRun(run('run-' + index, 'done ' + index));
  stats.inserts = 0;
  stats.insertedFields = [];

  const live = { ...run('run-live', ''), state: 'running' as const };
  for (const chunk of ['一', '二', '三']) {
    live.text += chunk;
    store.saveRun(live);
  }
  assert.ok(stats.insertedFields.every((entry) => entry === 'aiRuns:run-live'), 'only the streaming run is re-serialized: ' + stats.insertedFields.join(','));
  assert.equal(stats.inserts, 3);

  // Messages: adding one message writes that message (plus the thread row), not every message.
  const thread = store.createThread({ title: 't', modelRef: 'x:y', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  for (let index = 0; index < 20; index++) store.addMessage({ threadId: thread.id, role: 'user', content: 'm' + index, status: 'complete' });
  stats.insertedFields = [];
  const last = store.addMessage({ threadId: thread.id, role: 'assistant', content: '最后一条', status: 'complete' });
  assert.deepEqual(stats.insertedFields.filter((entry) => entry.startsWith('messages:')), ['messages:' + last.id]);

  const reloaded = new WorkspaceStore(persistence);
  assert.equal(reloaded.listRuns().length, 51);
  assert.equal(reloaded.listRuns().find((item) => item.runId === 'run-live')?.text, '一二三');
  assert.equal(reloaded.getThread(thread.id)?.messages.length, 21);

  // Deletions are detected by key even with an entity hint.
  store.deleteThread(thread.id);
  const afterDelete = new WorkspaceStore(await DurableWorkspacePersistence.open(storage));
  assert.equal(afterDelete.getThread(thread.id), null);
});
