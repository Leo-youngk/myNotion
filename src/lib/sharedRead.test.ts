import test from 'node:test';
import assert from 'node:assert/strict';
import { SharedRead } from './sharedRead';
import { PageMemoryCache } from './workspaceCache';
import { api } from './api';
import type { PageWithBlocks } from '../types/workspace';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('prefetch and foreground callers join one read; invalidation cannot delete a newer request', async () => {
  const reads = new SharedRead<number>();
  const old = deferred<number>();
  let commits = 0;
  const first = reads.run('p', () => old.promise, (value) => { commits++; return value; });
  assert.equal(reads.run('p', () => Promise.resolve(99), (value) => value), first);
  reads.invalidate('p');
  const fresh = deferred<number>();
  const second = reads.run('p', () => fresh.promise, (value) => { commits++; return value; });
  const rejected = assert.rejects(first, /失效/);
  old.resolve(1);
  await rejected;
  assert.equal(reads.run('p', () => Promise.resolve(99), (value) => value), second);
  fresh.resolve(2);
  assert.equal(await second, 2);
  assert.equal(commits, 1);
});

test('session clear rejects pending data without committing; a failed read can retry', async () => {
  const reads = new SharedRead<number>();
  const pending = deferred<number>();
  let committed = false;
  const request = reads.run('p', () => pending.promise, (value) => { committed = true; return value; });
  reads.clear();
  const rejected = assert.rejects(request);
  pending.resolve(1);
  await rejected;
  assert.equal(committed, false);
  await assert.rejects(reads.run('p', () => Promise.reject(new Error('network')), (value) => value), /network/);
  assert.equal(await reads.run('p', () => Promise.resolve(3), (value) => value), 3);
});

test('opening prefetched/created pages skips duplicate reads, and workspace changes force fresh reads', async () => {
  const original = api.getPage;
  const page = { id: 'p', revision: 1, blocks: [], children: [], backlinks: [] } as unknown as PageWithBlocks;
  let calls = 0;
  const pending = deferred<PageWithBlocks>();
  api.getPage = async () => { calls++; return pending.promise; };
  try {
    const cache = new PageMemoryCache();
    cache.prefetch('p');
    const opening = cache.load('p');
    pending.resolve(page);
    assert.equal(await opening, page);
    assert.equal(calls, 1);
    assert.equal(await cache.load('p'), page);
    assert.equal(calls, 1);
    cache.invalidate('p');
    await cache.load('p');
    assert.equal(calls, 2);
    const created = { ...page, id: 'new' };
    cache.commit(created);
    assert.equal(await cache.load('new'), created);
    assert.equal(calls, 2);
    cache.commit({ ...page, revision: 5 });
    cache.invalidate('p');
    assert.equal((await cache.load('p')).revision, 5, 'a late server snapshot cannot replace newer local revision');
  } finally { api.getPage = original; }
});

test('conditional page reads reuse only validated server snapshots, never a local draft', async () => {
  const original = api.getPage;
  const server = { id: 'p', revision: 1, title: 'server', blocks: [], children: [], backlinks: [] } as unknown as PageWithBlocks;
  const validations: Array<{ etag: string; page: PageWithBlocks } | undefined> = [];
  api.getPage = async (_id, validation, onEtag) => {
    validations.push(validation);
    onEtag?.('"v1"');
    return validation?.page ?? server;
  };
  try {
    const cache = new PageMemoryCache();
    await cache.fetchFresh('p');
    cache.set({ ...server, title: 'local draft' });
    await cache.fetchFresh('p');
    assert.equal(validations[1]?.page, server);
    cache.commit({ ...server, revision: 2 });
    await cache.fetchFresh('p');
    assert.equal(validations[2], undefined);
    cache.clear();
    await cache.fetchFresh('p');
    assert.equal(validations[3], undefined);
  } finally { api.getPage = original; }
});

test('HTTP 304 returns the validated page without parsing an empty response body', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { setTimeout, clearTimeout } as unknown as Window & typeof globalThis;
  const page = { id: 'p', revision: 1 } as PageWithBlocks;
  let responseTag: string | null = null;
  globalThis.fetch = async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('If-None-Match'), '"v1"');
    return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
  };
  try {
    assert.equal(await api.getPage('p', { etag: '"v1"', page }, (etag) => { responseTag = etag; }), page);
    assert.equal(responseTag, '"v1"');
  } finally { globalThis.fetch = originalFetch; globalThis.window = originalWindow; }
});
