/**
 * Real HomeView / ChatsView in happy-dom with a React-DevTools-style render counter.
 * Proves: collapsed page subtrees are not mounted, chats mount a chunk at a time, and an event that changes one
 * item re-renders one row.
 */
import assert from 'node:assert/strict';
import { register } from 'node:module';
import test, { after } from 'node:test';
import { Window } from 'happy-dom';
import type { ChatThread, Page } from '../types/workspace';

register(`data:text/javascript,${encodeURIComponent('export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }')}`);

// ---- render counter (installed before react-dom loads) ----
interface Fiber { tag: number; type: unknown; flags: number; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null }
const renderCounts = new Map<string, number>();
const countable = new Set([0, 1, 11, 14, 15]);
function visit(fiber: Fiber | null) {
  for (let f = fiber; f; f = f.sibling) {
    if (countable.has(f.tag) && (f.flags & 1) === 1) {
      const type = f.type as { name?: string; displayName?: string } | null;
      const name = type?.displayName || type?.name;
      if (name) renderCounts.set(name, (renderCounts.get(name) ?? 0) + 1);
    }
    if (!f.alternate || f.alternate.child !== f.child) visit(f.child);
  }
}
(globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true, isDisabled: false, renderers: new Map(),
  inject() { return 1; }, checkDCE() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
  onCommitFiberRoot(_id: number, root: { current: Fiber }) { visit(root.current); },
};
const rendersOf = (name: string) => renderCounts.get(name) ?? 0;

const dom = new Window({ url: 'https://mynotion.test', width: 390, height: 844 });
dom.document.write('<!DOCTYPE html><html><head></head><body></body></html>');
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'sessionStorage']) {
  const value = key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value, configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
delete (dom.Element.prototype as unknown as { animate?: unknown }).animate;
Object.defineProperty(dom.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 100, height: 44 }]; } });

const React = (await import('react')).default;
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { HomeView } = await import('../components/HomeView');
const { ChatsView } = await import('../components/ChatsView');

const nextFrame = () => new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()));
async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  await act(async () => { await nextFrame(); });
  return {
    host, root,
    async rerender(next: React.ReactElement) { await act(async () => { root.render(next); }); await act(async () => { await nextFrame(); }); },
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}
after(async () => { await dom.happyDOM.cancelAsync(); });

const stamp = '2026-12-08T00:00:00.000Z';
const mkPage = (id: string, title: string, parentId: string | null = null, orderKey = 0): Page => ({ id, parentId, title, icon: null, coverKey: null, orderKey, favorite: false, revision: 1, deletedAt: null, createdAt: stamp, updatedAt: stamp });
const mkThread = (i: number): ChatThread => ({ id: 't' + i, title: '对话 ' + i, modelRef: 'm', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, pinned: false, draft: '', state: 'idle', linkedPageId: null, createdAt: stamp, updatedAt: new Date(Date.parse(stamp) - i * 60_000).toISOString() });

const noop = () => {};
const homeProps = (pages: Page[], extra: Record<string, unknown> = {}) => ({
  pages, recent: [], activePageId: null, onOpenPage: noop, onOpenThread: noop, onCreatePage: noop, onToggleFavorite: noop, onMovePage: noop, onTrashPage: noop, onNotify: noop, ...extra,
});
const chatsProps = (threads: ChatThread[], extra: Record<string, unknown> = {}) => ({
  threads, agents: [], activeThreadId: null, onOpenThread: noop, onStartNewChat: noop, onOpenLinkedPage: noop, onRenameThread: noop, onTogglePinThread: noop, onDeleteThread: noop, onSaveAgent: async () => {}, onDeleteAgent: async () => {}, ...extra,
});
const rowTitles = (host: HTMLElement) => Array.from(host.querySelectorAll('.notion-ui-text')).map((node) => node.textContent);

test('collapsed page subtrees are not mounted; expanding mounts them and collapsing keeps them for the close animation', async () => {
  localStorage.removeItem('mynotion-expanded-pages');
  const pages = [mkPage('r0', '根页面 0', null, 0), mkPage('r1', '根页面 1', null, 1), ...Array.from({ length: 40 }, (_, i) => mkPage('c' + i, '子页面 ' + i, 'r0', i))];
  const view = await mount(React.createElement(HomeView, homeProps(pages)));
  try {
    assert.deepEqual(rowTitles(view.host).filter((t) => t?.includes('页面')), ['根页面 0', '根页面 1']);
    assert.equal(view.host.querySelectorAll('[aria-label^="更多操作"]').length, 2, 'only the two roots exist; 40 hidden children are not built');

    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-expanded="false"][aria-label^="展开"]')!.click());
    await act(async () => { await nextFrame(); });
    assert.equal(view.host.querySelectorAll('[aria-label^="更多操作"]').length, 42);
    const box = view.host.querySelector('[aria-label^="折叠"]')!.closest('.notion-home-row')!.parentElement!.querySelector('.notion-collapsible')!;
    assert.equal(box.getAttribute('data-open'), 'true', 'the disclosure opens after being mounted closed');

    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label^="折叠"]')!.click());
    assert.equal(box.getAttribute('data-open'), 'false');
    assert.equal(box.getAttribute('aria-hidden'), 'true');
    assert.equal(view.host.querySelectorAll('[aria-label^="更多操作"]').length, 42, 'children stay mounted so the close transition plays');
  } finally { await view.close(); }
});

