import type {
  BlockOperation,
  BootstrapPayload,
  ChatThreadWithMessages,
  PageWithBlocks,
} from '../types/workspace';

const DB_NAME = 'notion_personal_pwa_v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';
const STORE_QUEUE = 'sync_queue';
const PAGE_DRAFT_DEBOUNCE_MS = 400;

/** Fired on window whenever the offline sync queue gains an item. */
export const QUEUE_CHANGED_EVENT = 'mynotion:sync-queue-changed';

export interface PendingSyncItem {
  id: string;
  pageId: string;
  baseRevision: number;
  title?: string;
  operations: BlockOperation[];
  opId: string;
  createdAt: string;
}

/** Queue items are coalesced per page: every save is a full `replace_all`, so only the newest one matters. */
export function queueIdForPage(pageId: string): string {
  return `page:${pageId}`;
}

// One shared connection. Opening a new IDB connection per read/write (the old behaviour) leaks
// connections and adds 5–20 ms to every keystroke-driven cache write on iOS Safari.
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      dbPromise = null;
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
      if (!db.objectStoreNames.contains(STORE_QUEUE)) db.createObjectStore(STORE_QUEUE, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      resolve(null);
    };
  });
  return dbPromise;
}

/** Runs one request in its own transaction; never throws, resolves `fallback` on any IDB failure. */
async function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest | void,
  fallback: T
): Promise<T> {
  const db = await openDb();
  if (!db) return fallback;
  return new Promise<T>((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeName, mode);
    } catch {
      // Connection was closed underneath us (e.g. Safari evicted it in the background): reopen next time.
      dbPromise = null;
      resolve(fallback);
      return;
    }
    let result: T = fallback;
    try {
      const req = fn(tx.objectStore(storeName));
      if (req) {
        req.onsuccess = () => {
          result = (req.result ?? fallback) as T;
        };
      }
    } catch {
      resolve(fallback);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => resolve(fallback);
    tx.onabort = () => resolve(fallback);
  });
}

const kvGet = <T>(key: string) => runTx<T | null>(STORE_KV, 'readonly', (s) => s.get(key), null);
const kvSet = (key: string, value: unknown) => runTx<void>(STORE_KV, 'readwrite', (s) => void s.put(value, key), undefined);

// Debounced page draft cache: typing used to structured-clone the whole page into IDB on every change.
const pendingPageDrafts = new Map<string, PageWithBlocks>();
let draftTimer: ReturnType<typeof setTimeout> | null = null;

function flushPageDrafts(): Promise<void> {
  if (draftTimer !== null) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (pendingPageDrafts.size === 0) return Promise.resolve();
  const drafts = [...pendingPageDrafts.values()];
  pendingPageDrafts.clear();
  return Promise.all(drafts.map((p) => kvSet(`page:${p.id}`, p))).then(() => undefined);
}

if (typeof window !== 'undefined') {
  const flushOnHide = () => {
    if (document.visibilityState === 'hidden') void flushPageDrafts();
  };
  document.addEventListener('visibilitychange', flushOnHide);
  window.addEventListener('pagehide', () => void flushPageDrafts());
}

export const offlineStore = {
  getBootstrap: () => kvGet<BootstrapPayload>('bootstrap'),
  setBootstrap: (payload: BootstrapPayload) => kvSet('bootstrap', payload),

  async getPage(pageId: string): Promise<PageWithBlocks | null> {
    const pending = pendingPageDrafts.get(pageId);
    if (pending) return pending;
    return kvGet<PageWithBlocks>(`page:${pageId}`);
  },
  /** Immediate write (server-confirmed snapshots). Supersedes any pending local draft of the page. */
  setPage(page: PageWithBlocks): Promise<void> {
    pendingPageDrafts.delete(page.id);
    return kvSet(`page:${page.id}`, page);
  },
  /** Debounced write for in-progress local edits. */
  cachePageDraft(page: PageWithBlocks): void {
    pendingPageDrafts.set(page.id, page);
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => void flushPageDrafts(), PAGE_DRAFT_DEBOUNCE_MS);
  },
  flushPageDrafts,

  getThread: (threadId: string) => kvGet<ChatThreadWithMessages>(`thread:${threadId}`),
  setThread: (thread: ChatThreadWithMessages) => kvSet(`thread:${thread.id}`, thread),

  async enqueueOp(item: PendingSyncItem): Promise<void> {
    const id = queueIdForPage(item.pageId);
    const existing = await runTx<PendingSyncItem | null>(STORE_QUEUE, 'readonly', (s) => s.get(id), null);
    await runTx<void>(
      STORE_QUEUE,
      'readwrite',
      (s) => void s.put({ ...item, id, createdAt: existing?.createdAt || item.createdAt }),
      undefined
    );
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(QUEUE_CHANGED_EVENT));
  },

  async listQueuedOps(): Promise<PendingSyncItem[]> {
    const items = await runTx<PendingSyncItem[]>(STORE_QUEUE, 'readonly', (s) => s.getAll(), []);
    return [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  },

  removeQueuedOp: (id: string) => runTx<void>(STORE_QUEUE, 'readwrite', (s) => void s.delete(id), undefined),
};

// Pages with a live editor sync their own queue entry (they hold newer content than the queue).
const pagesWithLiveEditor = new Map<string, number>();

export const liveEditors = {
  register(pageId: string): () => void {
    pagesWithLiveEditor.set(pageId, (pagesWithLiveEditor.get(pageId) || 0) + 1);
    return () => {
      const n = (pagesWithLiveEditor.get(pageId) || 1) - 1;
      if (n <= 0) pagesWithLiveEditor.delete(pageId);
      else pagesWithLiveEditor.set(pageId, n);
    };
  },
  has: (pageId: string) => pagesWithLiveEditor.has(pageId),
};
