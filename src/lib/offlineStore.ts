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

export interface PendingSyncItem {
  id: string;
  pageId: string;
  baseRevision: number;
  title?: string;
  operations: BlockOperation[];
  opId: string;
  createdAt: string;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
        if (!db.objectStoreNames.contains(STORE_QUEUE)) {
          db.createObjectStore(STORE_QUEUE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_KV, 'readonly');
    const req = tx.objectStore(STORE_KV).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => resolve(null);
  });
}

async function kvSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_KV, 'readwrite');
    tx.objectStore(STORE_KV).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export const offlineStore = {
  getBootstrap: () => kvGet<BootstrapPayload>('bootstrap'),
  setBootstrap: (payload: BootstrapPayload) => kvSet('bootstrap', payload),

  getPage: (pageId: string) => kvGet<PageWithBlocks>(`page:${pageId}`),
  setPage: (page: PageWithBlocks) => kvSet(`page:${page.id}`, page),

  getThread: (threadId: string) => kvGet<ChatThreadWithMessages>(`thread:${threadId}`),
  setThread: (thread: ChatThreadWithMessages) => kvSet(`thread:${thread.id}`, thread),

  async enqueueOp(item: PendingSyncItem): Promise<void> {
    const db = await openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readwrite');
      tx.objectStore(STORE_QUEUE).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  async listQueuedOps(): Promise<PendingSyncItem[]> {
    const db = await openDb();
    if (!db) return [];
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readonly');
      const req = tx.objectStore(STORE_QUEUE).getAll();
      req.onsuccess = () => {
        const items = (req.result as PendingSyncItem[]) || [];
        resolve(items.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      };
      req.onerror = () => resolve([]);
    });
  },

  async removeQueuedOp(id: string): Promise<void> {
    const db = await openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_QUEUE, 'readwrite');
      tx.objectStore(STORE_QUEUE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },
};
