import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, options } from '../../tests/property';
import { applyBlockOperations } from './workspaceLogic';
import { applyEditingOperations, diffPageBlocks, mergePageContent, sameEditingBlocks, type EditingBlock, type PageContent } from './pageMerge';
import type { Block } from '../types/workspace';

const b = (id: string, content = id, parentBlockId: string | null = null): EditingBlock => ({ id, parentBlockId, type: 'paragraph', content, props: {} });
const doc = (...blocks: EditingBlock[]): PageContent => ({ title: 'T', blocks });
const ids = (page: PageContent | null) => page?.blocks.map((block) => block.id);

// ---- C09: structural edits of disjoint blocks merge (reproduced by the data-consistency review) ----

test('C09a user presses Enter mid-page while the AI appends at the end: disjoint structural edits merge', () => {
  const base = doc(b('a'), b('b'), b('c'));
  const local = doc(b('a'), b('n', 'my new paragraph'), b('b'), b('c'));
  const remote = doc(b('a'), b('b'), b('c'), b('z', 'AI appended'));
  assert.deepEqual(ids(mergePageContent(base, local, remote)), ['a', 'n', 'b', 'c', 'z']);
});

test('C09b user deletes a block while the AI appends elsewhere', () => {
  const base = doc(b('a'), b('b'), b('c'));
  assert.deepEqual(ids(mergePageContent(base, doc(b('a'), b('c')), doc(b('a'), b('b'), b('c'), b('z')))), ['a', 'c', 'z']);
});

test('content-only disjoint edits still merge', () => {
  const base = doc(b('a'), b('b'));
  assert.deepEqual(mergePageContent(base, doc(b('a', 'A!'), b('b')), doc(b('a'), b('b', 'B!')))?.blocks.map((x) => x.content), ['A!', 'B!']);
});

test('disjoint moves merge and a moved block keeps edits made to it on the other side', () => {
  const base = doc(b('a'), b('b'), b('c'), b('d'));
  const movedA = doc(b('b'), b('c'), b('d'), b('a'));
  assert.deepEqual(ids(mergePageContent(base, movedA, doc(b('a'), b('b', 'B!'), b('c'), b('d')))), ['b', 'c', 'd', 'a']);
  assert.equal(mergePageContent(base, movedA, doc(b('a'), b('b', 'B!'), b('c'), b('d')))?.blocks[0].content, 'B!');
  const movedD = doc(b('d'), b('a'), b('b'), b('c'));
  assert.deepEqual(ids(mergePageContent(base, movedA, movedD)), ['d', 'a', 'b', 'c'], 'a was moved behind d and d to the front: a follows d');
});

test('concurrent inserts after the same block keep the local one first and lose nothing', () => {
  const base = doc(b('a'), b('b'));
  const merged = mergePageContent(base, doc(b('a'), b('l1'), b('l2'), b('b')), doc(b('a'), b('r1'), b('b')));
  assert.deepEqual(ids(merged), ['a', 'l1', 'l2', 'r1', 'b']);
});

test('conflicts are still rejected, never overwritten', () => {
  const base = doc(b('a'), b('b'), b('c'));
  assert.equal(mergePageContent(base, doc(b('a', 'mine'), b('b'), b('c')), doc(b('a', 'theirs'), b('b'), b('c'))), null, 'same block edited differently');
  assert.equal(mergePageContent(base, doc(b('a'), b('c')), doc(b('a'), b('b', 'edited'), b('c'))), null, 'deleted vs edited');
  assert.deepEqual(ids(mergePageContent(base, doc(b('c'), b('a'), b('b')), doc(b('a'), b('b'), b('c')))), ['c', 'a', 'b'], 'one-sided move is fine');
  const crossed = mergePageContent(base, doc(b('b'), b('c'), b('a')), doc(b('a'), b('c'), b('b')));
  assert.ok(crossed === null || crossed.blocks.length === 3, 'ambiguous concurrent moves are either rejected or lose nothing');
  assert.equal(mergePageContent(base, doc(b('a'), b('x', 'child', 'b'), b('b'), b('c')), doc(b('a'), b('c'))), null, 'child inserted under a parent the other side deleted');
  assert.equal(mergePageContent({ ...base, title: 'T' }, { ...base, title: 'L' }, { ...base, title: 'R' }), null, 'title edited differently');
});

// ---- Property: merging disjoint structural edits never loses a block or text from either side ----

