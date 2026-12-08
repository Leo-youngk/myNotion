// NotionEditor.applyRemote against the real BlockNote / ProseMirror in happy-dom: typing, caret and IME safety
// while PageSync publishes merged, AI-written or remote content.
import { dom, nextFrame, sleep } from './editorTestDom';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { fc, options } from '../../tests/property';
import type { Block } from '../types/workspace';

const { createRoot } = await import('react-dom/client');
const { NotionEditor } = await import('./NotionEditor');
type Handle = import('./NotionEditor').NotionEditorHandle;
type EditorBlocks = import('./NotionEditor').EditorBlocks;

after(async () => { await dom.happyDOM.cancelAsync(); });

const now = '2026-12-08T00:00:00.000Z';
const block = (id: string, content: string, index: number, extra: Partial<Block> = {}): Block => ({
  id, pageId: 'page-1', parentBlockId: null, orderKey: (index + 1) * 1000, type: 'paragraph', content, props: {}, updatedAt: now, ...extra,
});
const page = (...contents: [string, string][]) => contents.map(([id, content], i) => block(id, content, i));

interface PmNode { type: { name: string }; textContent: string; attrs: Record<string, unknown>; isText: boolean }
interface PmView {
  state: {
    doc: { descendants(fn: (node: PmNode, pos: number) => void): void; resolve(pos: number): { parent: PmNode; parentOffset: number; depth: number; node(depth: number): PmNode } };
    selection: { from: number; $from: { parent: PmNode; parentOffset: number; depth: number; node(depth: number): PmNode } };
    tr: { insertText(text: string): unknown };
  };
  dispatch(tr: unknown): void;
  dom: HTMLElement;
  input: { composing: boolean };
  props: { scrollMargin?: { bottom: number }; scrollThreshold?: { bottom: number } };
}
interface Tiptap { view: PmView; commands: { setTextSelection(pos: number): boolean; focus(): boolean } }
interface Step { from?: number; to?: number }

async function mount(initial: Block[], props: Record<string, unknown> = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const ref = React.createRef<Handle>();
  const emitted: { blocks: EditorBlocks; basis: EditorBlocks }[] = [];
  await act(async () => {
    root.render(React.createElement(NotionEditor, {
      ref, pageId: 'page-1', getPageTitle: () => 'T', initialBlocks: initial, editable: true,
      onBlocksChange: (blocks: EditorBlocks, basis: EditorBlocks) => { emitted.push({ blocks, basis }); }, onCreateSubpage() {}, onNotify() {}, ...props,
    }));
  });
  await act(async () => { await nextFrame(); });
  const pm = host.querySelector('.ProseMirror') as unknown as { editor?: Tiptap } | null;
  assert.ok(pm?.editor, 'BlockNote/TipTap editor mounted in happy-dom');
  const tiptap = pm.editor!;
  const view = tiptap.view;
  const posIn = (text: string, offset: number) => {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      if (found < 0 && !node.isText && !['blockContainer', 'blockGroup', 'doc'].includes(node.type.name) && node.textContent === text) found = pos + 1 + offset;
    });
    assert.ok(found >= 0, 'paragraph ' + text + ' exists');
    return found;
  };
  const caret = () => ({ text: view.state.selection.$from.parent.textContent, offset: view.state.selection.$from.parentOffset });
  const caretBlock = () => {
    const { $from } = view.state.selection;
    for (let depth = $from.depth; depth > 0; depth--) if ($from.node(depth).type.name === 'blockContainer') return { id: $from.node(depth).attrs.id as string, offset: $from.parentOffset };
    return null;
  };
  const place = async (text: string, offset: number) => act(async () => { tiptap.commands.focus(); tiptap.commands.setTextSelection(posIn(text, offset)); });
  const type = (text: string) => view.dispatch(view.state.tr.insertText(text));
  const contents = () => ref.current!.getBlocks().map((b) => b.content);
  // Record the document steps of every transaction so tests can assert how much of the document changed.
  const changes: { from: number; to: number }[][] = [];
  const dispatch = view.dispatch.bind(view);
  view.dispatch = (tr: unknown) => {
    const steps = ((tr as { steps?: Step[] }).steps ?? []).filter((s) => typeof s.from === 'number').map((s) => ({ from: s.from!, to: s.to! }));
    if (steps.length) changes.push(steps);
    dispatch(tr);
  };
  const compositionEnd = () => view.dom.dispatchEvent(new dom.CompositionEvent('compositionend', { bubbles: true, data: '' } as never) as unknown as Event);
  return {
    handle: () => ref.current!, view, tiptap, emitted, posIn, caret, caretBlock, place, type, contents, changes, compositionEnd, host,
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

test('C01/F3 a remote edit of another block never discards keystrokes still inside the 85 ms emit window', async () => {
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    await ed.place('Hello', 5);
    await act(async () => { ed.type('!'); });
    assert.deepEqual(ed.contents(), ['Hello!', 'World']);
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello'], ['b2', 'World (AI)'])); });
    assert.deepEqual(ed.contents(), ['Hello!', 'World (AI)'], 'the keystroke is kept and the remote edit applied');
    assert.deepEqual(ed.emitted.at(-1)?.blocks.map((b) => b.content), ['Hello!', 'World (AI)'], 'the merged document is emitted at once, so autosave stores it');
    assert.deepEqual(ed.emitted.at(-1)?.basis.map((b) => b.content), ['Hello', 'World (AI)'], 'merge base reported to PageSync is the remote content it holds');
    await act(async () => { await sleep(150); });
    assert.deepEqual(ed.contents(), ['Hello!', 'World (AI)']);
    assert.equal(ed.emitted.length, 1, 'no second emit');
  } finally { await ed.close(); }
});

