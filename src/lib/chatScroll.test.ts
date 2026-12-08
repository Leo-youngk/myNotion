/**
 * iPhone review: chat feed "stick to bottom" invariants.
 *
 * Model: happy-dom has no layout, so the feed's geometry is scripted (scrollHeight/clientHeight per
 * test, scrollTop clamped like a real scroller) and ResizeObserver is a manual fake that the test
 * fires after changing geometry, which is what WebKit does after layout and before paint.
 * Not modelled: momentum scrolling, rubber-banding, keyboard animation timing, frame pacing.
 *
 * Expected on ac14727: tests marked fail; the guard tests pass and must keep passing
 * after a fix.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { Window } from 'happy-dom';

const dom = new Window({ url: 'https://mynotion.test' });
dom.document.write('<!DOCTYPE html><html><head></head><body></body></html>');
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  const value = key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value, configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
delete (dom.Element.prototype as unknown as { animate?: unknown }).animate;
Object.defineProperty(dom.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{ width: 100, height: 44 }]; } });

// Manual ResizeObserver: the test decides when "layout" reports a size change.
const observers = new Set<FakeResizeObserver>();
class FakeResizeObserver {
  constructor(private cb: ResizeObserverCallback) {}
  observe() { observers.add(this); }
  unobserve() {}
  disconnect() { observers.delete(this); }
  fire() { this.cb([], this as unknown as ResizeObserver); }
}
Object.defineProperty(globalThis, 'ResizeObserver', { value: FakeResizeObserver, configurable: true });
Object.defineProperty(dom, 'ResizeObserver', { value: FakeResizeObserver, configurable: true });
const fireResize = () => observers.forEach((o) => o.fire());

// Fake EventSource so a running AI task can stream into the panel.
const sockets: MockEventSource[] = [];
class MockEventSource {
  readyState = 1; onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null; onerror: (() => void) | null = null;
  constructor(public url: string) { sockets.push(this); }
  addEventListener() {} close() { this.readyState = 2; }
}
Object.defineProperty(globalThis, 'EventSource', { value: MockEventSource, configurable: true });

// Scripted feed geometry with a clamped scrollTop, like a real scroll container.
const geo = { content: 2400, viewport: 600 };
const tops = new WeakMap<object, number>();
const maxTop = () => Math.max(0, geo.content - geo.viewport);
const isFeed = (el: Element) => el.tagName === 'MAIN';
const baseTop = Object.getOwnPropertyDescriptor(dom.Element.prototype, 'scrollTop')!;
Object.defineProperty(dom.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return isFeed(this) ? geo.content : 100; } });
Object.defineProperty(dom.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return isFeed(this) ? geo.viewport : 100; } });
Object.defineProperty(dom.HTMLElement.prototype, 'scrollTop', {
  configurable: true,
  get() { return isFeed(this) ? (tops.get(this) ?? 0) : baseTop.get!.call(this); },
  set(v: number) {
    if (!isFeed(this)) { baseTop.set!.call(this, v); return; }
    tops.set(this, Math.min(maxTop(), Math.max(0, Math.round(v))));
    const el = this as HTMLElement;
    queueMicrotask(() => el.dispatchEvent(new dom.Event('scroll', { bubbles: true }) as unknown as Event));
  },
});
Object.defineProperty(dom.HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value(this: HTMLElement, a?: ScrollToOptions | number, b?: number) { this.scrollTop = typeof a === 'number' ? (b ?? 0) : (a?.top ?? this.scrollTop); },
});

const { register } = await import('node:module');
register(`data:text/javascript,${encodeURIComponent('export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }')}`);
const { createRoot } = await import('react-dom/client');
const SRC = '..';
const { AiChatPanel: TypedPanel } = await import(`${SRC}/components/AiChatPanel`);
const AiChatPanel = TypedPanel as unknown as React.ComponentType<Record<string, unknown>>;
const { threadCache } = await import(`${SRC}/lib/workspaceCache`);
const { api } = await import(`${SRC}/lib/api`);
const { offlineStore } = await import(`${SRC}/lib/offlineStore`);

after(async () => { await dom.happyDOM.cancelAsync(); });
const frame = () => new Promise<void>((r) => dom.requestAnimationFrame(() => r()));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => { await frame(); }); };

let seq = 1;
function streamingThread(id: string) {
  const now = '2026-12-08T00:00:00.000Z';
  return {
    id, title: '流式', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace' as const, pageIds: [] as string[] },
    state: 'streaming' as const, pinned: false, draft: '', linkedPageId: null, createdAt: now, updatedAt: now,
    latestRun: { runId: `${id}-run`, requestId: 'r', threadId: id, userMessageId: `${id}-u`, assistantMessageId: `${id}-a`, modelRef: '',
      state: 'running' as const, seq: 1, text: '开始', receipts: [], startedAt: now, updatedAt: now },
    messages: [
      { id: `${id}-u`, threadId: id, role: 'user' as const, content: '问题', status: 'complete' as const, createdAt: now },
      { id: `${id}-a`, threadId: id, role: 'assistant' as const, content: '开始', status: 'streaming' as const, createdAt: now },
    ],
  };
}

async function mount(id: string) {
  geo.content = 2400; geo.viewport = 600; sockets.length = 0; seq = 1;
  const thread = streamingThread(id);
  threadCache.replaceExact(thread as never);
  threadCache.fetchFresh = (async () => thread) as never;
  api.touchRecent = (async () => ({ recent: [] })) as never;
  offlineStore.read = (async () => undefined) as never;
  offlineStore.write = (async (k: string) => k) as never;
  offlineStore.remove = (async () => {}) as never;
  const host = document.createElement('div'); host.id = 'root'; document.body.append(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => {
    root.render(React.createElement(AiChatPanel, {
      threadId: id, initialScope: { mode: 'workspace', pageIds: [] }, initialAgentId: 'agent-personal', defaultModelRef: '', pages: [],
      agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace', isDefault: true, createdAt: '2026-12-06' }],
      providers: [], onClose: noop, onOpenHistory: noop, onOpenPage: noop, onNewChat: noop, onThreadChanged: noop, onWorkspaceMutated: noop, onNotify: noop,
    }));
  });
  await settle();
  const main = host.querySelector('main') as HTMLElement;
  const delta = async (text: string, grow: number) => {
    await act(async () => {
      geo.content += grow; // the reply grows by `grow` px once this text is laid out
      sockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type: 'delta', seq: ++seq, runId: `${id}-run`, threadId: id, messageId: `${id}-a`, delta: text, timestamp: '2026-12-08T00:00:01.000Z' }) });
      await frame();
      fireResize();
    });
    await settle(3);
  };
  return { host, main, delta, async close() { await act(async () => root.unmount()); host.remove(); } };
}

test('baseline sanity: entering a running thread lands at the bottom', async () => {
  const f = await mount('t-sanity');
  try {
    assert.ok(sockets.length >= 1, 'running task re-subscribes');
    assert.equal(f.main.scrollTop, maxTop());
  } finally { await f.close(); }
});

test('a reader at the bottom keeps seeing the streaming reply as it grows', async () => {
  const f = await mount('t-follow');
  try {
    assert.equal(f.main.scrollTop, maxTop());
    await f.delta('第一段很长的文字', 400);
    await f.delta('第二段很长的文字', 400);
    assert.equal(f.main.scrollTop, maxTop(), `feed should follow the reply; scrollTop=${f.main.scrollTop} max=${maxTop()}`);
    assert.equal(f.host.querySelector('[data-scroll-to-bottom]'), null, 'no "回到底部" button while following');
  } finally { await f.close(); }
});

test('opening the keyboard (feed viewport shrinks) keeps the last line visible', async () => {
  const f = await mount('t-keyboard');
  try {
    assert.equal(f.main.scrollTop, maxTop());
    await act(async () => { geo.viewport = 600 - 336; fireResize(); await frame(); }); // iPhone keyboard ~336 px
    await settle(3);
    assert.equal(f.main.scrollTop, maxTop(), `last message hidden behind keyboard; scrollTop=${f.main.scrollTop} max=${maxTop()}`);
  } finally { await f.close(); }
});

test('a taller multi-line draft (composer/dock grows) does not cover the last line', async () => {
  const f = await mount('t-dock');
  try {
    // --chat-dock-height grows by 120 px -> the feed bottom padding grows -> scrollHeight grows.
    await act(async () => { geo.content += 120; fireResize(); await frame(); });
    await settle(3);
    assert.equal(f.main.scrollTop, maxTop());
  } finally { await f.close(); }
});

test('re-entering a running conversation never shows less reply text than was already received', async () => {
  // Thread cache after the user switched away mid-stream: messages hold the live text, while
  // latestRun still holds the older snapshot from when the subscription started.
  const id = 't-regress';
  const thread = streamingThread(id);
  thread.messages[1].content = '开始，然后已经收到的很长一段回复';
  geo.content = 2400; geo.viewport = 600; sockets.length = 0;
  threadCache.replaceExact(thread as never);
  threadCache.fetchFresh = (async () => new Promise(() => {})) as never; // slow cellular: server answer not back yet
  const host = document.createElement('div'); host.id = 'root'; document.body.append(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => {
    root.render(React.createElement(AiChatPanel, {
      threadId: id, initialScope: { mode: 'workspace', pageIds: [] }, initialAgentId: 'agent-personal', defaultModelRef: '', pages: [],
      agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace', isDefault: true, createdAt: '2026-12-06' }],
      providers: [], onClose: noop, onOpenHistory: noop, onOpenPage: noop, onNewChat: noop, onThreadChanged: noop, onWorkspaceMutated: noop, onNotify: noop,
    }));
  });
  await settle(4);
  try {
    assert.match(host.textContent ?? '', /已经收到的很长一段回复/, 'reply text regressed to the stale run snapshot until SSE reconnects');
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test('guard: a reader who scrolled up is never pulled back while text streams', async () => {
  const f = await mount('t-reader');
  try {
    await act(async () => {
      f.main.dispatchEvent(new dom.Event('touchstart', { bubbles: true }) as unknown as Event);
      f.main.dispatchEvent(new dom.Event('touchmove', { bubbles: true }) as unknown as Event);
      f.main.scrollTop = 700;
      f.main.dispatchEvent(new dom.Event('touchend', { bubbles: true }) as unknown as Event);
    });
    await settle(2);
    await f.delta('更多文字', 500);
    await f.delta('还有文字', 500);
    assert.equal(f.main.scrollTop, 700, 'reading position preserved');
    assert.ok(f.host.querySelector('[data-scroll-to-bottom]'), 'explicit jump button offered');
  } finally { await f.close(); }
});

test('guard: a finger resting on the feed (touch in progress) is never fought by programmatic scroll', async () => {
  const f = await mount('t-finger');
  try {
    await act(async () => { f.main.dispatchEvent(new dom.Event('touchstart', { bubbles: true }) as unknown as Event); });
    const before = f.main.scrollTop;
    await f.delta('触摸中到达的文字', 300);
    assert.equal(f.main.scrollTop, before, 'no scrollTop write while the finger is down (it would cancel iOS momentum / fight the drag)');
  } finally { await f.close(); }
});

const wait = (ms: number) => new Promise<void>((resolve) => dom.setTimeout(resolve, ms));

test('a finger that lifts after the reply grew is followed once the gesture has settled', async () => {
  const f = await mount('t-lift');
  try {
    await act(async () => { f.main.dispatchEvent(new dom.Event('touchstart', { bubbles: true }) as unknown as Event); });
    await f.delta('手指按着时到达的文字', 500);
    assert.equal(f.main.scrollTop, 1800, 'finger down: nothing written');
    await act(async () => { f.main.dispatchEvent(new dom.Event('touchend', { bubbles: true }) as unknown as Event); });
    await act(async () => { await wait(260); });
    assert.equal(f.main.scrollTop, maxTop(), 'after the quiet window the bottom-locked reader is brought back to the newest text');
  } finally { await f.close(); }
});

test('the 回到底部 button locks the feed to the bottom again, so the next text stays in view', async () => {
  const f = await mount('t-jump');
  try {
    await act(async () => {
      f.main.dispatchEvent(new dom.Event('touchstart', { bubbles: true }) as unknown as Event);
      f.main.scrollTop = 700;
      f.main.dispatchEvent(new dom.Event('touchend', { bubbles: true }) as unknown as Event);
    });
    await settle(2);
    await f.delta('读历史时到达的文字', 400);
    const button = f.host.querySelector<HTMLButtonElement>('[data-scroll-to-bottom]');
    assert.ok(button, 'jump button offered while released');
    await act(async () => { button!.click(); });
    await act(async () => { await wait(20); });
    assert.equal(f.main.scrollTop, maxTop());
    await f.delta('跳回后继续到达的文字', 400);
    await act(async () => { await wait(1000); });
    assert.equal(f.main.scrollTop, maxTop(), 'following again after the jump');
  } finally { await f.close(); }
});