type Edit = { kind: 'insert'; at: number; text: string } | { kind: 'delete'; at: number } | { kind: 'edit'; at: number; text: string } | { kind: 'move'; at: number; to: number };
const edit = fc.oneof(
  fc.record({ kind: fc.constant('insert' as const), at: fc.nat(40), text: fc.string({ minLength: 1, maxLength: 4 }) }),
  fc.record({ kind: fc.constant('delete' as const), at: fc.nat(40) }),
  fc.record({ kind: fc.constant('edit' as const), at: fc.nat(40), text: fc.string({ minLength: 1, maxLength: 4 }) }),
  fc.record({ kind: fc.constant('move' as const), at: fc.nat(40), to: fc.nat(40) }),
);

/** Applies edits for one side; the side may only touch blocks whose base index has its parity (so edits are disjoint). */
function applySide(base: EditingBlock[], side: 0 | 1, edits: Edit[]): { blocks: EditingBlock[]; inserted: EditingBlock[]; deleted: Set<string>; edited: Map<string, string> } {
  let blocks = base.map((x) => ({ ...x }));
  const owned = new Set(base.filter((_, i) => i % 2 === side).map((x) => x.id));
  const inserted: EditingBlock[] = [];
  const deleted = new Set<string>();
  const edited = new Map<string, string>();
  let counter = 0;
  for (const e of edits) {
    if (e.kind === 'insert') {
      const block = b(`${side ? 'R' : 'L'}${counter++}`, e.text);
      blocks.splice(e.at % (blocks.length + 1), 0, block);
      inserted.push(block);
      continue;
    }
    const candidates = blocks.filter((x) => owned.has(x.id));
    if (!candidates.length) continue;
    const target = candidates[e.at % candidates.length];
    if (e.kind === 'delete') { blocks = blocks.filter((x) => x.id !== target.id); owned.delete(target.id); deleted.add(target.id); edited.delete(target.id); }
    else if (e.kind === 'edit') { target.content = e.text; edited.set(target.id, e.text); }
    else {
      blocks = blocks.filter((x) => x.id !== target.id);
      blocks.splice(e.to % (blocks.length + 1), 0, target);
    }
  }
  return { blocks: blocks.filter((x) => !deleted.has(x.id)), inserted: inserted.filter((x) => blocks.some((y) => y.id === x.id)), deleted, edited };
}

test('P34 three-way merge of disjoint insert/delete/edit/move scripts keeps every block and text of both sides', () => {
  // Concurrent moves on both sides are ambiguous (moving b1 down equals moving b2 up) and may be reported as a conflict;
  // everything else must merge, and whenever a merge is returned it must lose nothing.
  fc.assert(fc.property(fc.integer({ min: 0, max: 12 }), fc.array(edit, { maxLength: 8 }), fc.array(edit, { maxLength: 8 }), (size, localEdits, remoteEditsRaw) => {
    const base = Array.from({ length: size }, (_, i) => b('b' + i, 'base' + i));
    const local = applySide(base, 0, localEdits);
    const bothMove = localEdits.some((e) => e.kind === 'move') && remoteEditsRaw.some((e) => e.kind === 'move');
    const remote = applySide(base, 1, remoteEditsRaw);
    const merged = mergePageContent(doc(...base), doc(...local.blocks), doc(...remote.blocks));
    if (bothMove && !merged) return;
    assert.ok(merged, 'disjoint edits must merge');
    const mergedIds = merged.blocks.map((x) => x.id);
    assert.equal(new Set(mergedIds).size, mergedIds.length, 'no block twice');
    const byId = new Map(merged.blocks.map((x) => [x.id, x]));
    for (const side of [local, remote]) {
      for (const block of side.inserted) assert.equal(byId.get(block.id)?.content, block.content, 'inserted block kept with its text');
      for (const id of side.deleted) assert.equal(byId.has(id), false, 'deleted block stays deleted');
      for (const [id, text] of side.edited) assert.equal(byId.get(id)?.content, text, 'edited text kept');
    }
    const untouched = base.filter((x) => !local.deleted.has(x.id) && !remote.deleted.has(x.id));
    assert.deepEqual(untouched.map((x) => x.id).filter((id) => !byId.has(id)), [], 'no surviving block lost');
    assert.equal(mergedIds.length, untouched.length + local.inserted.length + remote.inserted.length);
    assert.ok(sameEditingBlocks(mergePageContent(doc(...base), doc(...local.blocks), doc(...base))!.blocks, local.blocks), 'merging with an unchanged side returns the other side exactly');
    assert.ok(sameEditingBlocks(mergePageContent(doc(...base), doc(...base), doc(...remote.blocks))!.blocks, remote.blocks));
    const flipped = mergePageContent(doc(...base), doc(...remote.blocks), doc(...local.blocks))!;
    assert.deepEqual([...flipped.blocks.map((x) => x.id)].sort(), [...mergedIds].sort(), 'the same blocks survive whichever side is local');
  }), options);
});