test('C01 when the same block changed on both sides the typed text stays and PageSync gets the chance to flag the conflict', async () => {
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    await ed.place('Hello', 5);
    await act(async () => { ed.type('!'); });
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello (AI)'], ['b2', 'World'])); });
    assert.deepEqual(ed.contents(), ['Hello!', 'World'], 'nothing is overwritten silently');
    assert.deepEqual(ed.emitted.at(-1)?.blocks.map((b) => b.content), ['Hello!', 'World']);
    assert.deepEqual(ed.emitted.at(-1)?.basis.map((b) => b.content), ['Hello', 'World'], 'the basis lets PageSync see that its content moved on');
  } finally { await ed.close(); }
});

test('C02/F4 a remote block insert changes only the inserted range and keeps the caret', async () => {
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    await ed.place('Hello', 3);
    const afterWorld = ed.posIn('World', 5) + 2; // end of the last block container
    ed.changes.length = 0;
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello'], ['b2', 'World'], ['ai-1', 'AI appended'])); });
    assert.deepEqual(ed.contents(), ['Hello', 'World', 'AI appended']);
    assert.deepEqual(ed.caret(), { text: 'Hello', offset: 3 }, 'caret stays at Hel|lo');
    const touched = ed.changes.flat();
    assert.ok(touched.length > 0 && touched.every((c) => c.from >= afterWorld - 1), `only the appended range changed: ${JSON.stringify(touched)}`);
    assert.equal(ed.emitted.length, 0, 'nothing local to emit');
    // a block inserted before the caret block moves the caret with its text
    await act(async () => { ed.handle().applyRemote(page(['ai-0', 'Intro'], ['b1', 'Hello'], ['b2', 'World'], ['ai-1', 'AI appended'])); });
    assert.deepEqual(ed.caret(), { text: 'Hello', offset: 3 });
    assert.deepEqual(ed.contents(), ['Intro', 'Hello', 'World', 'AI appended']);
  } finally { await ed.close(); }
});

test('F4 remote deletes and moves keep the caret block and offset', async () => {
  const ed = await mount(page(['a', 'Alpha'], ['b', 'Bravo'], ['c', 'Charlie'], ['d', 'Delta']));
  try {
    await ed.place('Charlie', 4);
    await act(async () => { ed.handle().applyRemote(page(['a', 'Alpha'], ['c', 'Charlie'], ['d', 'Delta'])); });
    assert.deepEqual(ed.caret(), { text: 'Charlie', offset: 4 });
    await act(async () => { ed.handle().applyRemote(page(['d', 'Delta'], ['a', 'Alpha'], ['c', 'Charlie'])); });
    assert.deepEqual(ed.contents(), ['Delta', 'Alpha', 'Charlie']);
    assert.deepEqual(ed.caret(), { text: 'Charlie', offset: 4 });
  } finally { await ed.close(); }
});

test('a remote rewrite of the caret block maps the caret through the unchanged text', async () => {
  const ed = await mount(page(['b1', 'Hello world']));
  try {
    await ed.place('Hello world', 3);
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello brave new world'])); });
    assert.deepEqual(ed.caret(), { text: 'Hello brave new world', offset: 3 }, 'edit after the caret');
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Oh, Hello brave new world'])); });
    assert.deepEqual(ed.caret(), { text: 'Oh, Hello brave new world', offset: 7 }, 'edit before the caret shifts it');
  } finally { await ed.close(); }
});

