import assert from 'node:assert/strict';
import test from 'node:test';
import type { BootstrapPayload, ChatThread, Page, RecentItem } from '../types/workspace';
import { warmWhenIdle, type WarmupEnv } from './idleWarmup';
import { createThrottledWriter, joinIds, splitIds } from './shellPersist';
import { applyWorkspaceEvents, reuseUnchanged } from './workspaceEvents';

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    set: (fn: () => void, ms: number) => { const id = nextId++; pending.set(id, { at: now + ms, fn }); return id; },
    clear: (id: unknown) => { pending.delete(id as number); },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...pending].filter(([, entry]) => entry.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        pending.delete(due[0]);
        due[1].fn();
      }
      now = end;
    },
    get timers() { return pending.size; },
  };
}

test('bootstrap writes: first is immediate, a burst becomes one trailing write of the newest value', () => {
  const clock = fakeClock();
  const written: number[] = [];
  const writer = createThrottledWriter<number>({ write: (value) => { written.push(value); }, intervalMs: 5000, timers: clock });
  writer.schedule(1);
  assert.deepEqual(written, [1]);
  for (let i = 2; i <= 50; i++) { writer.schedule(i); clock.advance(100); }
  assert.deepEqual(written, [1], 'nothing is written inside the interval');
  clock.advance(5000);
  assert.deepEqual(written, [1, 50], '49 autosave events cost one write');
  assert.equal(writer.pending, false);
  writer.schedule(51);
  clock.advance(4999);
  assert.deepEqual(written, [1, 50]);
  clock.advance(1);
  assert.deepEqual(written, [1, 50, 51]);
});

test('bootstrap writes: flush (app backgrounded) writes the newest value once; cancel (logout) drops it', () => {
  const clock = fakeClock();
  const written: string[] = [];
  const writer = createThrottledWriter<string>({ write: (value) => { written.push(value); }, intervalMs: 5000, timers: clock });
  writer.schedule('a');
  writer.schedule('b');
  writer.schedule('c');
  writer.flush();
  writer.flush();
  assert.deepEqual(written, ['a', 'c']);
  clock.advance(10_000);
  assert.deepEqual(written, ['a', 'c'], 'the flushed timer does not write again');

  writer.schedule('private-data');
  writer.cancel();
  clock.advance(10_000);
  writer.flush();
  assert.deepEqual(written, ['a', 'c'], 'nothing is written after cancel');
  assert.equal(clock.timers, 0);
  writer.schedule('next-login');
  assert.deepEqual(written, ['a', 'c', 'next-login'], 'the first write after a new session is immediate again');
});

test('bootstrap writes are refused once the session ended, and a failing write never throws', async () => {
  const clock = fakeClock();
  let open = true;
  const written: number[] = [];
  const writer = createThrottledWriter<number>({ write: (value) => { written.push(value); }, intervalMs: 1000, canWrite: () => open, timers: clock });
  writer.schedule(1);
  writer.schedule(2);
  open = false;
  clock.advance(1000);
  assert.deepEqual(written, [1]);
  const failing = createThrottledWriter<number>({ write: () => Promise.reject(new Error('quota')), intervalMs: 1000, timers: clock });
  assert.doesNotThrow(() => failing.schedule(1));
  const throwing = createThrottledWriter<number>({ write: () => { throw new Error('closed'); }, intervalMs: 1000, timers: clock });
  assert.doesNotThrow(() => throwing.schedule(1));
  await flush();
});

test('id keys keep a Set stable while unrelated thread fields change', () => {
  assert.equal(joinIds([]), '');
  assert.deepEqual(splitIds(''), []);
  assert.deepEqual(splitIds(joinIds(['a', 'b-1', 'c'])), ['a', 'b-1', 'c']);
  assert.equal(joinIds(['a', 'b']), joinIds(['a', 'b']));
});

const now = '2026-12-08T00:00:00.000Z';
const mkPage = (id: string, patch: Partial<Page> = {}): Page => ({ id, parentId: null, title: 'T' + id, icon: null, coverKey: null, orderKey: Number(id.replace(/\D/g, '')) || 0, favorite: false, revision: 1, deletedAt: null, createdAt: now, updatedAt: now, ...patch });
const mkThread = (id: string, patch: Partial<ChatThread> = {}): ChatThread => ({ id, title: 'thread ' + id, modelRef: 'm', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, pinned: false, draft: '', state: 'idle', linkedPageId: null, createdAt: now, updatedAt: now, ...patch });
function bootstrap(pageCount: number, threadCount: number): BootstrapPayload {
  const recent: RecentItem[] = [
    { kind: 'page', targetId: 'p1', title: 'Tp1', icon: null, lastOpenedAt: now },
    { kind: 'thread', targetId: 't1', title: 'thread t1', icon: null, lastOpenedAt: now },
  ];
  return {
    user: { initial: 'L', name: 'L' }, theme: 'system',
    pages: Array.from({ length: pageCount }, (_, i) => mkPage('p' + i)),
    trashedPages: [], recent, agents: [], providers: [], defaultModelRef: '',
    threads: Array.from({ length: threadCount }, (_, i) => mkThread('t' + i, { updatedAt: new Date(Date.parse(now) - i * 1000).toISOString() })),
    eventCursor: 1,
  };
}

test('an event poll with unchanged lists keeps every list and item identity', () => {
  const data = bootstrap(50, 20);
  const same = applyWorkspaceEvents(data, [
    { type: 'page.updated', entityId: 'p3', page: { ...data.pages[3] } },
    { type: 'thread.updated', entityId: 't2', source: 'user', thread: { ...data.threads[2] } },
  ] as never, 2);
  assert.equal(same.eventCursor, 2);
  assert.equal(same.pages, data.pages);
  assert.equal(same.threads, data.threads);
  assert.equal(same.recent, data.recent, 'recent keeps identity when no title changed');
  assert.equal(same.trashedPages, data.trashedPages);
});

