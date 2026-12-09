// PageSync (offline queue + autosave) against the doubles in pageSyncTestKit.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { fc, options } from '../../tests/property';

let online = true;
Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true });
Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } }, configurable: true, writable: true });
(globalThis as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent = () => true;
mock.timers.enable({ apis: ['setTimeout'] }); // timers fire only when a test ticks them

const { ApiError } = await import('./api');
const { installStore, installServer, makePage, para, json, settle } = await import('./pageSyncTestKit');
const { getPageSync, clearPageSyncSessions, recoverableDrafts } = await import('./offlineSync');
const { editablePage } = await import('./pageMerge');
type PageWithBlocks = import('../types/workspace').PageWithBlocks;
type Block = import('../types/workspace').Block;

const ids = (blocks: { id: string }[]) => blocks.map((b) => b.id);
const contents = (blocks: { content: string }[]) => blocks.map((b) => b.content);

const edited = (page: PageWithBlocks, index: number, content: string) => {
  const content0 = editablePage(page);
  content0.blocks[index] = { ...content0.blocks[index], content };
  return content0;
};

test('C04 typing before IndexedDB hydration merges with, and never drops, the offline draft of the previous session', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-c04', [para('a', 'morning'), para('b', 'evening')]);
  installServer(page);
  // Previous session (offline) stored a draft in the previous on-disk format.
  const offline = editablePage(page);
  offline.blocks[1] = { ...offline.blocks[1], content: 'offline paragraph' };
  idb.data.set('page-sync:' + page.id, { snapshot: page, draft: { ...offline, base: page, sequence: 1, draftId: 'old-draft', summary: 'edit' } });

  let releaseRead!: () => void;
  idb.holdReads(new Promise<void>((resolve) => { releaseRead = resolve; }));
  const sync = getPageSync(page.id);
  sync.absorb(json(page)); // the network answered first and the editor mounted with server content
  sync.stage(edited(page, 0, 'morning + typed now'), 'edit');
  assert.equal(sync.record.draft, undefined, 'no competing draft is created before the stored one is known');
  releaseRead();
  idb.holdReads(null);
  await sync.ready;
  await settle();

  assert.deepEqual(contents(sync.record.draft!.blocks), ['morning + typed now', 'offline paragraph'], 'both the old and the new edit survive');
  assert.equal(sync.status, 'local');
  clearPageSyncSessions();
});

test('C04 overlapping edits keep both drafts: the typed one is shown, the previous one is set aside and stays recoverable', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-c04b', [para('a', 'morning'), para('b', 'evening')]);
  installServer(page);
  idb.data.set('page-sync:' + page.id, { snapshot: page, draft: { ...edited(page, 0, 'old offline text'), base: page, sequence: 1, draftId: 'old-draft', summary: 'edit' } });
  let releaseRead!: () => void;
  idb.holdReads(new Promise<void>((resolve) => { releaseRead = resolve; }));
  const second = getPageSync(page.id);
  second.absorb(json(page));
  second.stage(edited(page, 0, 'typed on the same block'), 'edit');
  releaseRead();
  idb.holdReads(null);
  await second.ready;
  await second.persistLocal();
  assert.equal(second.status, 'conflict');
  assert.deepEqual(contents(second.record.draft!.blocks), ['typed on the same block', 'evening']);
  const drafts = await recoverableDrafts();
  assert.ok(drafts.some((d) => d.draft.blocks[0].content === 'old offline text'), 'the earlier offline draft is still recoverable');
  clearPageSyncSessions();
});

test('C05 "载入最新" (discardDraft) racing an in-flight local save cannot resurrect the discarded draft in IndexedDB', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-c05', [para('a', 'a'), para('b', 'b')]);
  const server = installServer(page);
  const sync = getPageSync(page.id);
  sync.seedSnapshotIfEmpty(page);
  await sync.ready;
  sync.stage(edited(page, 0, 'mine'), 'edit');
  server.external([{ type: 'update', blockId: 'a', content: 'theirs' }]);
  await sync.flush();
  assert.equal(sync.status, 'conflict');

  idb.gateWrites(true);
  sync.absorb(server.page); // a poll writes the record (write #1 in flight) ...
  const first = sync.persistLocal();
  await settle();
  sync.stage(edited(page, 0, 'mine, more'), 'edit'); // ... the editor stages more ...
  const second = sync.persistLocal();
  await settle();
  const discarding = sync.discardDraft(); // ... and the user taps 「载入最新」.
  await settle();
  while (idb.pendingWrites()) await idb.commitNext();
  await Promise.all([first, second, discarding]);
  while (idb.pendingWrites()) await idb.commitNext();

  assert.equal(sync.record.draft, undefined, 'memory: draft discarded');
  const stored = idb.data.get('page-sync:' + page.id) as { draft?: unknown; blocked?: string };
  assert.equal(stored.draft, undefined, 'IndexedDB must not keep the discarded draft');
  assert.equal(stored.blocked, undefined);
  clearPageSyncSessions();
});