test('a page expanded in the previous session is mounted open on the first commit', async () => {
  localStorage.setItem('mynotion-expanded-pages', JSON.stringify({ r0: true }));
  const pages = [mkPage('r0', '根页面 0'), mkPage('c0', '子页面 0', 'r0')];
  const view = await mount(React.createElement(HomeView, homeProps(pages)));
  try {
    assert.ok(rowTitles(view.host).includes('子页面 0'));
    assert.equal(view.host.querySelector('[aria-label^="折叠"]')!.closest('.notion-home-row')!.parentElement!.querySelector('.notion-collapsible')!.getAttribute('data-open'), 'true');
  } finally { await view.close(); localStorage.removeItem('mynotion-expanded-pages'); }
});

test('an event that changes one page re-renders one tree row, and selecting a page re-renders only the affected rows', async () => {
  localStorage.removeItem('mynotion-expanded-pages');
  const pages = Array.from({ length: 12 }, (_, i) => mkPage('p' + i, '页面 ' + i, null, i));
  const view = await mount(React.createElement(HomeView, homeProps(pages)));
  try {
    const mounted = rendersOf('PageRow');
    assert.ok(mounted >= 12);
    const edited = pages.map((page) => (page.id === 'p4' ? { ...page, title: '改名了', revision: 2 } : page));
    const before = rendersOf('PageRow');
    await view.rerender(React.createElement(HomeView, homeProps(edited)));
    assert.equal(rendersOf('PageRow') - before, 1, 'only the renamed row renders');
    assert.ok(rowTitles(view.host).includes('改名了'));

    const afterEdit = rendersOf('PageRow');
    await view.rerender(React.createElement(HomeView, homeProps(edited, { activePageId: 'p7' })));
    assert.equal(rendersOf('PageRow') - afterEdit, 1, 'only the newly selected row renders');
    const afterSelect = rendersOf('PageRow');
    await view.rerender(React.createElement(HomeView, homeProps(edited, { activePageId: 'p2' })));
    assert.equal(rendersOf('PageRow') - afterSelect, 2, 'old and new selection re-render, nothing else');
  } finally { await view.close(); }
});

test('the move picker lists every page except the moved page and its descendants', async () => {
  localStorage.removeItem('mynotion-expanded-pages');
  const pages = [mkPage('a', 'A', null, 0), mkPage('b', 'B', 'a', 1), mkPage('c', 'C', 'b', 2), mkPage('d', 'D', null, 3)];
  const view = await mount(React.createElement(HomeView, homeProps(pages)));
  try {
    await act(async () => view.host.querySelector('[aria-label="更多操作：A"]')!.dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as Event));
    await act(async () => { await nextFrame(); });
    const moveButton = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('移动到…'));
    assert.ok(moveButton, 'action sheet opened');
    await act(async () => moveButton!.click());
    await act(async () => { await nextFrame(); });
    const sheetText = Array.from(document.querySelectorAll('[aria-modal=true] button')).map((b) => b.textContent);
    assert.ok(sheetText.some((t) => t?.includes('私人根目录')));
    assert.ok(sheetText.includes('D'), 'an unrelated page is a valid target');
    assert.ok(!sheetText.includes('A') && !sheetText.includes('B') && !sheetText.includes('C'), 'the page and its subtree are not targets');
  } finally { await view.close(); }
});

test('chats mount one chunk of rows, not all 1,200 threads, and an event re-renders one thread row', async () => {
  sessionStorage.removeItem('notion_scroll_chats');
  const threads = Array.from({ length: 1200 }, (_, i) => mkThread(i));
  const view = await mount(React.createElement(ChatsView, chatsProps(threads)));
  try {
    assert.equal(view.host.querySelectorAll('[aria-label^="更多操作"]').length, 60);
    const before = rendersOf('ThreadRow');
    const next = threads.map((thread) => (thread.id === 't3' ? { ...thread, state: 'streaming' as const } : thread));
    await view.rerender(React.createElement(ChatsView, chatsProps(next)));
    assert.equal(rendersOf('ThreadRow') - before, 1);
    assert.equal(view.host.querySelectorAll('[data-ai-activity]').length, 1);
    const unrelated = rendersOf('ThreadRow');
    await view.rerender(React.createElement(ChatsView, chatsProps(next, { activeThreadId: 't9' })));
    assert.equal(rendersOf('ThreadRow') - unrelated, 1, 'selection re-renders only the selected row');
  } finally { await view.close(); }
});