test('one changed page or thread replaces only its own object', () => {
  const data = bootstrap(50, 20);
  const edited = applyWorkspaceEvents(data, [{ type: 'page.updated', entityId: 'p3', page: { ...data.pages[3], title: 'renamed', revision: 2 } }] as never, 2);
  assert.notEqual(edited.pages, data.pages);
  assert.equal(edited.pages.filter((p, i) => p !== data.pages[i]).length, 1);
  assert.equal(edited.pages.find((p) => p.id === 'p3')!.title, 'renamed');
  assert.equal(edited.threads, data.threads);

  const running = applyWorkspaceEvents(data, [{ type: 'thread.updated', entityId: 't5', source: 'ai', thread: { ...data.threads[5], state: 'streaming' } }] as never, 2);
  assert.equal(running.threads.filter((t, i) => t !== data.threads[i]).length, 1);
  assert.equal(running.pages, data.pages);
  assert.equal(running.recent, data.recent, 'a thread whose title did not change leaves recent alone');

  const retitled = applyWorkspaceEvents(data, [{ type: 'thread.updated', entityId: 't1', source: 'ai', thread: { ...data.threads[1], title: 'new title' } }] as never, 3);
  assert.notEqual(retitled.recent, data.recent);
  assert.equal(retitled.recent[0], data.recent[0], 'unchanged recent item keeps identity');
  assert.equal(retitled.recent[1].title, 'new title');
});

test('reuseUnchanged returns the previous array only when nothing changed', () => {
  const a = { id: 'a', n: 1 };
  const b = { id: 'b', n: 1 };
  const prev = [a, b];
  assert.equal(reuseUnchanged(prev, [{ ...a }, { ...b }], (x) => x.id), prev);
  const changed = reuseUnchanged(prev, [{ ...a }, { ...b, n: 2 }], (x) => x.id);
  assert.notEqual(changed, prev);
  assert.equal(changed[0], a);
  assert.equal(changed[1].n, 2);
  assert.notEqual(reuseUnchanged(prev, [b, a], (x) => x.id), prev, 'reordering is a change');
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function warmEnv(options: { idle?: boolean } = {}) {
  const clock = fakeClock();
  const input = new Set<() => void>();
  let blocked = false;
  const idleQueue: Array<() => void> = [];
  const env: WarmupEnv = {
    now: clock.now,
    setTimer: clock.set,
    clearTimer: clock.clear,
    requestIdle: options.idle ? (fn) => { idleQueue.push(fn); return idleQueue.length; } : undefined,
    blocked: () => blocked,
    onInput: (listener) => { input.add(listener); return () => { input.delete(listener); }; },
  };
  return { env, clock, touch: () => input.forEach((listener) => listener()), setBlocked: (value: boolean) => { blocked = value; }, idleQueue, listeners: () => input.size };
}

test('warm-up does not touch the first 1.5 s after first paint (Safari had a fixed 300 ms timer)', async () => {
  const f = warmEnv();
  const loaded: string[] = [];
  const stop = warmWhenIdle([async () => { loaded.push('chat'); }, async () => { loaded.push('editor'); }], { env: f.env });
  f.clock.advance(1499);
  assert.deepEqual(loaded, []);
  f.clock.advance(1);
  await flush();
  assert.deepEqual(loaded, ['chat']);
  f.clock.advance(1200);
  await flush();
  await flush();
  assert.deepEqual(loaded, ['chat', 'editor'], 'one task at a time, spaced out');
  stop();
  assert.equal(f.listeners(), 0);
});

test('warm-up waits for a quiet period after touches and while typing, and stops when cancelled', async () => {
  const f = warmEnv();
  const loaded: string[] = [];
  const stop = warmWhenIdle([async () => { loaded.push('a'); }], { env: f.env, firstDelayMs: 1000, quietMs: 600 });
  f.clock.advance(900);
  f.touch();
  f.clock.advance(100);
  assert.deepEqual(loaded, [], 'a touch 100 ms ago postpones the import');
  f.clock.advance(600);
  await flush();
  assert.deepEqual(loaded, ['a']);
  stop();

  const typing = warmEnv();
  const typed: string[] = [];
  typing.setBlocked(true);
  const stopTyping = warmWhenIdle([async () => { typed.push('b'); }], { env: typing.env, firstDelayMs: 100 });
  typing.clock.advance(5000);
  assert.deepEqual(typed, []);
  typing.setBlocked(false);
  typing.clock.advance(400);
  await flush();
  assert.deepEqual(typed, ['b']);
  stopTyping();

  const cancelled = warmEnv();
  const never: string[] = [];
  warmWhenIdle([async () => { never.push('c'); }], { env: cancelled.env, firstDelayMs: 100 })();
  cancelled.clock.advance(5000);
  assert.deepEqual(never, []);
});

test('warm-up uses requestIdleCallback when the browser has it and survives a failing import', async () => {
  const f = warmEnv({ idle: true });
  const loaded: string[] = [];
  warmWhenIdle([async () => { throw new Error('offline'); }, async () => { loaded.push('second'); }], { env: f.env, firstDelayMs: 10, gapMs: 10 });
  f.clock.advance(10);
  assert.equal(f.idleQueue.length, 1);
  f.idleQueue.shift()!();
  await flush();
  await flush();
  f.clock.advance(10);
  assert.equal(f.idleQueue.length, 1, 'the next task still gets scheduled');
  f.idleQueue.shift()!();
  await flush();
  assert.deepEqual(loaded, ['second']);
});