test('stage with a stale basis merges disjoint changes and reports overlapping ones as a conflict instead of overwriting', async () => {
  clearPageSyncSessions();
  installStore();
  const page = makePage('p-basis', [para('a', 'a'), para('b', 'b'), para('c', 'c')]);
  installServer(page);
  const sync = getPageSync(page.id);
  sync.seedSnapshotIfEmpty(page);
  await sync.ready;
  const basis = editablePage(page).blocks;
  // PageSync's content moved on (a merge with the server published block c = "AI") ...
  sync.stage({ title: 'T', blocks: edited(page, 2, 'AI').blocks }, 'merge');
  // ... while the editor, still based on `basis`, reports an edit of block a.
  sync.stage(edited(page, 0, 'typed'), 'edit', basis);
  assert.deepEqual(contents(sync.record.draft!.blocks), ['typed', 'b', 'AI']);
  assert.equal(sync.status, 'local');
  // An edit of the block the other side changed cannot be combined.
  sync.stage(edited(page, 2, 'typed over AI'), 'edit', basis);
  assert.equal(sync.status, 'conflict', 'surfaced, not silently overwritten');
  assert.equal(sync.record.draft!.blocks[2].content, 'typed over AI', 'the user text stays as the draft');
  clearPageSyncSessions();
});

test('P36 lost responses, retries and concurrent AI edits/inserts never lose user text, AI text or duplicate blocks', async () => {
  const step = fc.oneof(
    fc.record({ kind: fc.constant('type' as const), text: fc.string({ minLength: 1, maxLength: 4 }) }),
    fc.record({ kind: fc.constant('enter' as const) }),
    fc.record({ kind: fc.constant('ai-edit' as const), text: fc.string({ minLength: 1, maxLength: 4 }) }),
    fc.record({ kind: fc.constant('ai-insert' as const) }),
    fc.record({ kind: fc.constant('flush' as const), drop: fc.boolean() }),
    fc.record({ kind: fc.constant('offline' as const), on: fc.boolean() }),
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 25 }), async (steps) => {
    clearPageSyncSessions();
    installStore();
    online = true;
    const page = makePage('p-h01', [para('user', 'user'), para('ai', 'ai')]);
    const server = installServer(page);
    const sync = getPageSync(page.id);
    sync.seedSnapshotIfEmpty(page);
    await sync.ready;
    let userText = 'user';
    let aiText = 'ai';
    let inserted = 0;
    let enters = 0;
    const shown = () => sync.record.draft ?? editablePage(sync.record.snapshot!);
    for (const s of steps) {
      if (s.kind === 'type') {
        userText += s.text;
        const view = structuredClone(shown());
        view.blocks = view.blocks.map((b) => (b.id === 'user' ? { ...b, content: userText } : b));
        sync.stage(view, 'edit');
      } else if (s.kind === 'enter') { // a new empty paragraph right after the user's block
        const view = structuredClone(shown());
        view.blocks.splice(view.blocks.findIndex((b) => b.id === 'user') + 1, 0, para('enter-' + enters++, ''));
        sync.stage(view, 'edit');
      } else if (s.kind === 'ai-edit') {
        aiText += s.text;
        server.external([{ type: 'update', blockId: 'ai', content: aiText }]);
      } else if (s.kind === 'ai-insert') {
        server.external([{ type: 'insert', block: { ...para('ai-insert-' + inserted, 'ai-insert-' + inserted), id: undefined } }]);
        inserted++;
      } else if (s.kind === 'offline') {
        online = !s.on;
      } else {
        server.dropNextResponse = s.drop;
        await sync.flush();
      }
    }
    online = true;
    server.dropNextResponse = false;
    for (let i = 0; i < 8 && sync.record.draft && sync.status !== 'conflict'; i++) await sync.flush();
    assert.notEqual(sync.status, 'conflict', 'disjoint edits (user block, new blocks vs AI block and inserts) must merge, including structural ones');
    const final = server.page;
    assert.equal(final.blocks.find((b) => b.id === 'user')?.content, userText, 'user text');
    assert.equal(final.blocks.find((b) => b.id === 'ai')?.content, aiText, 'AI text');
    assert.equal(final.blocks.filter((b) => b.content.startsWith('ai-insert-')).length, inserted, 'each AI insert exactly once');
    assert.equal(final.blocks.filter((b) => b.id.startsWith('enter-')).length, enters, 'each Enter exactly once');
    assert.equal(new Set(ids(final.blocks)).size, final.blocks.length, 'no duplicate block ids');
    clearPageSyncSessions();
  }), { ...options, numRuns: Math.min(options.numRuns, 150) });
});