test('C03-control: a single IME composition with a pending remote edit applies the remote edit afterwards', async () => {
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    await ed.place('Hello', 5);
    await act(async () => { ed.view.input.composing = true; ed.type('你'); });
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello'], ['b2', 'World (AI)'])); });
    assert.deepEqual(ed.contents(), ['Hello你', 'World'], 'remote edit deferred while composing');
    await act(async () => { ed.view.input.composing = false; ed.compositionEnd(); });
    await act(async () => { await nextFrame(); await nextFrame(); await sleep(120); });
    assert.deepEqual(ed.contents(), ['Hello你', 'World (AI)']);
    assert.deepEqual(ed.emitted.at(-1)?.blocks.map((b) => b.content), ['Hello你', 'World (AI)']);
  } finally { await ed.close(); }
});

test('C03 two back-to-back IME compositions with a pending remote edit must not revert the remote edit', async () => {
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    await ed.place('Hello', 5);
    await act(async () => { ed.view.input.composing = true; ed.type('你'); });
    await act(async () => { ed.handle().applyRemote(page(['b1', 'Hello'], ['b2', 'World (AI)'])); });
    assert.deepEqual(ed.contents(), ['Hello你', 'World']);
    // Composition #1 ends and, before the next animation frame, composition #2 starts (continuous pinyin typing on iOS).
    await act(async () => { ed.compositionEnd(); ed.view.input.composing = true; ed.type('好'); });
    await act(async () => { await nextFrame(); await nextFrame(); });
    assert.deepEqual(ed.contents(), ['Hello你好', 'World'], 'still deferred during composition #2');
    await act(async () => { ed.view.input.composing = false; ed.compositionEnd(); });
    await act(async () => { await nextFrame(); await nextFrame(); await sleep(120); });
    assert.deepEqual(ed.contents(), ['Hello你好', 'World (AI)'], 'editor shows the AI edit after composing');
    assert.deepEqual(ed.emitted.at(-1)?.blocks.map((b) => b.content), ['Hello你好', 'World (AI)'], 'what is emitted keeps the AI edit (otherwise autosave reverts it)');
  } finally { await ed.close(); }
});

test('blocks of a type this version does not know, and props the editor cannot show, survive remote updates and edits', async () => {
  const unknown = block('f1', 'board', 1, { type: 'kanban_board' as never, props: { columns: ['x'] } as never });
  const file = block('f2', '', 2, { type: 'attachment', props: { url: '/api/attachments/abc', fileName: 'a.pdf', caption: '', fileSize: 99 } });
  const ed = await mount([block('b1', 'Hello', 0), unknown, file]);
  try {
    await ed.place('Hello', 5);
    await act(async () => { ed.type('!'); });
    await act(async () => { ed.handle().flush(); });
    const out = ed.emitted.at(-1)!.blocks;
    assert.deepEqual(out.map((b) => b.type), ['paragraph', 'kanban_board', 'attachment']);
    assert.deepEqual(out[1].props, { columns: ['x'] });
    assert.equal(out[1].content, 'board');
    assert.equal((out[2].props as { fileSize?: number }).fileSize, 99);
    // the same through a remote update that changes only the unknown props
    await act(async () => { ed.handle().applyRemote([block('b1', 'Hello!', 0), { ...unknown, props: { columns: ['x', 'y'] } as never }, file]); });
    assert.deepEqual(ed.handle().getBlocks()[1].props, { columns: ['x', 'y'] });
  } finally { await ed.close(); }
});

