import type { BlockOperation, PageWithBlocks } from '../types/workspace';
import { api, ApiConflictError, ApiError } from './api';
import { offlineStore } from './offlineStore';
import { diffPageBlocks, editablePage, mergePageContent, type PageContent } from './pageMerge';

export const PAGE_SYNC_EVENT = 'mynotion:page-sync';

export interface LocalDraft extends PageContent {
  sequence: number;
  draftId: string;
  base: PageWithBlocks;
  summary: string;
}

interface SyncJob {
  opId: string;
  draft: LocalDraft;
  operations: BlockOperation[];
}

interface CacheRecord {
  snapshot?: PageWithBlocks;
  draft?: LocalDraft;
  job?: SyncJob;
  blocked?: 'conflict' | 'missing';
}

type SaveStatus = 'synced' | 'local' | 'saving' | 'offline' | 'conflict' | 'missing' | 'error';
const prefix = 'page-sync:';
const sessions = new Map<string, PageSync>();

export class PageSync {
  record: CacheRecord = {};
  status: SaveStatus = 'synced';
  ready: Promise<void>;
  private writers = Promise.resolve();
  private listeners = new Set<() => void>();
  private active: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 1_500;
  private sequence = 0;
  private disposed = false;

  constructor(readonly pageId: string) {
    this.ready = this.hydrate();
  }

