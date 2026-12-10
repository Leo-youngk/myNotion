import type { PageWithBlocks } from '../types/workspace';
import { api, ApiConflictError, ApiError } from './api';
import { offlineStore } from './offlineStore';
import { diffPageBlocks, editablePage, mergePageContent, sameEditingBlocks, type EditingBlock, type PageContent } from './pageMerge';
import {
  baseBlocksOf, encodeRecord, keptDraftKey, listRecordKeys, loadRecord, pageIdFromKey, recordKey, snapshotKey, snapshotMark, UNREADABLE_PREFIX,
  type CacheRecord, type LocalDraft,
} from './pageSyncStore';
import { generateUuid } from './uuid';

export type { LocalDraft } from './pageSyncStore';
export const PAGE_SYNC_EVENT = 'mynotion:page-sync';

type SaveStatus = 'synced' | 'local' | 'saving' | 'offline' | 'conflict' | 'missing' | 'error';
const MAX_SESSIONS = 40;
/** Local drafts are written to IndexedDB at most this often while typing; sends and hiding the page write at once. */
const PERSIST_DELAY = 300;
const sessions = new Map<string, PageSync>();

/** A request the server will never accept as written (retrying the same job cannot help). */
const isRejection = (error: ApiError) => [400, 413, 422].includes(error.status);
/** 4xx answers that say "try later" rather than "no". */
const isTransient = (error: ApiError) => error.status >= 500 || [408, 425, 429].includes(error.status);

interface QueuedStage {
  content: PageContent;
  summary: string;
  basis: EditingBlock[] | undefined;
}

/**
 * Offline queue and autosave of one page.
 *
 * The page is owned by this object. The editor stages edits (`stage`), tells it which content it was
 * derived from (`basis`) so that concurrent changes are merged instead of overwritten, and shows
 * whatever this object publishes. Everything that reaches IndexedDB goes through `saveLocal`, the
 * only writer, which always writes the newest state last.
 */
export class PageSync {
  record: CacheRecord = {};
  status: SaveStatus = 'synced';
  ready: Promise<void>;
  private hydrated = false;
  /** Edits staged before IndexedDB was read. They are merged with the stored draft once it is known. */
  private queuedStage: QueuedStage | null = null;
  private memoryTouched = false;
  private keptDraft: LocalDraft | undefined;
  private persistedMark: string | undefined;
  private saveVersion = 0;
  private savedVersion = 0;
  private saveLoop: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();
  private active: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 1_500;
  private sequence = 0;
  private disposed = false;
  private suspended = false;

  constructor(readonly pageId: string) {
    this.ready = this.hydrate();
  }

  private async hydrate() {
    try {
      const stored = await loadRecord(recordKey(this.pageId));
      const cached: CacheRecord = stored?.record ?? { snapshot: await offlineStore.read<PageWithBlocks>('page:' + this.pageId) };
      if (this.disposed) return;
      this.persistedMark = stored?.snapshotMark;

      // Non-destructively merge IDB state with any live memory updates that arrived before hydration finished.
      const mem = this.record;
      const snapshot =
        mem.snapshot && cached.snapshot
          ? mem.snapshot.revision >= cached.snapshot.revision
            ? mem.snapshot
            : cached.snapshot
          : mem.snapshot || cached.snapshot;

      const draft = cached.draft;
      let blocked = mem.blocked ?? cached.blocked;
      if (snapshot && !snapshot.deletedAt && blocked === 'missing' && mem.snapshot === snapshot) {
        blocked = undefined;
      } else if (snapshot?.deletedAt && draft) {
        blocked = 'missing';
      }

      this.record = { snapshot, draft, job: cached.job, blocked };
      this.sequence = Math.max(this.sequence, draft?.sequence || 0);
      if (blocked) this.status = blocked;
      else if (draft && this.status !== 'saving') this.status = 'local';
      this.hydrated = true;
      const queued = this.queuedStage;
      this.queuedStage = null;
      if (queued) this.applyQueued(queued);
      if (queued || this.memoryTouched || this.record.snapshot !== cached.snapshot) {
        this.memoryTouched = false;
        this.requestSave();
      }
    } catch {
      this.hydrated = true;
      this.status = 'error';
      // A record that cannot be rebuilt would be overwritten by the next save: keep a copy of the raw bytes.
      void offlineStore.read(recordKey(this.pageId)).then((raw) => raw && offlineStore.write(UNREADABLE_PREFIX + this.pageId, raw)).catch(() => {});
      const queued = this.queuedStage;
      this.queuedStage = null;
      if (queued) this.commitStage(queued.content, queued.summary, queued.basis);
    }
    this.publish();
  }

