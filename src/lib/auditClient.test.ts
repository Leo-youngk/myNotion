/**
 * Client regression tests for the 2026-12-09 audit. Each case names the counter-example it reproduces.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { Window } from 'happy-dom';

const dom = new Window({ url: 'https://mynotion.test' });
dom.document.write('<!DOCTYPE html><html><head></head><body></body></html>');
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent']) {
  const value = key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value, configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
delete (dom.Element.prototype as unknown as { animate?: unknown }).animate;
Object.defineProperty(dom.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{ width: 100, height: 44 }]; } });
class MockEventSource {
  static OPEN = 1; static CLOSED = 2; readyState = 1; onopen: unknown = null; onmessage: unknown = null; onerror: unknown = null;
  constructor(public url: string) {}
  addEventListener() {}
  close() { this.readyState = 2; }
}
(globalThis as Record<string, unknown>).EventSource = MockEventSource;

const { register } = await import('node:module');
register(`data:text/javascript,${encodeURIComponent('export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }')}`);
const { createRoot } = await import('react-dom/client');
const { api, ApiError } = await import('./api');
const { offlineStore } = await import('./offlineStore');
const { basePathFor, parseInitialPath } = await import('./routes');
const { PageSync, knownPageRevision, getPageSync } = await import('./offlineSync');
const { AiChatPanel } = await import('../components/AiChatPanel');
type Command = import('../components/AiChatPanel').ChatCommand;

const nextFrame = () => new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()));
after(async () => { await dom.happyDOM.cancelAsync(); });

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  host.id = 'root';
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  await act(async () => { await nextFrame(); });
  return {
    host, root,
    async render(next: React.ReactElement) { await act(async () => { root.render(next); }); await act(async () => { await nextFrame(); }); },
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

// In-memory offline store so drafts can be observed.
const memory = new Map<string, unknown>();
offlineStore.read = (async (key: string) => structuredClone(memory.get(key))) as typeof offlineStore.read;
offlineStore.write = (async (key: string, value: unknown) => { memory.set(key, structuredClone(value)); return key; }) as typeof offlineStore.write;
offlineStore.remove = (async (key: string) => { memory.delete(key); }) as typeof offlineStore.remove;

const runStarts: { requestId: string; prompt: string; threadId?: string | null; projectId?: string | null; scope: { pageIds: string[] } }[] = [];
api.startAiRun = (async (payload: { requestId: string; prompt: string; threadId?: string | null; projectId?: string | null; scope: { pageIds: string[] } }) => {
  runStarts.push(payload);
  return { runId: 'run-' + payload.requestId, threadId: payload.threadId || 'thread-new', userMessageId: 'u', assistantMessageId: 'a' };
}) as unknown as typeof api.startAiRun;
api.getRun = (async (runId: string) => ({ run: { runId, requestId: 'x', threadId: 'thread-new', userMessageId: 'u', assistantMessageId: 'a', modelRef: 'm', state: 'completed', seq: 1, text: '好', receipts: [], startedAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:01.000Z' } })) as unknown as typeof api.getRun;
api.updateThread = (async () => ({})) as unknown as typeof api.updateThread;

const page = { id: 'page-1', parentId: null, title: '会议纪要', icon: null, coverKey: null, orderKey: 1, favorite: false, revision: 1, deletedAt: null, createdAt: '2026-12-09', updatedAt: '2026-12-09' };
const baseProps = {
  threadId: null as string | null,
  initialScope: { mode: 'workspace' as const, pageIds: [] as string[] },
  initialAgentId: 'agent-personal',
  defaultModelRef: 'fixture:model',
  pages: [page],
  agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace' as const, isDefault: true, createdAt: '2026-12-09' }],
  providers: [],
  sessionKey: 1,
  onOpenHistory() {}, onOpenPage() {}, onNewChat() {}, onThreadChanged() {}, onWorkspaceMutated() {}, onNotify() {},
};

test('routes: every primary view round-trips through the URL (Notes/Projects/Chats used to reload as chat)', () => {
  for (const view of ['chat', 'chats', 'projects', 'notes'] as const) {
    assert.equal(parseInitialPath(basePathFor(view, null, null)).mainView, view);
  }
  const project = parseInitialPath(basePathFor('project', 'proj-1', null));
  assert.equal(project.mainView, 'project');
  assert.equal(project.projectId, 'proj-1');
  assert.equal(parseInitialPath(basePathFor('chat', null, 'thread-9')).threadId, 'thread-9');
});

test('a send command runs once, is acknowledged, and a re-delivery reuses the same request ID', async () => {
  runStarts.length = 0;
  const handled: string[] = [];
  const command: Command = { id: '11111111-aaaa-4bbb-8ccc-000000000001', threadId: null, kind: 'send', text: '总结本周笔记' };
  const props = { ...baseProps, command, onCommandHandled: (id: string) => handled.push(id) };
  const first = await mount(React.createElement(AiChatPanel, props));
  try {
    await first.render(React.createElement(AiChatPanel, { ...props }));
    assert.equal(runStarts.length, 1, 'the same panel must not send a command twice');
    assert.deepEqual(handled, [command.id]);
    assert.equal(runStarts[0].requestId, 'cmd-' + command.id);
  } finally { await first.close(); }
  // Old bug: App never cleared the prompt, so every remount of the panel posted it again with a new UUID.
  const second = await mount(React.createElement(AiChatPanel, props));
  try {
    assert.equal(runStarts.at(-1)!.requestId, 'cmd-' + command.id, 'a re-delivered command carries the same idempotency key');
  } finally { await second.close(); }
});

test('"引用此页问 AI" attaches the page to an already mounted chat (it used to be dropped silently)', async () => {
  runStarts.length = 0;
  const fixture = await mount(React.createElement(AiChatPanel, baseProps));
  try {
    assert.equal(fixture.host.textContent?.includes('会议纪要'), false);
    const command: Command = { id: '11111111-aaaa-4bbb-8ccc-000000000002', threadId: null, kind: 'attach_page', pageId: page.id };
    await fixture.render(React.createElement(AiChatPanel, { ...baseProps, command }));
    assert.ok(fixture.host.textContent?.includes('会议纪要'), 'the page chip is shown in the composer');
    assert.equal(runStarts.length, 0, 'attaching never sends');
  } finally { await fixture.close(); }
});

test('the composer keeps the same textarea (and focus) when the draft grows past one line', async () => {
  const fixture = await mount(React.createElement(AiChatPanel, baseProps));
  try {
    const before = fixture.host.querySelector('textarea')!;
    before.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(before, '这是一段很长的中文输入，用来超过三十六个字符的阈值，触发输入框展开为多行模式。');
      before.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => { await nextFrame(); });
    const after = fixture.host.querySelector('textarea')!;
    assert.equal(after, before, 'the expanded composer used to mount a second textarea, closing the iPhone keyboard mid-typing');
    assert.equal(document.activeElement, before);
    assert.equal(fixture.host.querySelectorAll('textarea').length, 1);
  } finally { await fixture.close(); }
});

test('new-chat drafts are namespaced by project: a project draft never fills the global composer', async () => {
  memory.clear();
  memory.set('chat-draft:new:proj-A', { text: '项目 A 的草稿', attachments: [] });
  const global = await mount(React.createElement(AiChatPanel, baseProps));
  try {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.equal(global.host.querySelector('textarea')!.value, '');
  } finally { await global.close(); }
  const inProject = await mount(React.createElement(AiChatPanel, { ...baseProps, activeProjectId: 'proj-A' }));
  try {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.equal(inProject.host.querySelector('textarea')!.value, '项目 A 的草稿');
  } finally { await inProject.close(); }
});

const serverPage = (revision: number, content: string) => ({ ...page, revision, blocks: [{ id: 'b1', pageId: page.id, parentBlockId: null, orderKey: 1000, type: 'paragraph' as const, content, props: {}, updatedAt: '2026-12-09' }], children: [], backlinks: [] });

test('a save the server rejects (400) stops retrying and stays recoverable; the next edit tries again', async () => {
  memory.clear();
  let calls = 0;
  const original = api.applyPageOps;
  api.applyPageOps = (async () => { calls++; throw new ApiError('内容块无效', 400); }) as typeof api.applyPageOps;
  try {
    const sync = new PageSync('page-rejected');
    await sync.ready;
    sync.seedSnapshotIfEmpty(serverPage(1, '原文'));
    sync.stage({ title: '会议纪要', blocks: [{ id: 'b1', parentBlockId: null, type: 'paragraph', content: '坏内容', props: {} }] }, '编辑');
    await sync.flush();
    assert.equal(sync.status, 'rejected');
    assert.equal(calls, 1);
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(calls, 1, 'the identical rejected job used to be resent every few seconds forever');
    assert.ok(sync.record.draft, 'the content is kept for "保留两份内容"');
    api.applyPageOps = (async () => ({ page: serverPage(2, '修好了'), deduplicated: false, previousRevision: 1, appliedRevision: 2 })) as typeof api.applyPageOps;
    sync.stage({ title: '会议纪要', blocks: [{ id: 'b1', parentBlockId: null, type: 'paragraph', content: '修好了', props: {} }] }, '编辑');
    await sync.flush();
    assert.equal(sync.status, 'synced');
    sync.dispose();
  } finally { api.applyPageOps = original; }
});

test('an expired session pauses page saves instead of erroring in a loop; the draft stays on the device', async () => {
  memory.clear();
  let calls = 0;
  const original = api.applyPageOps;
  api.applyPageOps = (async () => { calls++; throw new ApiError('需要访问码', 401); }) as typeof api.applyPageOps;
  try {
    const sync = new PageSync('page-expired');
    await sync.ready;
    sync.seedSnapshotIfEmpty(serverPage(1, '原文'));
    sync.stage({ title: '会议纪要', blocks: [{ id: 'b1', parentBlockId: null, type: 'paragraph', content: '离线修改', props: {} }] }, '编辑');
    await sync.flush();
    assert.equal(sync.status, 'offline');
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(calls, 1);
    assert.equal((memory.get('page-sync:page-expired') as { draft?: { blocks: { content: string }[] } }).draft?.blocks[0].content, '离线修改');
    sync.dispose();
  } finally { api.applyPageOps = original; }
});

test('knownPageRevision reports what this device already has, so its own save is not refetched', async () => {
  const sync = getPageSync('page-known');
  await sync.ready;
  sync.absorb(serverPage(7, 'x'));
  assert.equal(knownPageRevision('page-known'), 7);
  assert.equal(knownPageRevision('page-unknown'), undefined);
});
