// Test doubles for PageSync: an in-memory IndexedDB and a server fake that follows the page ops contract
// (opId dedupe before the revision check, baseRevision compare-and-set, 409 with the current page).
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { api, ApiConflictError } from './api';
import { offlineStore } from './offlineStore';
import { applyBlockOperations } from './workspaceLogic';
import type { PageWithBlocks } from '../types/workspace';

export const json = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
/** IndexedDB stand-in. Writes commit in call order, like readwrite transactions on one store. */
export function installStore() {
  const data = new Map<string, unknown>();
  const gates: { entries: [string, unknown][]; release: () => void }[] = [];
  const stats = { transactions: 0, bytes: 0, snapshotWrites: 0 };
  let gateWrites = false;
  let readGate: Promise<void> | null = null;
  offlineStore.read = (async (key: string) => { if (readGate) await readGate; return structuredClone(data.get(key)); }) as typeof offlineStore.read;
  offlineStore.writeMany = (async (entries: readonly (readonly [string, unknown])[]) => {
    const copy = entries.map(([key, value]) => [key, structuredClone(value)] as [string, unknown]);
    stats.transactions++;
    stats.bytes += copy.reduce((sum, [, value]) => sum + serialize(value).length, 0);
    stats.snapshotWrites += copy.filter(([key]) => key.startsWith('page-sync-snapshot:')).length;
    if (!gateWrites) { for (const [key, value] of copy) data.set(key, value); return; }
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    gates.push({ entries: copy, release });
    await done;
  }) as typeof offlineStore.writeMany;
  // Code that predates multi-key writes stores one key at a time.
  offlineStore.write = (async (key: string, value: unknown) => { await offlineStore.writeMany([[key, value]]); return key; }) as typeof offlineStore.write;
  offlineStore.keys = (async (prefix: string) => [...data.keys()].filter((k) => k.startsWith(prefix))) as typeof offlineStore.keys;
  offlineStore.remove = (async (key: string) => { data.delete(key); }) as typeof offlineStore.remove;
  return {
    data, stats,
    holdReads(gate: Promise<void> | null) { readGate = gate; },
    gateWrites(on: boolean) { gateWrites = on; },
    pendingWrites: () => gates.length,
    async commitNext() {
      const entry = gates.shift();
      assert.ok(entry, 'a pending write exists');
      for (const [key, value] of entry.entries) data.set(key, value);
      entry.release();
      await settle();
    },
  };
}

export const para = (id: string, content: string) => ({ id, parentBlockId: null, type: 'paragraph' as const, content, props: {} });
export const makePage = (id: string, blocks: ReturnType<typeof para>[], revision = 1): PageWithBlocks => ({
  id, parentId: null, title: 'T', icon: null, coverKey: null, orderKey: 1000, favorite: false, revision, deletedAt: null,
  createdAt: 't0', updatedAt: 't' + revision, children: [], backlinks: [],
  blocks: blocks.map((b, i) => ({ ...b, pageId: id, orderKey: (i + 1) * 1000, updatedAt: 't0' })),
});

export function installServer(initial: PageWithBlocks) {
  let page = json(initial);
  let counter = 0;
  const applied = new Map<string, number>();
  const control = {
    dropNextResponse: false, calls: 0, failWith: null as null | (() => Error), payloads: [] as Parameters<typeof api.applyPageOps>[1][],
    get page() { return json(page); },
    /** Someone else (the AI, another device) edits the page on the server. */
    external(operations: Parameters<typeof api.applyPageOps>[1]['operations']) {
      page = { ...page, blocks: applyBlockOperations(page.blocks, page.id, operations, 'now', () => 'ext-' + counter++), revision: page.revision + 1, updatedAt: 'ext' + page.revision };
    },
  };
  api.applyPageOps = (async (pageId: string, payload: Parameters<typeof api.applyPageOps>[1]) => {
    control.calls++;
    control.payloads.push(json(payload));
    if (control.failWith) throw control.failWith();
    const duplicate = payload.opId ? applied.get(payload.opId) : undefined;
    let result;
    if (duplicate !== undefined) {
      result = { page: json(page), deduplicated: true, previousRevision: duplicate - 1, appliedRevision: duplicate };
    } else {
      if (payload.baseRevision !== page.revision) throw new ApiConflictError('conflict', json(page));
      const previousRevision = page.revision;
      page = {
        ...page,
        title: payload.title ?? page.title,
        blocks: applyBlockOperations(page.blocks, pageId, json(payload.operations), 'now', () => 'gen-' + counter++),
        revision: previousRevision + 1,
        updatedAt: 'srv' + (previousRevision + 1),
      };
      if (payload.opId) applied.set(payload.opId, page.revision);
      result = { page: json(page), deduplicated: false, previousRevision, appliedRevision: page.revision };
    }
    if (control.dropNextResponse) { control.dropNextResponse = false; throw new TypeError('Load failed'); }
    return result;
  }) as typeof api.applyPageOps;
  return control;
}