  isEvictable(): boolean {
    return this.listeners.size === 0 && !this.record.draft && !this.active && !this.saveLoop && !this.persistTimer;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() { this.listeners.forEach((listener) => listener()); }

  /** Persist before an app update without waiting for a network sync. */
  persistLocal(): Promise<void> { return this.saveLocal(); }

  /** Schedules a coalesced write: typing produces one IndexedDB write per PERSIST_DELAY, not one per emit. */
  private requestSave() {
    if (!this.hydrated || this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.saveLocal().catch(() => {});
    }, PERSIST_DELAY);
  }

  /**
   * The only code path that writes this page's IndexedDB record. At most one write is in flight and
   * one is pending, and the pending one reads `this.record` when it runs, so the newest state is
   * always the last one stored.
   */
  private async saveLocal(): Promise<void> {
    if (!this.hydrated) await this.ready;
    if (this.disposed) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    const targetVersion = ++this.saveVersion;
    if (!this.saveLoop) {
      this.saveLoop = (async () => {
        while (!this.disposed && this.savedVersion < this.saveVersion) {
          const writingVersion = this.saveVersion;
          const { entries, snapshotMark } = encodeRecord(this.pageId, this.record, this.persistedMark, this.keptDraft);
          await offlineStore.writeMany(entries);
          this.persistedMark = snapshotMark;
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
    const changed = snapshotMark(this.record.snapshot) !== snapshotMark(page);
    const blockedBefore = this.record.blocked;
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
      this.memoryTouched = true;
      return;
    }
    if (changed || this.record.blocked !== blockedBefore) this.requestSave();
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
    this.requestSave();
  }

  /**
   * Stages the editor's content as the page's local draft.
   * `basis` is the content the editor derived `content` from (what it last received from or sent to
   * this object). If the draft has changed since, for example because a merge with the server
   * published new content, both changes are merged; when they overlap the page enters the conflict
   * state with the editor's content kept as the draft, so neither side is overwritten silently.
   */
  stage(content: PageContent, summary: string, basis?: EditingBlock[]) {
    if (this.disposed) return;
    if (!this.hydrated) {
      // IndexedDB may hold a draft from the previous session. Do not create a competing draft before it is known.
      const known = this.record.snapshot && baseBlocksOf(this.record.snapshot);
      this.queuedStage = { content, summary, basis: this.queuedStage ? this.queuedStage.basis : basis ?? known };
      return;
    }
    this.commitStage(content, summary, basis);
  }

  private commitStage(content: PageContent, summary: string, basis: EditingBlock[] | undefined) {
    const base = this.record.draft?.base || this.record.snapshot;
    if (!base) return;
    const current = this.record.draft?.blocks ?? baseBlocksOf(base);
    let blocks = content.blocks;
    let conflict = false;
    if (basis && !sameEditingBlocks(basis, current)) {
      const merged = mergePageContent(
        { title: content.title, blocks: basis },
        content,
        { title: content.title, blocks: current },
      );
      if (merged) blocks = merged.blocks;
      else conflict = true;
    }
    const draft: LocalDraft = { title: content.title, blocks, base, sequence: ++this.sequence, draftId: generateUuid(), summary };
    this.record = { ...this.record, draft, ...(conflict ? { blocked: 'conflict' as const } : {}) };
    if (conflict) this.status = 'conflict';
    else if (!this.record.blocked && this.status !== 'saving') this.status = 'local';
    this.publish();
    this.requestSave();
    if (!this.record.blocked) this.schedule(450);
  }

  /** Combines edits typed before hydration with the draft of a previous session. Keeps both when they overlap. */
  private applyQueued({ content, summary, basis }: QueuedStage) {
    const { snapshot, draft: stored } = this.record;
    if (!stored || !snapshot) return this.commitStage(content, summary, basis);
    // Bring the stored draft up to the page the editor was opened on, then merge the typed edits into it.
    let storedContent: PageContent | null = stored;
    if (snapshot.revision !== stored.base.revision) {
      storedContent = !this.record.job && snapshot.revision > stored.base.revision
        ? mergePageContent(editablePage(stored.base), stored, editablePage(snapshot))
        : null;
    }
    const merged = storedContent && mergePageContent(
      { title: snapshot.title, blocks: basis ?? baseBlocksOf(snapshot) },
      content,
      storedContent,
    );
    if (merged) {
      const base = storedContent === stored ? stored.base : snapshot;
      this.record = { ...this.record, draft: { ...stored, ...merged, base, sequence: ++this.sequence, draftId: generateUuid(), summary } };
      this.status = this.record.blocked ?? 'local';
      if (!this.record.blocked) this.schedule(450);
      return;
    }
    // The two drafts overlap. Show what was just typed, set the earlier draft aside, and let the user decide.
    this.keptDraft = stored;
    this.record = {
      snapshot,
      draft: { ...content, base: snapshot, sequence: ++this.sequence, draftId: generateUuid(), summary },
      blocked: 'conflict',
    };
    this.status = 'conflict';
  }

  private schedule(delay: number) {
    if (this.suspended || this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush(); }, delay);
  }

  flush(): Promise<void> {
    // Leaving the page or going to the background asks for a flush. The coalesced local write must land now,
    // even while a push is in flight: iOS may suspend the app before that push (or the timer) completes.
    const persisted = this.persistTimer ? this.saveLocal().catch(() => {}) : null;
    if (this.active) return persisted ? Promise.all([this.active, persisted]).then(() => undefined) : this.active;
    clearTimeout(this.timer);
    const run = async () => {
      await this.ready;
      if (persisted) await persisted;
      else if (this.persistTimer) await this.saveLocal().catch(() => {});
      while (!this.disposed && !this.suspended && this.record.draft && !this.record.blocked) {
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
      operations: diffPageBlocks(baseBlocksOf(draft.base), draft.blocks),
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
      if (this.disposed || this.suspended) return false;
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
      if (this.disposed || this.suspended) return false;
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
      } else if (error instanceof ApiError && !isTransient(error)) {
        // The server answered "no". Retrying the same request would loop forever, so stop the timer.
        // A rejected job is dropped (nothing was committed) so the next edit or retry sends a fresh one.
        if (isRejection(error)) this.record = { ...this.record, job: undefined };
        this.status = 'error';
        await this.saveLocal().catch(() => {});
        this.publish();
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
    const previous = this.record;
    const previousStatus = this.status;
    this.record = { snapshot: previous.snapshot };
    this.status = 'synced';
    try {
      // Through the single writer, so a save that was already in flight cannot be the last one stored.
      await this.saveLocal();
    } catch (error) {
      if (this.record.snapshot === previous.snapshot && !this.record.draft) {
        this.record = previous;
        this.status = previousStatus;
      }
      throw error;
    }
    this.publish();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.persistTimer);
    this.listeners.clear();
  }

  suspend() { this.suspended = true; clearTimeout(this.timer); }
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

/**
 * The revision this device already holds for a page (its own committed save, or the last copy it absorbed), read
 * without opening a sync session. A change event at or below it describes what this device already shows.
 */
export function knownPageRevision(pageId: string): number | undefined {
  return sessions.get(pageId)?.record.snapshot?.revision;
}

export function clearPageSyncSessions() {
  sessions.forEach((session) => session.dispose());
  sessions.clear();
}

export async function persistLocalPageDrafts(): Promise<void> {
  await Promise.all([...sessions.values()].map((session) => session.persistLocal()));
}

export async function recoverableDrafts(): Promise<{ draft: LocalDraft; reason: string }[]> {
  const keys = await listRecordKeys();
  const stored = await Promise.all(keys.map((key) => loadRecord(key).catch(() => undefined)));
  return stored.flatMap((entry) => entry?.record.draft && entry.record.blocked ? [{ draft: entry.record.draft, reason: entry.record.blocked }] : []);
}

/**
 * IndexedDB keys holding edits the server has not acknowledged: drafts, in-flight jobs, set-aside drafts and copies
 * of unreadable records, plus the snapshots they are based on. Signing out keeps these, so nothing typed is lost.
 */
export async function unsyncedDraftKeys(): Promise<Set<string>> {
  const keep = new Set<string>();
  // An unreadable inventory is not an empty inventory. Callers must abort destructive cache cleanup on failure.
  for (const key of await offlineStore.keys(UNREADABLE_PREFIX)) keep.add(String(key));
  for (const key of await listRecordKeys()) {
    const entry = await loadRecord(key).catch(() => null);
    if (entry === null || entry?.record.draft || entry?.record.job) {
      keep.add(key); // An unreadable record is kept as well: it may hold a draft.
      keep.add(snapshotKey(pageIdFromKey(key)));
    }
  }
  return keep;
}

/** A restore starts a new cloud timeline. Old offline edits survive for recovery, but must never replay over it. */
export async function quarantineLocalPageDrafts(): Promise<void> {
  sessions.forEach((session) => session.suspend());
  await persistLocalPageDrafts();
  for (const key of await listRecordKeys()) {
    const pageId = pageIdFromKey(key);
    if (key !== recordKey(pageId)) continue; // Already quarantined, never replayed.
    const entry = await loadRecord(key);
    if (!entry?.record.draft && !entry?.record.job) continue;
    const draft = entry.record.draft ?? entry.record.job!.draft;
    // Keep the complete base with the recovery copy. A new timeline's snapshot can now replace the live key safely.
    await offlineStore.write(keptDraftKey(pageId, draft.draftId), { draft, blocked: 'conflict' });
    await offlineStore.remove(key);
  }
}

export async function replayOfflineQueue(): Promise<void> {
  const keys = await listRecordKeys().catch(() => [] as string[]);
  const stored = await Promise.all(keys.map((key) => loadRecord(key).then((entry) => entry && { key, record: entry.record }).catch(() => undefined)));
  await Promise.allSettled(stored.flatMap((entry) => entry?.record.draft && !entry.record.blocked ? [getPageSync(pageIdFromKey(entry.key)).flush()] : []));
}
