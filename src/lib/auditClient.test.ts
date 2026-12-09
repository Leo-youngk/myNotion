/**
 * Client regression tests for the 2026-12-09 system audit, on the release shell. Each case names the
 * counter-example it reproduces. Run: node --import tsx --test src/lib/auditClient.test.ts
 */
import { dom, nextFrame, sleep } from './chatTestDom';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import type { ChatThreadWithMessages, ContextScope, PageWithBlocks } from '../types/workspace';

class QuietEventSource {
  static OPEN = 1; static CLOSED = 2; static CONNECTING = 0;
  readyState = 1; onopen: unknown = null; onmessage: unknown = null; onerror: unknown = null;
  constructor(readonly url: string) {}
  addEventListener() {}
  close() { this.readyState = 2; }
}
Object.defineProperty(globalThis, 'EventSource', { value: QuietEventSource, configurable: true, writable: true });
Object.defineProperty(dom, 'EventSource', { value: QuietEventSource, configurable: true, writable: true });

const { createRoot } = await import('react-dom/client');
const { AiChatPanel, mergeReferencedScope } = await import('../components/AiChatPanel');
const { threadCache } = await import('./workspaceCache');
const { api } = await import('./api');
const { offlineStore } = await import('./offlineStore');
const { getPageSync, knownPageRevision } = await import('./offlineSync');

after(async () => { await dom.happyDOM.cancelAsync(); });

const idb = new Map<string, unknown>();
offlineStore.read = (async (key: string) => structuredClone(idb.get(key))) as typeof offlineStore.read;
offlineStore.write = (async (key: string, value: unknown) => { idb.set(key, structuredClone(value)); return key; }) as typeof offlineStore.write;
offlineStore.remove = (async (key: string) => { idb.delete(key); }) as typeof offlineStore.remove;
api.touchRecent = (async () => ({ recent: [] })) as typeof api.touchRecent;
api.updateThread = (async () => ({})) as unknown as typeof api.updateThread;

const T0 = '2026-12-09T00:00:00.000Z';
const page = { id: 'page-1', parentId: null, title: '会议纪要', icon: null, coverKey: null, orderKey: 1, favorite: false, revision: 1, deletedAt: null, createdAt: T0, updatedAt: T0 };
const other = { ...page, id: 'page-0', title: '既有资料' };
const thread = (scope: ContextScope): ChatThreadWithMessages => ({
  id: 'thread-1', title: '讨论', modelRef: 'openai_compatible:fixture', agentId: 'agent-personal', scope, state: 'idle', pinned: false, draft: '',
  linkedPageId: null, createdAt: T0, updatedAt: T0, latestRun: null,
  messages: [
    { id: 'u1', threadId: 'thread-1', role: 'user', content: '你好', status: 'complete', createdAt: T0 },
    { id: 'a1', threadId: 'thread-1', role: 'assistant', content: '你好！', status: 'complete', createdAt: '2026-12-09T00:00:01.000Z' },
  ],
} as ChatThreadWithMessages);

const baseProps = {
  initialScope: { mode: 'workspace' as const, pageIds: [] as string[] }, initialAgentId: 'agent-personal', defaultModelRef: 'openai_compatible:fixture',
  pages: [page, other], agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace' as const, isDefault: true, createdAt: T0 }],
  providers: [], onClose() {}, onOpenHistory() {}, onOpenPage() {}, onNewChat() {}, onThreadChanged() {}, onWorkspaceMutated() {}, onNotify() {},
};
type Props = Partial<React.ComponentProps<typeof AiChatPanel>>;

