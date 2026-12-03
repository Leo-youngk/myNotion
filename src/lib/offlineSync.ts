import type { BlockOperation, PageWithBlocks } from '../types/workspace';
import { api, ApiConflictError, ApiError } from './api';
import { offlineStore } from './offlineStore';
import { diffPageBlocks, editablePage, mergePageContent, type PageContent } from './pageMerge';
import { generateUuid } from './uuid';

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
const MAX_SESSIONS = 40;
const LOCAL_SAVE_THROTTLE_MS = 600;
const sessions = new Map<string, PageSync>();

export class PageSync {
  record: CacheRecord = {};
  status: SaveStatus = 'synced';
  ready: Promise<void>;
  private hydrated = false;
  private preHydrateMutated = false;
  private saveVersion = 0;
  private savedVersion = 0;
  private saveLoop: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private active: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private localSaveTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 1_500;
  private sequence = 0;
  private disposed = false;

  constructor(readonly pageId: string) {
    this.ready = this.hydrate();
  }

  private async hydrate() {
    try {
      const cached =
        (await offlineStore.read<CacheRecord>(prefix + this.pageId)) ||
        ({ snapshot: await offlineStore.read<PageWithBlocks>('page:' + this.pageId) } as CacheRecord);
      if (this.disposed) return;

      // Non-destructively merge IDB state with any live memory updates that arrived before hydration finished.
      const mem = this.record;
      const snapshot =
        mem.snapshot && cached.snapshot
          ? mem.snapshot.revision >= cached.snapshot.revision
            ? mem.snapshot
            : cached.snapshot
          : mem.snapshot || cached.snapshot;

      const draft = mem.draft || cached.draft;
      const job = mem.draft ? mem.job : cached.job;
      let blocked = mem.blocked ?? cached.blocked;
      if (snapshot && !snapshot.deletedAt && blocked === 'missing' && mem.snapshot === snapshot) {
        blocked = undefined;
      } else if (snapshot?.deletedAt && draft) {
        blocked = 'missing';
      }

      this.record = { snapshot, draft, job, blocked };
      this.sequence = Math.max(this.sequence, draft?.sequence || 0);
      if (blocked) this.status = blocked;
      else if (draft && this.status !== 'saving') this.status = 'local';
      this.hydrated = true;
      if (this.preHydrateMutated) {
        this.preHydrateMutated = false;
        void this.saveLocal().catch(() => {});
      }
    } catch {
      this.hydrated = true;
      this.status = 'error';
    }
    this.publish();
  }