test('chats extend near the bottom while scrolling, and a restored deep scroll position has rows to land on', async () => {
  sessionStorage.removeItem('notion_scroll_chats');
  const threads = Array.from({ length: 300 }, (_, i) => mkThread(i));
  const view = await mount(React.createElement(ChatsView, chatsProps(threads)));
  try {
    const scroller = view.host.querySelector<HTMLElement>('.notion-scroll')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { get: () => view.host.querySelectorAll('[aria-label^="更多操作"]').length * 46 + 100, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 2000, configurable: true, writable: true });
    await act(async () => { scroller.dispatchEvent(new dom.Event('scroll') as unknown as Event); });
    assert.equal(view.host.querySelectorAll('[aria-label^="更多操作"]').length, 120, 'one more chunk mounted');
  } finally { await view.close(); }

  sessionStorage.setItem('notion_scroll_chats', '12000');
  const restored = await mount(React.createElement(ChatsView, chatsProps(threads)));
  try {
    assert.ok(restored.host.querySelectorAll('[aria-label^="更多操作"]').length >= 12000 / 46, 'rows exist below the saved scroll offset');
  } finally { await restored.close(); sessionStorage.removeItem('notion_scroll_chats'); }
});

test('long pressing a thread row opens its menu once and the following click does not open the thread', async () => {
  sessionStorage.removeItem('notion_scroll_chats');
  const opened: string[] = [];
  const view = await mount(React.createElement(ChatsView, chatsProps([mkThread(0)], { onOpenThread: (id: string) => opened.push(id) })));
  try {
    const open = view.host.querySelector<HTMLButtonElement>('button.notion-row')!;
    const touchEvent = (type: string) => { const e = new dom.Event(type, { bubbles: true }) as unknown as Event & { touches: unknown[] }; e.touches = [{ clientX: 5, clientY: 5 }]; return e; };
    await act(async () => { open.dispatchEvent(touchEvent('touchstart')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 520)); });
    assert.ok(Array.from(document.querySelectorAll('[aria-modal=true] button')).some((b) => b.textContent?.includes('重命名')), 'the thread menu opened');
    await act(async () => open.click());
    assert.deepEqual(opened, [], 'the click that ends a long press is swallowed');
    await act(async () => open.click());
    assert.deepEqual(opened, ['t0'], 'the next tap opens the thread normally');
  } finally { await view.close(); }
});

test('a conversation can be filed under a project from the list, and taken out again', async () => {
  const { ClaudeChatsListView } = await import('../components/ClaudeListsView');
  const moved: Array<[string, string | null]> = [];
  const projects = [{ id: 'p1', name: '读书笔记' }, { id: 'p2', name: '周报' }] as never;
  const props = (thread: ChatThread) => ({ threads: [thread], projects, onSelectThread: noop, onStartNewChat: noop, onOpenSearch: noop,
    onMoveThreadToProject: (target: ChatThread, projectId: string | null) => { moved.push([target.id, projectId]); } });
  const sheetButton = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-modal=true] button')).find((b) => b.textContent?.trim() === text);
  const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const view = await mount(React.createElement(ClaudeChatsListView, props(mkThread(0))));
  try {
    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label="管理对话「对话 0」"]')!.click());
    await pause();
    await act(async () => sheetButton('移到项目')!.click());
    await pause();
    assert.equal(sheetButton('移出项目'), undefined, 'a conversation outside any project has nothing to take it out of');
    await act(async () => sheetButton('读书笔记')!.click());
    assert.deepEqual(moved, [['t0', 'p1']]);
    await pause();
    await view.rerender(React.createElement(ClaudeChatsListView, props({ ...mkThread(0), projectId: 'p1' })));
    await act(async () => view.host.querySelector<HTMLButtonElement>('[aria-label="管理对话「对话 0」"]')!.click());
    await pause();
    await act(async () => sheetButton('移到其他项目')!.click());
    await pause();
    assert.equal(sheetButton('读书笔记'), undefined, 'the current project is not offered as a target');
    assert.ok(sheetButton('周报'));
    await act(async () => sheetButton('移出项目')!.click());
    assert.deepEqual(moved, [['t0', 'p1'], ['t0', null]]);
  } finally { await view.close(); }
});
