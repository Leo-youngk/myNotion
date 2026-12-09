import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChildrenByParent, collectDescendantIds, listMoveTargets } from './listPageTree';
import { createLongPress } from './listLongPress';
import { initialRowLimit, LIST_CHUNK_ROWS, needsMoreRows, nextRowLimit, sliceGroupsByRows } from './listWindow';
import { wouldCreateCycle } from './workspaceLogic';

const page = (id: string, parentId: string | null = null) => ({ id, parentId });

test('move targets equal the old per-candidate cycle check on random trees', async () => {
  const { fc, options } = await import('../../tests/property');
  fc.assert(fc.property(fc.integer({ min: 1, max: 40 }), fc.array(fc.nat(), { minLength: 40, maxLength: 40 }), fc.nat(), (n, parentSeeds, movingSeed) => {
    // Page i may only hang below an earlier page, which makes every generated forest acyclic.
    const pages = Array.from({ length: n }, (_, i) => page('p' + i, i === 0 || parentSeeds[i] % 4 === 0 ? null : 'p' + (parentSeeds[i] % i)));
    const moving = 'p' + (movingSeed % n);
    const expected = pages.filter((p) => !wouldCreateCycle(pages, moving, p.id) && p.id !== moving).map((p) => p.id);
    assert.deepEqual(listMoveTargets(pages, moving).map((p) => p.id), expected);
  }), options);
});

test('move targets exclude the page and its whole subtree, keep siblings and ancestors', () => {
  const pages = [page('a'), page('b', 'a'), page('c', 'b'), page('d'), page('e', 'd')];
  assert.deepEqual(listMoveTargets(pages, 'b').map((p) => p.id), ['a', 'd', 'e']);
  assert.deepEqual([...collectDescendantIds(buildChildrenByParent(pages), 'a')].sort(), ['b', 'c']);
});

test('move targets stay linear at 2,000 pages', () => {
  const pages = Array.from({ length: 2000 }, (_, i) => page('p' + i, i % 40 === 0 ? null : 'p' + (i - 1)));
  const started = performance.now();
  for (let i = 0; i < 20; i++) listMoveTargets(pages, 'p1');
  const perCall = (performance.now() - started) / 20;
  assert.ok(perCall < 20, `listMoveTargets took ${perCall.toFixed(1)} ms per call (was ~198 ms per render before)`);
});

test('descendant collection survives a corrupted parent loop', () => {
  const pages = [page('a', 'b'), page('b', 'a')];
  assert.deepEqual([...collectDescendantIds(buildChildrenByParent(pages), 'a')], ['b']);
});

test('windowing keeps the first chunk, grows by one chunk, and restores deep scroll positions', () => {
  assert.equal(initialRowLimit(0), LIST_CHUNK_ROWS);
  assert.equal(initialRowLimit(Number.NaN), LIST_CHUNK_ROWS);
  assert.ok(initialRowLimit(20_000) >= 20_000 / 46, 'rows exist below a restored scroll position');
  assert.equal(nextRowLimit(60, 1201), 120);
  assert.equal(nextRowLimit(1180, 1201), 1201);
  assert.equal(needsMoreRows({ scrollTop: 0, clientHeight: 800, scrollHeight: 1500 }), true);
  assert.equal(needsMoreRows({ scrollTop: 0, clientHeight: 800, scrollHeight: 9000 }), false);
  assert.equal(needsMoreRows({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 }), false, 'a hidden pane never asks for rows');
});

test('slicing groups by row budget drops empty groups and shortens the cut group', () => {
  const groups = [{ key: 'a', threads: [1, 2, 3] }, { key: 'b', threads: [4, 5, 6] }, { key: 'c', threads: [7] }];
  assert.deepEqual(sliceGroupsByRows(groups, 4).map((g) => g.threads), [[1, 2, 3], [4]]);
  assert.deepEqual(sliceGroupsByRows(groups, 3).map((g) => g.key), ['a']);
  assert.equal(sliceGroupsByRows(groups, 99)[0], groups[0], 'complete groups keep their identity');
});

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    set: (fn: () => void, ms: number) => { const id = nextId++; pending.set(id, { at: now + ms, fn }); return id; },
    clear: (id: unknown) => { pending.delete(id as number); },
    advance(ms: number) {
      now += ms;
      for (const [id, entry] of [...pending]) if (entry.at <= now) { pending.delete(id); entry.fn(); }
    },
  };
}
const touch = (x: number, y: number, count = 1) => ({ touches: Array.from({ length: count }, () => ({ clientX: x, clientY: y })) });

test('one long press implementation serves both lists: fires once, swallows the ending click, tolerates tiny drift', () => {
  const timers = fakeTimers();
  let fired = 0;
  const press = createLongPress(() => { fired++; }, 440, timers);
  press.start(touch(10, 10));
  timers.advance(439);
  assert.equal(fired, 0);
  press.move(touch(14, 13));
  timers.advance(1);
  assert.equal(fired, 1);
  assert.equal(press.consumeFired(), true);
  assert.equal(press.consumeFired(), false, 'only the first click after a long press is swallowed');
});

test('long press is cancelled by scrolling, a second finger, or lifting early', () => {
  const timers = fakeTimers();
  let fired = 0;
  const press = createLongPress(() => { fired++; }, 480, timers);
  press.start(touch(0, 0));
  press.move(touch(0, 30));
  timers.advance(600);
  press.start(touch(0, 0, 2));
  timers.advance(600);
  press.start(touch(0, 0));
  timers.advance(100);
  press.cancel();
  timers.advance(600);
  assert.equal(fired, 0);
  assert.equal(press.consumeFired(), false);
});