test('a permanent 4xx rejection stops the retry timer and drops the job; a 5xx keeps retrying with the same opId', async () => {
  clearPageSyncSessions();
  installStore();
  online = true;
  const page = makePage('p-4xx', [para('a', 'a')]);
  const server = installServer(page);
  const sync = getPageSync(page.id);
  sync.seedSnapshotIfEmpty(page);
  await sync.ready;
  server.failWith = () => new ApiError('invalid block', 422);
  sync.stage(edited(page, 0, 'bad block'), 'edit');
  const callsBefore = server.calls;
  mock.timers.tick(450); // the autosave timer sends the edit
  await settle();
  assert.equal(sync.status, 'error');
  assert.equal(sync.record.job, undefined, 'a rejected request is not retried verbatim');
  const callsAfterReject = server.calls;
  mock.timers.tick(10 * 60_000);
  await settle();
  assert.equal(server.calls - callsAfterReject, 0, 'no retry loop after a permanent rejection');
  assert.equal(callsAfterReject - callsBefore, 1);

  server.failWith = () => new ApiError('unavailable', 503);
  await sync.flush();
  const opId = (sync.record as { job?: { opId: string } }).job?.opId;
  assert.ok(opId, 'job kept for retry');
  mock.timers.tick(2_000);
  await settle();
  assert.ok(server.calls > callsAfterReject + 1, '5xx is retried by the timer');
  assert.equal(server.payloads.at(-1)?.opId, opId, 'with the same opId');
  server.failWith = null;
  await sync.flush();
  assert.equal(sync.status, 'synced');
  assert.equal(server.page.blocks[0].content, 'bad block');
  clearPageSyncSessions();
});

test('local drafts are written coalesced and as operations: bytes per keystroke save on a 200-block page', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  online = false; // keep everything local
  const page = makePage('p-size', Array.from({ length: 200 }, (_, i) => para('b' + i, 'paragraph number ' + i + ' '.repeat(20) + 'x'.repeat(40))));
  installServer(page);
  const sync = getPageSync(page.id);
  sync.absorb(json(page));
  await sync.ready;
  mock.timers.tick(1_000);
  await settle();
  const before = { ...idb.stats };
  const legacyBytes = serialize({ snapshot: page, draft: { ...editablePage(page), base: page, sequence: 1, draftId: 'd', summary: 's' } }).length;
  // 40 emits within one second of typing in one block.
  let text = page.blocks[7].content;
  for (let i = 0; i < 40; i++) {
    text += 'x';
    sync.stage(edited(page, 7, text), 'edit');
    mock.timers.tick(25);
    await settle();
  }
  mock.timers.tick(1_000);
  await settle();
  const writes = idb.stats.transactions - before.transactions;
  const bytes = idb.stats.bytes - before.bytes;
  assert.ok(writes <= 5, `coalesced: ${writes} writes for 40 emits`);
  assert.equal(idb.stats.snapshotWrites - before.snapshotWrites, 0, 'the unchanged snapshot is not rewritten');
  assert.ok(bytes / writes < 2_000, `one save writes ${Math.round(bytes / writes)} bytes (previous format: ${legacyBytes} bytes per save)`);
  console.log(`# 200-block page: ${writes} IndexedDB writes / ${bytes} bytes for 40 keystroke emits (previous format: 40 writes / ${40 * legacyBytes} bytes)`);

  // The stored operations rebuild the exact draft after a restart.
  await sync.persistLocal();
  const expected = sync.record.draft!;
  clearPageSyncSessions();
  const reopened = getPageSync(page.id);
  await reopened.ready;
  assert.equal(reopened.record.draft?.blocks.length, 200);
  assert.deepEqual(reopened.record.draft?.blocks, expected.blocks);
  assert.equal(reopened.record.draft?.base.revision, page.revision);
  assert.equal(reopened.status, 'local');
  online = true;
  clearPageSyncSessions();
});

test('a draft whose base differs from the stored snapshot restores with its own base', async () => {
  clearPageSyncSessions();
  installStore();
  online = false;
  const old = makePage('p-base', [para('a', 'a'), para('b', 'b')], 1);
  const server = installServer(old);
  const sync = getPageSync(old.id);
  sync.absorb(json(old));
  await sync.ready;
  sync.stage(edited(old, 0, 'offline edit'), 'edit');
  server.external([{ type: 'update', blockId: 'b', content: 'server edit' }]);
  sync.absorb(server.page); // newer snapshot, the draft still has revision 1 as base
  await sync.persistLocal();
  clearPageSyncSessions();
  const reopened = getPageSync(old.id);
  await reopened.ready;
  assert.equal(reopened.record.snapshot?.revision, 2);
  assert.equal(reopened.record.draft?.base.revision, 1);
  assert.deepEqual(contents(reopened.record.draft!.blocks), ['offline edit', 'b']);
  online = true;
  await reopened.flush();
  assert.deepEqual(contents(server.page.blocks), ['offline edit', 'server edit'], 'the stored draft merges with the newer server page when it is sent');
  clearPageSyncSessions();
});

test('a stored record that cannot be rebuilt is copied aside before anything can overwrite it', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-corrupt', [para('a', 'a')]);
  installServer(page);
  const broken = { v: 2, pageId: page.id, snapshotRevision: 5, draft: { title: 'T', summary: 's', sequence: 1, draftId: 'd', baseRevision: 5, operations: [] } };
  idb.data.set('page-sync:' + page.id, broken); // the snapshot it refers to is missing
  const sync = getPageSync(page.id);
  await sync.ready;
  await settle();
  assert.equal(sync.status, 'error');
  assert.deepEqual(idb.data.get('page-sync-unreadable:' + page.id), broken);
  clearPageSyncSessions();
});