async function mount(props: Props) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const element = (next: Props) => React.createElement(AiChatPanel, { ...baseProps, threadId: null, ...next } as React.ComponentProps<typeof AiChatPanel>);
  await act(async () => { root.render(element(props)); });
  await act(async () => { await nextFrame(); await sleep(10); });
  return {
    host,
    async render(next: Props) { await act(async () => { root.render(element(next)); }); await act(async () => { await nextFrame(); await sleep(10); }); },
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

test('the composer keeps the same textarea (and focus) when the draft grows past one line', async () => {
  const view = await mount({});
  try {
    const before = view.host.querySelector('textarea')!;
    before.focus();
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')!.set!.call(before, '这是一段很长的中文输入，用来超过三十六个字符的阈值，触发输入框展开为多行模式。');
      before.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    });
    await act(async () => { await nextFrame(); });
    const afterGrow = view.host.querySelector('textarea')!;
    assert.equal(afterGrow, before, 'the expanded composer used to mount a second textarea, closing the iPhone keyboard mid-typing');
    assert.equal(document.activeElement, before);
    assert.equal(view.host.querySelectorAll('textarea').length, 1);
  } finally { await view.close(); }
});

test('"引用此页问 AI" attaches the page to a conversation that is already open (it used to be dropped)', async () => {
  threadCache.replaceExact(thread({ mode: 'page', pageIds: [other.id] }));
  // The server copy still has the old scope: loading it must not undo the reference.
  threadCache.fetchFresh = (async () => thread({ mode: 'page', pageIds: [other.id] })) as typeof threadCache.fetchFresh;
  const handled: number[] = [];
  const view = await mount({ threadId: 'thread-1', onPageReferenceHandled: (id: number) => handled.push(id) });
  try {
    assert.equal(view.host.textContent?.includes('会议纪要'), false);
    const reference = { id: 1, scope: { mode: 'page' as const, pageIds: [page.id] } };
    await view.render({ threadId: 'thread-1', pageReference: reference, onPageReferenceHandled: (id: number) => handled.push(id) });
    assert.ok(view.host.textContent?.includes('会议纪要'), 'the referenced page is shown in the composer');
    assert.ok(view.host.textContent?.includes('既有资料'), 'pages already attached to the conversation stay');
    assert.deepEqual(handled, [1], 'the reference is acknowledged so a remount does not apply it again');
    await view.render({ threadId: 'thread-1', pageReference: reference });
    assert.equal(view.host.textContent?.split('会议纪要').length, 2, 'applied once');
  } finally { await view.close(); }
});

test('a reference applied while the conversation is still loading survives the loaded copy', async () => {
  threadCache.clear();
  let release!: (value: ChatThreadWithMessages) => void;
  threadCache.fetchFresh = (() => new Promise<ChatThreadWithMessages>((resolve) => { release = resolve; })) as typeof threadCache.fetchFresh;
  const view = await mount({ threadId: 'thread-1', pageReference: { id: 2, scope: { mode: 'page', pageIds: [page.id] } } });
  try {
    await act(async () => { release(thread({ mode: 'page', pageIds: [other.id] })); await sleep(10); });
    await act(async () => { await nextFrame(); });
    assert.ok(view.host.textContent?.includes('会议纪要'), 'the loaded copy used to overwrite the referenced scope');
    assert.ok(view.host.textContent?.includes('既有资料'));
  } finally { await view.close(); }
});

test('mergeReferencedScope adds pages without dropping attached ones or duplicating them', () => {
  const merged = mergeReferencedScope({ mode: 'page', pageIds: ['a', 'b'] }, { mode: 'page', pageIds: ['b', 'c'] });
  assert.deepEqual(merged.pageIds, ['a', 'b', 'c']);
  assert.equal(mergeReferencedScope({ mode: 'workspace', pageIds: [] }, { mode: 'page', pageIds: ['a'] }).mode, 'page');
});

test('knownPageRevision reports what this device already holds, so its own save is not refetched', async () => {
  const sync = getPageSync('page-known');
  await sync.ready;
  const saved: PageWithBlocks = { ...page, id: 'page-known', revision: 7, blocks: [], children: [], backlinks: [] };
  sync.absorb(saved);
  assert.equal(knownPageRevision('page-known'), 7);
  assert.equal(knownPageRevision('page-never-opened'), undefined, 'reading it never opens a sync session');
});