  private async hydrate() {
    try {
      const cached = await offlineStore.read<CacheRecord>(prefix + this.pageId);
      if (this.disposed) return;
      this.record = cached || { snapshot: await offlineStore.read<PageWithBlocks>('page:' + this.pageId) };
      this.sequence = this.record.draft?.sequence || 0;
      if (this.record.blocked) this.status = this.record.blocked;
      else if (this.record.draft) this.status = 'local';
    } catch {
      this.status = 'error';
    }
    this.publish();
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() { this.listeners.forEach((listener) => listener()); }

  private saveLocal(): Promise<void> {
    const snapshot = this.record;
    const save = async () => {
      if (!this.disposed) await offlineStore.write(prefix + this.pageId, snapshot);
    };
    const pending = this.writers.then(save, save);
    this.writers = pending.catch(() => {
      if (this.disposed) return;
      this.status = 'error';
      this.publish();
    });
    return pending;
  }

  absorb(page: PageWithBlocks) {
    if (this.disposed || (this.record.snapshot && this.record.snapshot.revision > page.revision)) return;
    this.record = { ...this.record, snapshot: page };
    if (page.deletedAt && this.record.draft) {
      this.record.blocked = 'missing';
      this.status = 'missing';
    } else if (!page.deletedAt && this.record.blocked === 'missing') {
      this.record.blocked = undefined;
      this.status = 'local';
      this.schedule(0);
    }
    this.publish();
    void this.saveLocal().catch(() => {});
  }

  receiveMissing() {
    if (!this.record.draft) return;
    this.record = { ...this.record, blocked: 'missing' };
    this.status = 'missing';
    this.publish();
    void this.saveLocal().catch(() => {});
  }

  stage(content: PageContent, summary: string) {
    const base = this.record.draft?.base || this.record.snapshot;
    if (!base || this.disposed) return;
    const draft: LocalDraft = { ...content, base, sequence: ++this.sequence, draftId: crypto.randomUUID(), summary };
    this.record = { ...this.record, draft };
    if (!this.record.blocked && this.status !== 'saving') this.status = 'local';
    this.publish();
    void this.saveLocal().catch(() => {});
    if (!this.record.blocked) this.schedule(450);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush(); }, delay);
  }

  flush(): Promise<void> {
    if (this.active) return this.active;
    clearTimeout(this.timer);
    const run = async () => {
      await this.ready;
      while (!this.disposed && this.record.draft && !this.record.blocked) {
        if (!await this.pushOne()) break;
      }
    };
    this.active = run().finally(() => { this.active = null; });
    return this.active;
  }

  private async pushOne(): Promise<boolean> {
    if (!navigator.onLine) {
      try {
        await this.saveLocal();
        this.status = 'offline';
        this.publish();
      } catch { /* saveLocal reports the storage failure */ }
      return false;
    }
    const draft = this.record.draft!;
    const job = this.record.job ?? {
      opId: 'save-' + draft.draftId,
      draft,
      operations: diffPageBlocks(editablePage(draft.base).blocks, draft.blocks),
    };
    this.record = { ...this.record, job };
    // Once a request can leave the device, persist its immutable intent for any retry.
    try {
      await this.saveLocal();
    } catch {
      if (!this.disposed) this.schedule(3_000);
      return false;
    }
    this.status = 'saving';
    this.publish();
    try {
      const result = await api.applyPageOps(this.pageId, {
        opId: job.opId,
        baseRevision: job.draft.base.revision,
        title: job.draft.title === job.draft.base.title ? undefined : job.draft.title,
        operations: job.operations,
        summary: job.draft.summary,
      });
      if (this.disposed) return false;
      const latest = this.record.draft;
      const snapshot = this.record.snapshot && this.record.snapshot.revision > result.page.revision ? this.record.snapshot : result.page;
      const appliedRevision = result.appliedRevision ?? result.page.revision;
      // A duplicate acknowledgement can contain a newer server page. Only use the actual committed edit as the next edit's base.
      const base = appliedRevision === result.page.revision ? result.page : {
        ...job.draft.base,
        title: job.draft.title,
        revision: appliedRevision,
        blocks: job.draft.blocks.map((block, index) => ({ ...block, pageId: this.pageId, orderKey: (index + 1) * 1000, updatedAt: job.draft.base.updatedAt })),
      };
      this.record = {
        snapshot,
        draft: latest && latest.sequence !== job.draft.sequence ? { ...latest, base } : undefined,
        blocked: snapshot.deletedAt && latest?.sequence !== job.draft.sequence ? 'missing' : undefined,
      };
      this.retryDelay = 1_500;
      await this.saveLocal();
      this.status = this.record.blocked || (this.record.draft ? 'local' : 'synced');
      this.publish();
      window.dispatchEvent(new CustomEvent(PAGE_SYNC_EVENT, { detail: snapshot }));
      return true;
    } catch (error) {
      if (this.disposed) return false;
      if (error instanceof ApiConflictError) {
        const current = this.record.draft!;
        const server = error.currentPage;
        const content = mergePageContent(editablePage(current.base), current, editablePage(server));
        this.record = {
          snapshot: server,
          draft: content ? { ...current, ...content, base: server, draftId: crypto.randomUUID() } : current,
          blocked: content ? undefined : 'conflict',
        };
        this.status = content ? 'local' : 'conflict';
        await this.saveLocal().catch(() => {});
        this.publish();
        return Boolean(content);
      }
      if (error instanceof ApiError && (error.status === 404 || error.status === 410)) {
        this.receiveMissing();
      } else {
        this.status = 'error';
        this.publish();
        this.schedule(this.retryDelay);
        this.retryDelay = Math.min(30_000, this.retryDelay * 2);
      }
      return false;
    }
  }

  async discardDraft() {
    await this.active;
    this.record = { snapshot: this.record.snapshot };
    await this.saveLocal();
    this.status = 'synced';
    this.publish();
  }

  dispose() { this.disposed = true; clearTimeout(this.timer); this.listeners.clear(); }
}

export function getPageSync(pageId: string): PageSync {
  let sync = sessions.get(pageId);
  if (!sync) {
    sync = new PageSync(pageId);
    sessions.set(pageId, sync);
  }
  return sync;
}

export function clearPageSyncSessions() {
  sessions.forEach((session) => session.dispose());
  sessions.clear();
}

export async function recoverableDrafts(): Promise<{ draft: LocalDraft; reason: string }[]> {
  const keys = await offlineStore.keys(prefix);
  const records = await Promise.all(keys.map((key) => offlineStore.read<CacheRecord>(String(key))));
  return records.flatMap((record) => record?.draft && record.blocked ? [{ draft: record.draft, reason: record.blocked }] : []);
}

export async function replayOfflineQueue(): Promise<void> {
  const keys = await offlineStore.keys(prefix).catch(() => []);
  const records = await Promise.all(keys.map((key) => offlineStore.read<CacheRecord>(String(key)).catch(() => undefined)));
  await Promise.allSettled(records.flatMap((record) => record?.draft && !record.blocked ? [getPageSync(record.draft.base.id).flush()] : []));
}