test('nested blocks: remote inserts, removals and re-parenting keep the caret in a child block', async () => {
  const child = (id: string, content: string, index: number, parentBlockId: string) => block(id, content, index, { parentBlockId, type: 'bullet_list' });
  const doc = (...extra: Block[]) => [block('p1', 'Parent', 0, { type: 'bullet_list' }), child('c1', 'First child', 1, 'p1'), ...extra];
  const ed = await mount([...doc(), block('p2', 'Tail', 2)]);
  try {
    const shape = () => ed.handle().getBlocks().map((b) => `${b.id}<${b.parentBlockId ?? ''}`);
    await act(async () => { ed.tiptap.commands.focus(); ed.tiptap.commands.setTextSelection(ed.posIn('First child', 5)); });
    await act(async () => { ed.handle().applyRemote([...doc(child('c2', 'Second child', 2, 'p1')), block('p2', 'Tail', 3), block('z', 'AI tail', 4)]); });
    assert.deepEqual(shape(), ['p1<', 'c1<p1', 'c2<p1', 'p2<', 'z<']);
    assert.deepEqual(ed.caretBlock(), { id: 'c1', offset: 5 });
    // c1 becomes a top-level block (re-parented) and the old parent loses its other child
    await act(async () => { ed.handle().applyRemote([block('p1', 'Parent', 0, { type: 'bullet_list' }), block('c1', 'First child', 1, { type: 'bullet_list' }), block('p2', 'Tail', 2), block('z', 'AI tail', 3)]); });
    assert.deepEqual(shape(), ['p1<', 'c1<', 'p2<', 'z<']);
    assert.deepEqual(ed.contents(), ['Parent', 'First child', 'Tail', 'AI tail']);
  } finally { await ed.close(); }
});
test('P38 a remote edit of other blocks (insert, delete, move, rewrite) never moves the caret of the block being edited', async () => {
  const ed = await mount(page(['k0', 'seed']));
  try {
    const step = fc.record({ kind: fc.constantFrom('insert', 'delete', 'edit', 'move'), at: fc.nat(30), to: fc.nat(30) });
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 7 }), fc.nat(1000), fc.array(step, { minLength: 1, maxLength: 4 }), async (size, caretPick, steps) => {
      const base = Array.from({ length: size }, (_, i) => ({ id: 'n' + i, text: 'text number ' + i }));
      await act(async () => { ed.handle().applyRemote(base.map((b, i) => block(b.id, b.text, i))); });
      assert.deepEqual(ed.contents(), base.map((b) => b.text));
      const caretIndex = caretPick % size;
      const offset = caretPick % 'text number 0'.length;
      await ed.place(base[caretIndex].text, offset);
      let counter = 0;
      let next = base.map((b) => ({ ...b }));
      for (const s of steps) {
        const others = next.filter((b) => b.id !== base[caretIndex].id);
        if (s.kind === 'insert') next.splice(s.at % (next.length + 1), 0, { id: 'ins' + counter, text: 'inserted ' + counter++ });
        else if (!others.length) continue;
        else {
          const target = others[s.at % others.length];
          if (s.kind === 'delete') next = next.filter((b) => b.id !== target.id);
          else if (s.kind === 'edit') target.text += ' (AI)';
          else { next = next.filter((b) => b.id !== target.id); next.splice(s.to % (next.length + 1), 0, target); }
        }
      }
      await act(async () => { ed.handle().applyRemote(next.map((b, i) => block(b.id, b.text, i))); });
      assert.deepEqual(ed.contents(), next.map((b) => b.text), 'the editor shows the remote content');
      assert.deepEqual(ed.caretBlock(), { id: base[caretIndex].id, offset }, 'caret block and offset are unchanged');
    }), { ...options, numRuns: Math.min(options.numRuns, 40) });
  } finally { await ed.close(); }
});

test('F5 the mobile toolbar height is handed to ProseMirror so a caret under it scrolls into view', async () => {
  const original = dom.HTMLElement.prototype.getBoundingClientRect;
  const originalMatchMedia = dom.matchMedia;
  // happy-dom does not evaluate media queries: pretend to be a phone.
  dom.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof dom.matchMedia;
  dom.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    return this.hasAttribute('data-mobile-editor-toolbar') ? ({ x: 0, y: 0, top: 0, left: 0, right: 390, bottom: 96, width: 390, height: 96, toJSON() {} } as DOMRect) : original.call(this);
  } as unknown as typeof original;
  const ed = await mount(page(['b1', 'Hello'], ['b2', 'World']));
  try {
    assert.equal(ed.view.props.scrollMargin?.bottom ?? 5, 5, 'default margin without the toolbar');
    await act(async () => { ed.tiptap.commands.focus(); });
    await act(async () => { await nextFrame(); });
    assert.ok(document.querySelector('[data-mobile-editor-toolbar]'), 'toolbar is shown while the editor has focus on a phone');
    assert.equal(ed.view.props.scrollMargin?.bottom, 96 + 16);
    assert.equal(ed.view.props.scrollThreshold?.bottom, 96 + 8);
  } finally {
    dom.HTMLElement.prototype.getBoundingClientRect = original;
    dom.matchMedia = originalMatchMedia;
    await ed.close();
  }
});
