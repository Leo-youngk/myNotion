import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installStore, makePage, para } from './pageSyncTestKit';
import { offlineStore } from './offlineStore';
import { clearPageSyncSessions, quarantineLocalPageDrafts, recoverableDrafts, replayOfflineQueue, unsyncedDraftKeys } from './offlineSync';
import { editablePage } from './pageMerge';

test('a failed draft inventory aborts cleanup instead of treating unreadable storage as empty', async () => {
  const idb = installStore();
  idb.data.set('page-sync:p', { draft: { title: 'unsynced' } });
  const keys = offlineStore.keys;
  offlineStore.keys = async () => { throw new Error('temporary IDB failure'); };
  await assert.rejects(unsyncedDraftKeys(), /temporary IDB failure/);
  assert.equal(idb.data.size, 1);
  offlineStore.keys = keys;
});

test('a restored cloud timeline archives the old draft but never replays it onto the restored page', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p', [para('a', 'old server')]);
  const draft = { ...editablePage(page), base: page, sequence: 2, draftId: 'draft-1', summary: 'edit' };
  draft.blocks[0].content = 'unsynced work to recover';
  idb.data.set('page-sync:p', { snapshot: page, draft });
  await quarantineLocalPageDrafts();
  assert.equal(idb.data.has('page-sync:p'), false);
  assert.equal(idb.data.has('page-sync:p:kept:draft-1'), true);
  const drafts = await recoverableDrafts();
  assert.equal(drafts[0].draft.blocks[0].content, 'unsynced work to recover');
  await replayOfflineQueue(); // A quarantined draft has no live queue entry.
  assert.equal(idb.data.has('page-sync:p'), false);
});
