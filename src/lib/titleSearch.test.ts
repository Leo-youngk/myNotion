import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTitleIndex, searchTitles } from './titleSearch';
import { WorkspaceStore } from '../../server/db/store';

test('instant title results match server ordering, filters, Chinese normalization and trash rules', () => {
  const store = new WorkspaceStore();
  store.createPage({ title: '讀書筆記 first' });
  const removed = store.createPage({ title: '读书笔记 removed' });
  store.trashPage(removed.id);
  store.createThread({ title: '读书笔记 conversation', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
  const index = buildTitleIndex(store.listActivePages(), store.listThreads());
  for (const filter of ['all', 'page', 'thread'] as const) {
    assert.deepEqual(searchTitles(index, '  读书筆记  ', filter), store.searchWorkspace('  读书筆记  ', filter === 'all' ? ['page', 'thread'] : [filter]).titleMatches);
  }
  assert.deepEqual(searchTitles(index, '  ', 'all'), []);
});
