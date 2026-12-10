// Upgrade and lifecycle invariants of PageSync (from the client integration review): drafts written by the previous
// release survive, hiding the app mid-save keeps the latest text, set-aside drafts never overwrite each other, and
// signing out keeps unsynced edits.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { fc, options } from '../../tests/property';

let online = true;
Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true, writable: true });
Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } }, configurable: true, writable: true });
(globalThis as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent = () => true;
mock.timers.enable({ apis: ['setTimeout'] });

const { api } = await import('./api');
const { installStore, installServer, makePage, para, json, settle } = await import('./pageSyncTestKit');
const { getPageSync, clearPageSyncSessions, recoverableDrafts, replayOfflineQueue, unsyncedDraftKeys } = await import('./offlineSync');
const { editablePage } = await import('./pageMerge');
const { encodeRecord, loadRecord } = await import('./pageSyncStore');
const { offlineStore } = await import('./offlineStore');
type PageWithBlocks = import('../../src/types/workspace').PageWithBlocks;

const contents = (blocks: { content: string }[]) => blocks.map((b) => b.content);
const edited = (page: PageWithBlocks, index: number, content: string) => {
  const c = editablePage(page);
  c.blocks[index] = { ...c.blocks[index], content };
  return c;
};
/** A record exactly as the previous release (main) wrote it. */
const legacy = (page: PageWithBlocks, draft?: ReturnType<typeof editablePage>, extra: Record<string, unknown> = {}) => ({
  snapshot: page,
  ...(draft ? { draft: { ...draft, base: page, sequence: 3, draftId: 'old-draft', summary: '编辑页面内容' } } : {}),
  ...extra,
});

test('R2-1a legacy draft survives first load, replay on foreground, send, and leaves a v2 record without it', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-l1', [para('a', '早上'), para('b', '晚上')]);
  const server = installServer(page);
  idb.data.set('page-sync:' + page.id, legacy(page, edited(page, 1, '晚上，离线时写的')));
  assert.equal((await recoverableDrafts()).length, 0, 'not blocked, so not listed');
  await replayOfflineQueue(); // App.tsx visibilitychange -> replayOfflineQueue
  await settle();
  assert.deepEqual(contents(server.page.blocks), ['早上', '晚上，离线时写的']);
  const stored = idb.data.get('page-sync:' + page.id) as { v?: number; draft?: unknown };
  assert.equal(stored.v, 2);
  assert.equal(stored.draft, undefined);
  clearPageSyncSessions();
});

test('R2-1b legacy record with an unacknowledged job (response lost) is replayed with the same opId, never duplicated', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-l2', [para('a', 'a'), para('b', 'b')]);
  const server = installServer(page);
  const draft = edited(page, 0, 'a2');
  const job = {
    opId: 'save-old-draft',
    draft: { ...draft, base: page, sequence: 3, draftId: 'old-draft', summary: 's' },
    operations: [{ type: 'update', blockId: 'a', content: 'a2' }],
  };
  idb.data.set('page-sync:' + page.id, legacy(page, draft, { job }));
  const sync = getPageSync(page.id);
  await sync.ready;
  await sync.flush();
  await sync.flush();
  assert.equal(server.calls, 1);
  assert.deepEqual(server.payloads[0].opId, 'save-old-draft');
  assert.deepEqual(contents(server.page.blocks), ['a2', 'b']);
  clearPageSyncSessions();
});

test('R2-1c legacy draft + page changed on server (stale base) + user types before hydration: nothing is lost', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-l3', [para('a', 'a'), para('b', 'b'), para('c', 'c')]);
  const server = installServer(page);
  idb.data.set('page-sync:' + page.id, legacy(page, edited(page, 2, 'c-offline')));
  server.external([{ type: 'update', blockId: 'a', content: 'a-by-AI' }]);
  let release!: () => void;
  idb.holdReads(new Promise<void>((r) => { release = r; }));
  const sync = getPageSync(page.id);
  sync.absorb(server.page); // network answered first
  // editor opened on the OLD snapshot (rev 1) and the user typed into b
  const basis = editablePage(page).blocks;
  sync.stage(edited(page, 1, 'b-typed'), 'edit', basis);
  release(); idb.holdReads(null);
  await sync.ready; await settle();
  mock.timers.tick(2000); await settle();
  await sync.flush();
  assert.deepEqual(contents(server.page.blocks), ['a-by-AI', 'b-typed', 'c-offline']);
  clearPageSyncSessions();
});

