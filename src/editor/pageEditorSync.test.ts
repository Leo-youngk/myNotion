// The real PageEditorView (BlockNote editor + PageSync + autosave) against doubles for IndexedDB and the server:
// what a person types survives merges with concurrent AI edits, and the server receives minimal operations.
import { dom, nextFrame, sleep } from './editorTestDom';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';

const { createRoot } = await import('react-dom/client');
const { installStore, installServer, makePage, para, json } = await import('../lib/pageSyncTestKit');
const { PageEditorView } = await import('../components/PageEditorView');
const { getPageSync, clearPageSyncSessions } = await import('../lib/offlineSync');
const { pageCache } = await import('../lib/workspaceCache');
const { api } = await import('../lib/api');
type PageWithBlocks = import('../types/workspace').PageWithBlocks;

after(async () => { await dom.happyDOM.cancelAsync(); });

interface PmView { state: { tr: { insertText(text: string, from?: number): unknown }; doc: { descendants(fn: (node: { isText: boolean; text?: string; nodeSize: number }, pos: number) => void): void } }; dispatch(tr: unknown): void }
interface Tiptap { view: PmView; commands: { focus(): boolean; setTextSelection(pos: number): boolean } }

async function mountPage(page: PageWithBlocks) {
  clearPageSyncSessions();
  const idb = installStore();
  const server = installServer(page);
  const notes: string[] = [];
  pageCache.invalidate(page.id);
  pageCache.set(json(page));
  pageCache.load = (async () => json(server.page)) as typeof pageCache.load;
  pageCache.fetchFresh = (async () => json(server.page)) as typeof pageCache.fetchFresh;
  api.touchRecent = (async () => ({ recent: [] })) as typeof api.touchRecent;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(PageEditorView, {
      pageId: page.id, allPages: [], defaultModelRef: '', isOnline: true, onBack() {}, onOpenPage() {}, onOpenPageAi() {}, onCreateSubpage() {},
      onPageMutated() {}, onTrashPage() {}, onNotify: (message: string) => notes.push(message), trackRecent: false, hideBack: true,
    }));
  });
  for (let i = 0; i < 6; i++) await act(async () => { await nextFrame(); await sleep(20); });
  const pm = host.querySelector('.ProseMirror') as unknown as { editor?: Tiptap } | null;
  assert.ok(pm?.editor, 'the editor mounted inside PageEditorView');
  const tiptap = pm.editor!;
  const endOf = (text: string) => {
    let end = -1;
    tiptap.view.state.doc.descendants((node, pos) => { if (node.isText && node.text === text) end = pos + node.nodeSize; });
    assert.ok(end > 0, `text ${text} is in the editor`);
    return end;
  };
  const typeAfter = async (text: string, appended: string) => act(async () => {
    tiptap.commands.focus();
    tiptap.commands.setTextSelection(endOf(text));
    tiptap.view.dispatch(tiptap.view.state.tr.insertText(appended));
  });
  const texts = () => [...host.querySelectorAll('.ProseMirror [data-node-type="blockContainer"] .bn-inline-content')].map((node) => node.textContent);
  return { host, idb, server, sync: getPageSync(page.id), notes, typeAfter, endOf, texts, tiptap, async close() { await act(async () => root.unmount()); host.remove(); clearPageSyncSessions(); } };
}

test('a 409 merge with an AI edit lands while the user is typing: nothing typed is lost and no conflict appears', async () => {
  const page = makePage('pe-1', [para('b1', 'Hello'), para('b2', 'World')]);
  const view = await mountPage(page);
  try {
    // Typed and saved: the first keystroke is a draft at revision 1.
    await view.typeAfter('Hello', ' a');
    await act(async () => { await sleep(120); });
    assert.equal(view.sync.record.draft?.blocks[0].content, 'Hello a');
    // The AI writes block 2 on the server; the user keeps typing, then the autosave hits the 409.
    view.server.external([{ type: 'update', blockId: 'b2', content: 'World (AI)' }]);
    await view.typeAfter('Hello a', '!'); // still inside the 85 ms emit window
    await act(async () => { await view.sync.flush(); });
    await act(async () => { await sleep(150); await view.sync.flush(); });
    assert.deepEqual(view.texts(), ['Hello a!', 'World (AI)'], 'editor shows the typed text and the AI edit');
    await act(async () => { await view.sync.flush(); });
    assert.notEqual(view.sync.status, 'conflict');
    assert.deepEqual(view.server.page.blocks.map((b) => b.content), ['Hello a!', 'World (AI)'], 'server holds both');
  } finally { await view.close(); }
});

test('Enter while the AI appends elsewhere merges (C09) and the server receives one update and one insert, not the page', async () => {
  const blocks = Array.from({ length: 200 }, (_, i) => para('b' + i, 'paragraph ' + i));
  const page = makePage('pe-2', blocks);
  const view = await mountPage(page);
  try {
    view.server.external([{ type: 'insert', afterBlockId: 'b199', block: { ...para('ai', 'AI appended'), id: 'ai' } }]);
    // The user splits paragraph 5: Enter at its end creates a new empty block after it.
    await act(async () => {
      view.tiptap.commands.focus();
      view.tiptap.commands.setTextSelection(view.endOf('paragraph 5'));
      const pm = view.host.querySelector('.ProseMirror') as HTMLElement;
      pm.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true } as never) as unknown as Event);
    });
    await act(async () => { await sleep(150); });
    view.server.payloads.length = 0;
    for (let i = 0; i < 4 && view.sync.record.draft; i++) await act(async () => { await view.sync.flush(); await sleep(20); });
    assert.notEqual(view.sync.status, 'conflict', 'structural edits of different places merge');
    const final = view.server.page.blocks;
    assert.equal(final.length, 202);
    assert.equal(final[final.length - 1].id, 'ai');
    assert.equal(final[6].content, '', 'the new paragraph sits right after paragraph 5');
    const sent = view.server.payloads.flatMap((p) => p.operations);
    assert.ok(sent.every((operation) => operation.type !== 'replace_all'), 'never the whole page');
    assert.ok(sent.length <= 3, `${sent.length} operations: ${JSON.stringify(sent).slice(0, 300)}`);
    console.log(`# Enter on a 200-block page: ${sent.length} operation(s), ${JSON.stringify(view.server.payloads.map((p) => p.operations)).length} bytes sent`);
  } finally { await view.close(); }
});

test('a code block the AI wrote with a capitalised language does not turn the next edit into a false conflict', async () => {
  const page = makePage('pe-3', [para('b1', 'Hello'), { id: 'code', parentBlockId: null, type: 'code' as never, content: 'print(1)', props: { language: 'Python' } as never }]);
  const view = await mountPage(page);
  try {
    view.server.external([{ type: 'update', blockId: 'b1', content: 'Hello (AI)' }]);
    await act(async () => { await api.touchRecent('page', 'x'); view.sync.absorb(view.server.page); });
    await view.typeAfter('Hello (AI)', ' typed');
    await act(async () => { await sleep(150); await view.sync.flush(); });
    assert.notEqual(view.sync.status, 'conflict');
    assert.equal(view.server.page.blocks[0].content, 'Hello (AI) typed');
  } finally { await view.close(); }
});