// ---- Operation diff ----

const toServerBlocks = (blocks: EditingBlock[]): Block[] => blocks.map((x, i) => ({ ...x, pageId: 'p', orderKey: (i + 1) * 1000, updatedAt: 't' }) as Block);
const strip = (blocks: { id: string; parentBlockId: string | null; type: string; content: string; props: unknown }[]) => blocks.map(({ id, parentBlockId, type, content, props }) => ({ id, parentBlockId, type, content, props }));

test('one Enter on a 200-block page sends 2 operations, typing sends 1, and neither rewrites the page', () => {
  const base = Array.from({ length: 200 }, (_, i) => b('b' + i, 'paragraph ' + i));
  const enter = [...base.slice(0, 100)];
  enter[99] = { ...enter[99], content: 'paragraph ' }; // caret split: head stays in the block ...
  enter.push(b('new', '99'), ...base.slice(100)); // ... tail moves into a new block
  const operations = diffPageBlocks(base, enter);
  assert.deepEqual(operations.map((o) => o.type), ['update', 'insert']);
  assert.ok(JSON.stringify(operations).length < 400, 'a few hundred bytes instead of the whole page');
  const typing = base.map((x, i) => i === 7 ? { ...x, content: x.content + '!' } : x);
  assert.deepEqual(diffPageBlocks(base, typing), [{ type: 'update', blockId: 'b7', content: 'paragraph 7!' }]);
  assert.deepEqual(diffPageBlocks(base, base.filter((x) => x.id !== 'b3')), [{ type: 'delete', blockId: 'b3' }]);
  assert.deepEqual(diffPageBlocks(base, [base[1], base[0], ...base.slice(2)]).map((o) => o.type), ['reorder']);
});

test('P35 diffPageBlocks round-trips through the server operation semantics for arbitrary trees and edits', () => {
  const tree = fc.integer({ min: 0, max: 10 }).chain((size) => fc.array(fc.nat(100), { minLength: size, maxLength: size }).map((picks) => {
    const out: EditingBlock[] = [];
    picks.forEach((pick, i) => out.push(b('n' + i, 'c' + i, i && pick % 3 === 0 ? out[pick % i].id : null)));
    return out;
  }));
  fc.assert(fc.property(tree, fc.array(fc.record({ kind: fc.constantFrom('insert', 'delete', 'unwrap', 'edit', 'move', 'reparent', 'type'), at: fc.nat(40), to: fc.nat(40) }), { maxLength: 8 }), (base, steps) => {
    let next = base.map((x) => ({ ...x, props: { ...x.props } }));
    let counter = 0;
    for (const step of steps) {
      if (!next.length && step.kind !== 'insert') continue;
      const target = next[step.at % Math.max(1, next.length)];
      if (step.kind === 'insert') next.splice(step.to % (next.length + 1), 0, b('ins' + counter++, 'new', next.length && step.at % 2 ? next[step.at % next.length].id : null));
      else if (step.kind === 'delete') { // drop the whole subtree
        const gone = new Set([target.id]);
        for (let size = 0; size !== gone.size;) { size = gone.size; for (const x of next) if (x.parentBlockId && gone.has(x.parentBlockId)) gone.add(x.id); }
        next = next.filter((x) => !gone.has(x.id));
      } else if (step.kind === 'unwrap') { // delete one block, its children move up
        next = next.filter((x) => x.id !== target.id).map((x) => x.parentBlockId === target.id ? { ...x, parentBlockId: target.parentBlockId } : x);
      } else if (step.kind === 'edit') target.content += '*';
      else if (step.kind === 'type') { target.type = 'quote'; target.props = { textColor: 'red' }; }
      else if (step.kind === 'reparent') target.parentBlockId = null;
      else { next = next.filter((x) => x.id !== target.id); next.splice(step.to % (next.length + 1), 0, target); }
    }
    const operations = diffPageBlocks(base, next);
    assert.deepEqual(applyEditingOperations(base, operations), next, 'client replay of the diff');
    const server = applyBlockOperations(toServerBlocks(base), 'p', operations, 'now', () => 'generated');
    assert.deepEqual(strip(server), strip(toServerBlocks(next)), 'server result of the diff');
    if (sameEditingBlocks(base, next)) assert.deepEqual(operations, []);
  }), options);
});