test('R2-1d old-format record read, PageSync saves, a second app launch (v2) reads the same draft', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  online = false;
  const page = makePage('p-l4', [para('a', 'a'), para('b', 'b')]);
  installServer(page);
  idb.data.set('page-sync:' + page.id, legacy(page, edited(page, 0, '离线')));
  const s1 = getPageSync(page.id);
  await s1.ready;
  const cur = s1.record.draft!.blocks.map((b) => ({ ...b })); cur[1].content = 'b2';
  s1.stage({ title: 'T', blocks: cur }, 'edit', s1.record.draft!.blocks);
  await s1.persistLocal();
  clearPageSyncSessions();
  const s2 = getPageSync(page.id);
  await s2.ready;
  assert.deepEqual(contents(s2.record.draft!.blocks), ['离线', 'b2']);
  online = true;
  clearPageSyncSessions();
});

test('R2-1e hiding the app while a save is in flight writes the latest typed text to the device at once', async () => {
  online = true;
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-hide', [para('a', 'a'), para('b', 'b')]);
  const server = installServer(page);
  const sync = getPageSync(page.id);
  sync.seedSnapshotIfEmpty(page);
  await sync.ready;
  sync.stage(edited(page, 0, 'first'), 'edit');
  // slow network: the request is in flight
  let finish!: () => void;
  const real = api.applyPageOps;
  api.applyPageOps = (async (...args: Parameters<typeof api.applyPageOps>) => { await new Promise<void>((r) => { finish = r; }); return real(...args); }) as typeof api.applyPageOps;
  mock.timers.tick(450); await settle();
  assert.equal(sync.status, 'saving');
  // the user keeps typing ...
  sync.stage(edited(page, 0, 'first and a bit more, typed 100 ms before the app is hidden'), 'edit', sync.record.draft!.blocks);
  // ... and the app goes to the background: PageEditorView.saveOnHide() -> sync.flush()
  void sync.flush();
  await settle();
  const stored = await loadRecord('page-sync:' + page.id);
  const onDisk = stored?.record.draft ? contents(stored.record.draft.blocks)[0] : stored?.record.job ? '(job only)' : '(none)';
  console.log('# on disk right after hide:', onDisk, '| pending write timer:', (sync as unknown as { persistTimer?: unknown }).persistTimer !== undefined);
  assert.match(onDisk, /typed 100 ms before/, 'text typed before hide must already be on disk');
  finish();
  api.applyPageOps = real;
  clearPageSyncSessions();
  void server;
});

test('R2-1f v2 record round trip is exact for arbitrary draft edits (types, props, parents, reorder, deletes)', async () => {
  const types = ['paragraph', 'heading', 'bulletListItem', 'quote', 'codeBlock', 'callout', 'image'] as const;
  const blockArb = (i: number) => fc.record({
    type: fc.constantFrom(...types), content: fc.string({ maxLength: 8 }), level: fc.constantFrom(1, 2, 3), keep: fc.boolean(),
  }).map((r) => ({ id: 'b' + i, parentBlockId: null as string | null, type: r.type as string, content: r.content, props: r.type === 'heading' ? { level: r.level } : {} , keep: r.keep }));
  await fc.assert(fc.asyncProperty(
    fc.array(fc.integer({ min: 0, max: 0 }), { minLength: 1, maxLength: 1 }).chain(() => fc.tuple(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 0, max: 5 }))),
    fc.array(fc.nat(100), { minLength: 3, maxLength: 3 }),
    async ([n, extra], seeds) => {
      const base = Array.from({ length: n }, (_, i) => para('b' + i, 'text ' + i));
      const page = makePage('p-rt', base);
      // child parenting and reorder derived from seeds
      const next = editablePage(page).blocks.map((b, i) => ({ ...b, content: i % 2 ? b.content : b.content + '!', props: i % 3 === 0 ? { level: 2 } : b.props, type: i % 3 === 0 ? 'heading' : b.type }));
      const added = Array.from({ length: extra }, (_, i) => ({ id: 'n' + i, parentBlockId: null, type: 'paragraph' as const, content: '新' + i, props: {} }));
      let list = [...next];
      for (const [i, a] of added.entries()) list.splice(seeds[i % 3] % (list.length + 1), 0, a);
      if (list.length > 2) list = [list[list.length - 1], ...list.slice(0, -1)];
      if (list.length > 3 && seeds[0] % 2) list = list.filter((_, i) => i !== 1);
      if (list.length > 2) list[list.length - 1] = { ...list[list.length - 1], parentBlockId: list[0].id };
      const draft = { title: 'T2', blocks: list, base: page, sequence: 1, draftId: 'd', summary: 's' } as unknown as Parameters<typeof encodeRecord>[1]['draft'] & object;
      const { entries } = encodeRecord(page.id, { snapshot: page, draft }, undefined);
      const mem = new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
      const before = offlineStore.read;
      offlineStore.read = (async (k: string) => mem.get(k)) as typeof offlineStore.read;
      try {
        const loaded = await loadRecord('page-sync:' + page.id);
        assert.deepEqual(loaded!.record.draft!.blocks, draft.blocks);
        assert.equal(loaded!.record.draft!.title, 'T2');
      } finally { offlineStore.read = before; }
    },
  ), { ...options, numRuns: 150 });
});