  isEvictable(): boolean {
    return this.listeners.size === 0 && !this.record.draft && !this.active && !this.saveLoop;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() { this.listeners.forEach((listener) => listener()); }

  /** Coalesces rapid local writes so at most 1 IDB write is in flight + 1 pending with the latest record. */
  private async saveLocal(): Promise<void> {
    if (!this.hydrated) await this.ready;
    if (this.disposed) return;
    const targetVersion = ++this.saveVersion;
    if (!this.saveLoop) {
      this.saveLoop = (async () => {
        while (!this.disposed && this.savedVersion < this.saveVersion) {
          const writingVersion = this.saveVersion;
          const snapshot = this.record;
          await offlineStore.write(prefix + this.pageId, snapshot);
          this.savedVersion = writingVersion;
        }
      })().finally(() => {
        this.saveLoop = null;
      });
    }
    try {
      await this.saveLoop;
      if (!this.disposed && this.savedVersion < targetVersion) {
        await this.saveLocal();
      }
    } catch (err) {
      if (!this.disposed) {
        this.status = 'error';
        this.publish();
      }
      throw err;
    }
  }

  /** Memory-only seed used during initial view mount so unread IDB drafts are never overwritten. */
  seedSnapshotIfEmpty(page: PageWithBlocks) {
    if (this.disposed || this.record.snapshot) return;
    this.record = { ...this.record, snapshot: page };
    this.publish();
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
    if (!this.hydrated) {
      this.preHydrateMutated = true;
      return;
    }
    void this.saveLocal().catch(() => {});
  }

  receiveMissing() {
    if (this.disposed) return;
    if (!this.hydrated) {
      void this.ready.then(() => {
        if (!this.disposed) this.receiveMissing();
      });
      return;
    }
    if (!this.record.draft) return;
    this.record = { ...this.record, blocked: 'missing' };
    this.status = 'missing';
    this.publish();
    void this.saveLocal().catch(() => {});
  }

  stage(content: PageContent, summary: string) {
    const base = this.record.draft?.base || this.record.snapshot;
    if (!base || this.disposed) return;
    const draft: LocalDraft = { ...content, base, sequence: ++this.sequence, draftId: generateUuid(), summary };
    this.record = { ...this.record, draft };
    if (!this.record.blocked && this.status !== 'saving') this.status = 'local';
    this.publish();
    if (!this.hydrated) {
      this.preHydrateMutated = true;
    } else {
      this.scheduleLocalSave();
    }
    if (!this.record.blocked) this.schedule(450);
  }

  /**
   * Typing stages a new draft every few keystrokes; cloning the whole record (snapshot + draft) into
   * IndexedDB each time is main-thread work that grows with the page. Throttle local persistence to
   * once per LOCAL_SAVE_THROTTLE_MS: flush()/pushOne() still persist immediately before any network
   * push (including pagehide/visibilitychange flushes), so at most that window of keystrokes is
   * memory-only if the process is killed mid-burst.
   */
  private scheduleLocalSave() {
    if (this.localSaveTimer !== undefined) return;
    this.localSaveTimer = setTimeout(() => {
      this.localSaveTimer = undefined;
      void this.saveLocal().catch(() => {});
    }, LOCAL_SAVE_THROTTLE_MS);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush(); }, delay);
  }

  flush(): Promise<void> {
    if (this.localSaveTimer !== undefined) {
      clearTimeout(this.localSaveTimer);
      this.localSaveTimer = undefined;
      void this.saveLocal().catch(() => {});
    }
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
    // Skip no-op round-trips when neither title nor blocks actually changed relative to base.
    if (!this.record.job && job.operations.length === 0 && job.draft.title === job.draft.base.title) {
      const latest = this.record.draft;
      if (latest && latest.sequence === draft.sequence) {
        this.record = { snapshot: this.record.snapshot ?? draft.base };
        await this.saveLocal().catch(() => {});
        this.status = 'synced';
        this.publish();
      }
      return true;
    }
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
      // Cloud commit already succeeded — isolate local cache write errors so we don't flip a committed page into 'error'.
      await this.saveLocal().catch(() => {});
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
          draft: content ? { ...current, ...content, base: server, draftId: generateUuid() } : current,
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
    clearTimeout(this.timer);
    await this.ready;
    await this.active;
    if (this.disposed) return;
    const cleanRecord: CacheRecord = { snapshot: this.record.snapshot };
    await offlineStore.write(prefix + this.pageId, cleanRecord);
    this.record = cleanRecord;
    this.status = 'synced';
    this.publish();
  }

  dispose() { this.disposed = true; clearTimeout(this.timer); clearTimeout(this.localSaveTimer); this.listeners.clear(); }
}

function evictIdleSessions() {
  if (sessions.size <= MAX_SESSIONS) return;
  for (const [id, session] of sessions) {
    if (sessions.size <= MAX_SESSIONS) break;
    if (session.isEvictable()) {
      session.dispose();
      sessions.delete(id);
    }
  }
}

export function getPageSync(pageId: string): PageSync {
  let sync = sessions.get(pageId);
  if (sync) {
    sessions.delete(pageId);
    sessions.set(pageId, sync);
    return sync;
  }
  sync = new PageSync(pageId);
  sessions.set(pageId, sync);
  evictIdleSessions();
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
