import type { BootstrapPayload, ChatThreadWithMessages } from '../types/workspace';

const DB_NAME = 'notion_personal_pwa_v1';
const STORE = 'kv';
let connection: Promise<IDBDatabase> | undefined;
let cacheGeneration = 0;

function open(): Promise<IDBDatabase> {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
        if (!request.result.objectStoreNames.contains('sync_queue')) request.result.createObjectStore('sync_queue', { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        db.onclose = () => { connection = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
    connection.catch(() => { connection = undefined; });
  }
  return connection;
}

function isDisconnectedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  const message = 'message' in err ? String((err as { message?: unknown }).message) : '';
  return (
    name === 'InvalidStateError' ||
    name === 'UnknownError' ||
    /closing|closed|connection/i.test(message)
  );
}

async function runWithRetry<T>(generation: number, fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = await open();
    if (generation !== cacheGeneration) throw new Error('本地会话已结束');
    try {
      return await fn(db);
    } catch (err) {
      if (attempt === 0 && isDisconnectedError(err)) {
        try { db.close(); } catch { /* ignore */ }
        connection = undefined;
        continue;
      }
      throw err;
    }
  }
  throw new Error('本地保存失败');
}

async function transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const generation = cacheGeneration;
  return runWithRetry(generation, (db) => new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    request.onerror = () => reject(request.error ?? new Error('本地保存失败'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'));
    transaction.onerror = () => reject(transaction.error ?? new Error('本地保存失败'));
  }));
}

async function update<T>(key: string, change: (previous: T | undefined) => T): Promise<void> {
  const generation = cacheGeneration;
  return runWithRetry(generation, (db) => new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const request = store.get(key);
    request.onerror = () => reject(request.error ?? new Error('本地读取失败'));
    request.onsuccess = () => {
      try {
        const next = change(request.result);
        store.put(next, key);
      } catch (err) {
        try { transaction.abort(); } catch { /* ignore */ }
        reject(err);
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'));
    transaction.onerror = () => reject(transaction.error ?? new Error('本地保存失败'));
  }));
}

const read = <T>(key: string): Promise<T | undefined> => transact('readonly', (store) => store.get(key));
const write = (key: string, value: unknown) => transact('readwrite', (store) => store.put(value, key));
const remove = (key: string) => transact('readwrite', (store) => store.delete(key));
/** Writes several keys in one transaction: either all of them are stored or none. */
async function writeMany(entries: readonly (readonly [string, unknown])[]): Promise<void> {
  const generation = cacheGeneration;
  return runWithRetry(generation, (db) => new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    for (const [key, value] of entries) store.put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'));
    transaction.onerror = () => reject(transaction.error ?? new Error('本地保存失败'));
  }));
}
const readCache = <T>(key: string) => read<T>(key).catch(() => undefined);

export const offlineStore = {
  read, write, writeMany, update, remove,
  keys: (prefix: string) => transact('readonly', (store) => store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
  getBootstrap: () => readCache<BootstrapPayload>('bootstrap'),
  setBootstrap: (payload: BootstrapPayload) => write('bootstrap', payload).catch(() => undefined),
  getThread: (threadId: string) => readCache<ChatThreadWithMessages>('thread:' + threadId),
  setThread: (thread: ChatThreadWithMessages) => write('thread:' + thread.id, thread).catch(() => undefined),
  removeThread: (threadId: string) => remove('thread:' + threadId).catch(() => undefined),
  /**
   * Removes everything stored for the signed-in workspace. Keys in `keep` (unsynced page drafts) survive, so an
   * expired or revoked session never discards edits that have not reached the server yet.
   */
  async clearPrivate(keep: ReadonlySet<string> = new Set()) {
    cacheGeneration += 1;
    const generation = cacheGeneration;
    await runWithRetry(generation, (db) => new Promise<void>((resolve, reject) => {
      const names = Array.from(db.objectStoreNames);
      if (names.length === 0) {
        resolve();
        return;
      }
      const transaction = db.transaction(names, 'readwrite');
      for (const name of names) {
        const store = transaction.objectStore(name);
        if (name !== STORE || keep.size === 0) { store.clear(); continue; }
        const keys = store.getAllKeys();
        keys.onsuccess = () => { for (const key of keys.result) if (!keep.has(String(key))) store.delete(key); };
      }
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error('本地清理失败'));
      transaction.onerror = () => reject(transaction.error ?? new Error('本地清理失败'));
    }));
  },
};