test('R2-1g a second overlap on the same page sets its draft aside without replacing the first one', async () => {
  online = true;
  clearPageSyncSessions();
  const idb = installStore();
  const page = makePage('p-kept', [para('a', 'a'), para('b', 'b')]);
  installServer(page);
  const stage = async (stored: unknown, typed: string) => {
    idb.data.set('page-sync:' + page.id, stored);
    let release!: () => void;
    idb.holdReads(new Promise<void>((r) => { release = r; }));
    const sync = getPageSync(page.id);
    sync.absorb(json(page));
    sync.stage(edited(page, 0, typed), 'edit', editablePage(page).blocks);
    release(); idb.holdReads(null);
    await sync.ready; await sync.persistLocal();
    return sync;
  };
  // session 1: a legacy draft S1 collides with typed T1 -> S1 set aside
  const s1 = await stage(legacy(page, edited(page, 0, 'S1 old offline text')), 'T1 typed');
  assert.equal(s1.status, 'conflict');
  clearPageSyncSessions();
  // session 2: the conflict draft T1 (stored) collides with T2 typed before hydration -> T1 set aside, same key
  const stored1 = idb.data.get('page-sync:' + page.id);
  await stage(stored1, 'T2 typed again');
  const kept = idb.data.get('page-sync:' + page.id + ':kept') as { draft: { blocks: { content: string }[] } };
  const texts = (await recoverableDrafts()).flatMap((d) => d.draft.blocks.map((b) => b.content));
  console.log('# recoverable after two overlaps:', JSON.stringify(texts));
  assert.ok(texts.includes('S1 old offline text'), 'the first set-aside draft is still recoverable');
  void kept;
  clearPageSyncSessions();
});

test('signing out keeps exactly the records that hold unsynced edits, plus their snapshots (review finding 5)', async () => {
  clearPageSyncSessions();
  const idb = installStore();
  const synced = makePage('p-synced', [para('a', 'a')]);
  const pending = makePage('p-pending', [para('b', 'b')]);
  idb.data.set('page-sync:' + synced.id, legacy(synced));
  idb.data.set('page-sync:' + pending.id, legacy(pending, edited(pending, 0, '没来得及同步的字')));
  idb.data.set('page-sync:' + pending.id + ':kept:old', { draft: { ...edited(pending, 0, '旧草稿'), base: pending, sequence: 1, draftId: 'old', summary: 's' }, blocked: 'conflict' });
  idb.data.set('page-sync-unreadable:p-broken', { v: 2, garbage: true });
  idb.data.set('page-sync:p-broken', { v: 2, pageId: 'p-broken', snapshotRevision: 9 });
  idb.data.set('thread:t1', { id: 't1' });
  const keep = await unsyncedDraftKeys();
  assert.ok(keep.has('page-sync:' + pending.id), 'the unsynced draft is kept');
  assert.ok(keep.has('page-sync-snapshot:' + pending.id), 'with the snapshot it is based on');
  assert.ok(keep.has('page-sync:' + pending.id + ':kept:old'), 'set-aside drafts are kept');
  assert.ok(keep.has('page-sync-unreadable:p-broken') && keep.has('page-sync:p-broken'), 'records that cannot be read are kept, never guessed');
  assert.ok(!keep.has('page-sync:' + synced.id), 'synced pages are cleared like every other cache');
  assert.ok(!keep.has('thread:t1'));
});
