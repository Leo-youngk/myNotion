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

async function transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const generation = cacheGeneration;
  const db = await open();
  if (generation !== cacheGeneration) throw new Error('本地会话已结束');
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'));
  });
}

async function update<T>(key: string, change: (previous: T | undefined) => T): Promise<void> {
  const generation = cacheGeneration;
  const db = await open();
  if (generation !== cacheGeneration) throw new Error('本地会话已结束');
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const request = store.get(key);
    request.onsuccess = () => store.put(change(request.result), key);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('本地保存失败'));
  });
}

const read = <T>(key: string): Promise<T | undefined> => transact('readonly', (store) => store.get(key));
const write = (key: string, value: unknown) => transact('readwrite', (store) => store.put(value, key));
const remove = (key: string) => transact('readwrite', (store) => store.delete(key));
const readCache = <T>(key: string) => read<T>(key).catch(() => undefined);

export const offlineStore = {
  read, write, update, remove,
  keys: (prefix: string) => transact('readonly', (store) => store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
  getBootstrap: () => readCache<BootstrapPayload>('bootstrap'),
  setBootstrap: (payload: BootstrapPayload) => write('bootstrap', payload).catch(() => undefined),
  getThread: (threadId: string) => readCache<ChatThreadWithMessages>('thread:' + threadId),
  setThread: (thread: ChatThreadWithMessages) => write('thread:' + thread.id, thread).catch(() => undefined),
  removeThread: (threadId: string) => remove('thread:' + threadId).catch(() => undefined),
  async clearPrivate() {
    cacheGeneration += 1;
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(Array.from(db.objectStoreNames), 'readwrite');
      for (const name of db.objectStoreNames) transaction.objectStore(name).clear();
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  },
};
