import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import type { Block } from '../types/workspace';

const dom = new Window({ url: 'https://mynotion.test' });
dom.document.write('<!DOCTYPE html><html><head></head><body></body></html>');
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  const value = key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value, configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
// Exercise component lifecycle/focus with Motion's JS fallback. Happy DOM's partial WAAPI rejects
// cancellation differently from a browser and does not provide a useful animation measurement.
delete (dom.Element.prototype as unknown as { animate?: unknown }).animate;
// Happy DOM has no layout engine. Focus navigation needs visible hit boxes, not pixel geometry.
Object.defineProperty(dom.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{ width: 100, height: 44 }]; } });
const { createRoot } = await import('react-dom/client');
const { ActionSheet } = await import('../components/ActionSheet');
const { useComposerPlacement } = await import('../hooks/useComposerPlacement');
const { canMountEditorImmediately, capturePagePresentation, clearPagePresentations, getPagePresentation, pagePresentationGeneration, restorePagePosition } = await import('./pagePresentation');

const nextFrame = () => new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()));
async function renderSheets(children: React.ReactNode) {
  const host = document.createElement('div');
  host.id = 'root';
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(children); });
  await act(async () => { await nextFrame(); });
  return { host, root, async close() { await act(async () => root.unmount()); host.remove(); await dom.happyDOM.waitUntilComplete(); } };
}
after(async () => { await dom.happyDOM.cancelAsync(); });

test('a picker opens without focusing its search, contains Tab, and restores focus/inert state', async () => {
  let closed = 0;
  const fixture = await renderSheets(React.createElement(React.Fragment, null,
    React.createElement('main', { 'data-background': '' }, React.createElement('button', null, '背景')),
    React.createElement(ActionSheet, { open: true, title: '选择模型', onClose: () => { closed++; }, children:
      React.createElement(React.Fragment, null, React.createElement('input', { type: 'search' }), React.createElement('button', null, '模型 A')) })));
  try {
    const sheet = fixture.host.querySelector<HTMLElement>('[aria-modal=true]')!;
    assert.equal(fixture.host.querySelector<HTMLElement>('[data-background]')!.inert, true);
    assert.notEqual(document.activeElement?.tagName, 'INPUT', 'opening a picker must not summon a keyboard');
    const buttons = sheet.querySelectorAll<HTMLButtonElement>('button');
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    last.focus();
    await act(async () => { last.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }) as unknown as Event); });
    assert.equal(document.activeElement, first);
    first.focus();
    await act(async () => { first.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event); });
    assert.equal(document.activeElement, last);
    await act(async () => { last.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event); });
    assert.equal(closed, 1);
  } finally { await fixture.close(); }
});

test('only the top nested sheet handles Escape and closing it restores the underlying sheet', async () => {
  let parentClosed = 0;
  let childClosed = 0;
  const parent = React.createElement(ActionSheet, { open: true, title: '父菜单', onClose: () => { parentClosed++; }, children: React.createElement('button', null, '父操作') });
  const child = (open: boolean) => React.createElement(ActionSheet, { open, title: '重命名', autoFocusInput: true, onClose: () => { childClosed++; }, children: React.createElement('input', { type: 'text' }) });
  const fixture = await renderSheets(React.createElement(React.Fragment, null, parent, child(true)));
  try {
    const sheets = fixture.host.querySelectorAll<HTMLElement>('[aria-modal=true]');
    assert.equal(sheets[0].inert, true);
    assert.equal(document.activeElement?.tagName, 'INPUT');
    await act(async () => { document.activeElement!.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event); });
    assert.equal(childClosed, 1);
    assert.equal(parentClosed, 0);
    await act(async () => { fixture.root.render(React.createElement(React.Fragment, null, parent, child(false))); });
    assert.equal(sheets[0].inert, false);
  } finally { await fixture.close(); }
});

test('sheet content prioritizes scrolling/editing, cancels interrupted drags, and suppresses drag-generated clicks', async () => {
  let closes = 0;
  let actions = 0;
  const fixture = await renderSheets(React.createElement(ActionSheet, { open: true, title: '操作', onClose: () => { closes++; }, children:
    React.createElement(React.Fragment, null, React.createElement('textarea'), React.createElement('button', { onClick: () => { actions++; } }, '操作')) }));
  try {
    const content = fixture.host.querySelector<HTMLElement>('[aria-modal] .notion-scroll')!;
    const button = content.querySelector('button')!;
    const touch = (target: Element, type: string, y: number) => {
      const event = new dom.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: type === 'touchstart' || type === 'touchmove' ? [{ clientX: 100, clientY: y }] : [] });
      target.dispatchEvent(event as unknown as Event);
      return event;
    };
    await act(async () => {
      const input = content.querySelector('textarea')!;
      touch(input, 'touchstart', 100);
      assert.equal(touch(input, 'touchmove', 240).defaultPrevented, false);
      touch(input, 'touchend', 240);
      content.scrollTop = 100;
      touch(button, 'touchstart', 100);
      assert.equal(touch(button, 'touchmove', 240).defaultPrevented, false);
      touch(button, 'touchend', 240);
    });
    assert.equal(closes, 0);
    content.scrollTop = 0;
    await act(async () => { touch(button, 'touchstart', 100); touch(button, 'touchmove', 240); touch(button, 'touchcancel', 240); });
    assert.equal(closes, 0, 'an OS-cancelled touch must return to the open position');
    await act(async () => { touch(button, 'touchstart', 100); assert.equal(touch(button, 'touchmove', 240).defaultPrevented, true); touch(button, 'touchend', 240); button.click(); });
    assert.equal(closes, 1);
    assert.equal(actions, 0, 'lifting a drag must not activate the row under the finger');
  } finally { await fixture.close(); }
});

test('page DOM previews are exact-content scoped, inert, bounded, and cannot be repopulated after logout', () => {
  clearPagePresentations();
  const scroll = document.createElement('main');
  scroll.innerHTML = '<div data-mynotion-editor><div contenteditable="true" id="editor"><div class="bn-block-outer" data-id="block-a">正文</div></div></div>';
  const blocks: Block[] = [];
  capturePagePresentation('a', blocks, scroll);
  const preview = getPagePresentation('a', blocks)!;
  assert.equal(preview.node.textContent, '正文');
  assert.equal(preview.node.inert, true);
  assert.equal(preview.node.querySelector('[contenteditable]'), null);
  assert.equal(preview.node.querySelector('[id]'), null);
  assert.ok(scroll.querySelector('[contenteditable]'), 'capturing must not mutate the live editor');
  assert.equal(getPagePresentation('a', [...blocks]), undefined, 'a changed draft must not reuse stale DOM');
  for (let i = 0; i < 5; i++) capturePagePresentation(`next-${i}`, blocks, scroll);
  assert.equal(getPagePresentation('a', blocks), undefined, 'only five detached DOM copies are retained');
  const oldSession = pagePresentationGeneration();
  clearPagePresentations();
  capturePagePresentation('a', blocks, scroll, undefined, oldSession);
  assert.equal(getPagePresentation('a', blocks), undefined, 'an unmount after logout cannot restore private cached DOM');
});

test('moving the composer preserves its textarea, draft and focus, and cancels stale placement on a keyboard change', async () => {
  const animations: { frames: Keyframe[]; cancelled: boolean }[] = [];
  function Composer() {
    const [blank, setBlank] = React.useState(true);
    const [keyboard, setKeyboard] = React.useState(false);
    const ref = React.useRef<HTMLDivElement>(null);
    React.useLayoutEffect(() => {
      const el = ref.current!;
      el.getBoundingClientRect = () => ({ top: blank ? 300 : 600, left: 16, width: 400 } as DOMRect);
      el.animate = ((frames: Keyframe[]) => {
        const item = { frames, cancelled: false };
        animations.push(item);
        return { cancel() { item.cancelled = true; } } as unknown as Animation;
      }) as HTMLElement['animate'];
    }, [blank]);
    const capture = useComposerPlacement(ref, blank, keyboard);
    return React.createElement(React.Fragment, null,
      React.createElement('button', { onClick: () => { capture(); setBlank(false); } }, '发送'),
      React.createElement('button', { onClick: () => setKeyboard(true) }, '键盘变化'),
      React.createElement('div', { ref }, React.createElement('textarea', { defaultValue: '未完成的中文草稿' })));
  }
  const fixture = await renderSheets(React.createElement(Composer));
  try {
    const input = fixture.host.querySelector('textarea')!;
    input.focus();
    await act(async () => { fixture.host.querySelector('button')!.click(); });
    assert.equal(fixture.host.querySelector('textarea'), input);
    assert.equal(input.value, '未完成的中文草稿');
    assert.equal(document.activeElement, input);
    assert.deepEqual(animations[0].frames, [{ translate: '0px -300px' }, { translate: '0px 0px' }]);
    await act(async () => { fixture.host.querySelectorAll('button')[1].click(); });
    assert.equal(animations.length, 1, 'the keyboard must not start a competing placement animation');
    assert.equal(animations[0].cancelled, true);
  } finally { await fixture.close(); }
});

test('reading restoration follows the visible block when content above it changes height', () => {
  const scroll = document.createElement('main');
  scroll.innerHTML = '<div class="bn-block-outer" data-id="anchor">继续阅读</div>';
  scroll.scrollTop = 200;
  scroll.getBoundingClientRect = () => ({ top: 80 } as DOMRect);
  scroll.firstElementChild!.getBoundingClientRect = () => ({ top: 160 } as DOMRect);
  restorePagePosition(scroll, 200, { id: 'anchor', offset: 20 });
  assert.equal(scroll.scrollTop, 260, 'preserve the block offset instead of assuming the old absolute scrollTop');
  restorePagePosition(scroll, 75, { id: 'removed-block', offset: 20 });
  assert.equal(scroll.scrollTop, 75, 'a removed anchor falls back to saved scroll position');
});

test('one huge paragraph or table still yields editor initialization despite having few blocks', () => {
  const block = { content: 'short', props: {} } as Block;
  assert.equal(canMountEditorImmediately([block]), true);
  assert.equal(canMountEditorImmediately([{ ...block, content: 'x'.repeat(12_001) }]), false);
  assert.equal(canMountEditorImmediately([{ ...block, props: { rows: Array.from({ length: 100 }, () => ['a', 'b', 'c']) } }]), false);
});

const { AiThinkingActivity } = await import('../components/AiThinkingActivity');
const traceProps = {
  isStreaming: true, hasContent: false, activeToolName: null, receipts: [] as import('../types/workspace').ToolReceipt[], hasBoundPages: false,
  onOpenPage: () => {}, onUndoReceipt: () => {}, onConfirmTool: () => {}, section: 'trace' as const,
};
const receipt = (opId: string): import('../types/workspace').ToolReceipt => ({ opId, toolName: 'search_workspace', status: 'success', summary: '搜索完成' });
test('a task timeline opens while the task runs, folds when the answer starts, and a manual choice survives first text and completion', async () => {
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, traceProps));
  try {
    const trace = fixture.host.querySelector('[data-ai-trace]');
    assert.equal(fixture.host.querySelectorAll('[data-ai-step]').length, 0, 'a plain wait has no timeline (spec A)');
    const props = { ...traceProps, receipts: [receipt('a'), { ...receipt('b'), toolName: 'get_page', summary: '已读取「周会」' }] };
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, props)); });
    const toggle = fixture.host.querySelector<HTMLButtonElement>('[data-ai-trace] button')!;
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'real tool events open the timeline (spec C)');
    const panel = fixture.host.querySelector('.ai-flow-panel');
    assert.ok(fixture.host.querySelector('[data-ai-trace-details]'));
    assert.deepEqual([...fixture.host.querySelectorAll('[data-ai-step] .ai-flow-step-title')].map((n) => n.textContent), ['搜索工作区', '读取页面']);
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, { ...props, hasContent: true })); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'the first text folds the record into one line');
    assert.equal(fixture.host.querySelector('.ai-flow-panel'), panel, 'folding keeps the panel mounted (no remount, no replay)');
    assert.equal(fixture.host.querySelector('[data-ai-trace]'), trace);
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    const details = fixture.host.querySelector('[data-ai-trace-details]');
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, { ...props, hasContent: true, isStreaming: false, elapsedMs: 13200 })); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'the user opened it: completion does not fold it');
    assert.equal(fixture.host.querySelector('[data-ai-trace-details]'), details);
    assert.match(toggle.textContent || '', /已完成 · 13 秒/);
  } finally { await fixture.close(); }
});

test('a timeline the user folded during a task stays folded as more steps arrive', async () => {
  const props = { ...traceProps, receipts: [receipt('a')] };
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, props));
  try {
    const toggle = fixture.host.querySelector<HTMLButtonElement>('[data-ai-trace] button')!;
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    await act(async () => toggle.click());
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, { ...props, receipts: [receipt('a'), { ...receipt('c'), toolName: 'get_page' }] })); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    const panel = fixture.host.querySelector('.ai-flow-panel > div')!;
    assert.equal(panel.getAttribute('aria-hidden'), 'true', 'a folded timeline is hidden from assistive tech');
  } finally { await fixture.close(); }
});

test('plain replies keep the same status row through the first token and a fast finish', async () => {
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, traceProps));
  try {
    const row = fixture.host.querySelector('[data-ai-trace]');
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, hasContent: true })); });
    assert.equal(fixture.host.querySelector('[data-ai-trace]'), row);
    await act(async () => { fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, hasContent: true, isStreaming: false, elapsedMs: 600 })); });
    assert.equal(fixture.host.querySelector('[data-ai-trace]'), row);
    assert.match(row!.textContent!, /已完成/);
  } finally { await fixture.close(); }
});

const { ModelMenu } = await import('../components/ModelMenu');
test('model menu preserves composer focus, shows actual model logos through a gateway and offers only valid effort levels', async () => {
  const input = document.createElement('textarea'); document.body.append(input); input.focus();
  const anchor = document.createElement('button'); document.body.append(anchor);
  Object.defineProperty(anchor, 'getBoundingClientRect', { value: () => ({ top: 600, right: 360 }) });
  const provider: import('../types/workspace').ProviderMetadata = { id: 'openai_compatible', name: '个人平台', protocol: 'openai_compatible', configured: true, baseUrlDisplay: '', envVarHint: '', models: [{ id: 'openai_compatible:kimi-k3', providerId: 'openai_compatible', protocol: 'openai_compatible', modelName: 'kimi-k3', label: 'Kimi K3', capabilities: { streaming: true, tools: true, structuredOutput: true, vision: true, contextWindow: 100000 } }] };
  let picked = '';
  const fixture = await renderSheets(React.createElement(ModelMenu, { anchor, providers: [provider], value: provider.models[0].id, effort: 'high', onClose: () => {}, onModel: () => {}, onEffort: (value) => { picked = value; } }));
  try {
    assert.equal(document.activeElement, input);
    const menu = document.querySelector('[data-model-menu]')!;
    assert.equal(menu.querySelector('img')?.getAttribute('src'), '/model-icons/kimi.svg');
    const strength = Array.from(menu.querySelectorAll('button')).find((button) => button.textContent?.includes('思考强度'))!;
    await act(async () => strength.click());
    const options = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role=radio]'));
    assert.deepEqual(options.map((button) => button.getAttribute('aria-label')), ['自动', '低', '高', '最高']);
    await act(async () => options[3].click());
    assert.equal(picked, 'max');
    await act(async () => { Array.from(menu.querySelectorAll('button')).find((button) => button.textContent?.includes('所有模型'))!.click(); });
    assert.ok(menu.querySelector('input[type=search]'));
    assert.notEqual(document.activeElement?.tagName, 'INPUT', 'all-models search is focused only on user input');
  } finally { await fixture.close(); input.remove(); anchor.remove(); }
});

test('stream completion preserves code DOM, expansion and user wrap choice', async () => {
  // Bundle CSS as empty for a DOM lifecycle test; the production Vite build verifies its real styles.
  const { build } = await import('esbuild');
  const { mkdir, writeFile, unlink } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const directory = new URL('../../node_modules/.cache/mynotion-tests/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const target = new URL(`markdown-${process.pid}.mjs`, directory);
  const result = await build({ entryPoints: [fileURLToPath(new URL('../components/Markdown.tsx', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', loader: { '.css': 'empty' }, external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'lucide-react', 'motion/react'], mainFields: ['module', 'main'], logLevel: 'silent' });
  await writeFile(target, result.outputFiles[0].contents);
  const { StreamingMarkdown, Markdown } = await import(target.href);
  const text = '```ts\n' + Array.from({ length: 30 }, (_, i) => `const value${i} = ${i};`).join('\n') + '\n```';
  const fixture = await renderSheets(React.createElement(StreamingMarkdown, { text, streaming: true }));
  try {
    const pre = fixture.host.querySelector('pre')!;
    assert.ok(pre);
    assert.ok(!pre.className.includes('max-h-'));
    const wrap = fixture.host.querySelector<HTMLButtonElement>('[aria-label="自动换行"]')!;
    await act(async () => wrap.click());
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text, streaming: false })));
    assert.equal(fixture.host.querySelector('pre'), pre, 'finishing/highlighting does not remount a code card');
    assert.ok(!pre.className.includes('max-h-'), 'long code never auto-collapses on finish');
    assert.ok(pre.className.includes('whitespace-pre-wrap'), 'a manual wrap choice survives final rendering');
    const collapse = Array.from(fixture.host.querySelectorAll('button')).find((button) => button.textContent?.includes('收起代码'))!;
    await act(async () => collapse.click());
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: text + '\n\n完成', streaming: false })));
    assert.equal(fixture.host.querySelector('pre'), pre);
    assert.ok(pre.className.includes('max-h-'), 'manual collapse is retained on later updates');
    const uiJson = JSON.stringify({ v: 1, id: 'stream-plan', type: 'plan', title: '流式计划', items: [{ id: 't1', text: '读书' }] });
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: '```mynotion-ui\n{"v":', streaming: true })));
    assert.equal(fixture.host.querySelector('pre'), null, 'internal UI JSON never flashes as a code block');
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: '```mynotion-ui\n' + uiJson + '\n```', streaming: false })));
    const field = fixture.host.querySelector('input');
    assert.ok(field, 'the real Markdown renderer resolves the lazy UI component');
    assert.equal(fixture.host.textContent!.includes('"type"'), false);
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: '```mynotion-ui\n' + uiJson + '\n```\n\n完成', streaming: false })));
    assert.equal(fixture.host.querySelector('input'), field, 'later text preserves the same form DOM');
    const quoted = '中世纪的农民活在**“任务导向”和“深度时间”**里。';
    await act(async () => fixture.root.render(React.createElement(Markdown, { text: quoted })));
    assert.equal(fixture.host.querySelector('strong')?.textContent, '“任务导向”和“深度时间”', 'historical replies use CJK-compatible emphasis');
    assert.ok(!fixture.host.textContent!.includes('**'));
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: quoted, streaming: true })));
    const emphasis = fixture.host.querySelector('strong');
    assert.ok(emphasis);
    await act(async () => fixture.root.render(React.createElement(StreamingMarkdown, { text: quoted, streaming: false })));
    assert.equal(fixture.host.querySelector('strong'), emphasis, 'stream completion keeps formatted DOM in place');


  } finally { await fixture.close(); await unlink(target); }
});

const { ChatsView } = await import('../components/ChatsView');
test('background conversation activity follows each thread state across selection changes and terminal outcomes', async () => {
  const base: import('../types/workspace').ChatThread = { id: 'active-run', title: '后台对话', modelRef: 'fixture', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, state: 'streaming', pinned: false, draft: '', linkedPageId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const props = { threads: [base, { ...base, id: 'other-run', title: '另一对话', state: 'idle' as const }], agents: [], activeThreadId: 'active-run', onOpenThread: () => {}, onStartNewChat: () => {}, onOpenLinkedPage: () => {}, onRenameThread: () => {}, onTogglePinThread: () => {}, onDeleteThread: () => {}, onSaveAgent: async () => {}, onDeleteAgent: async () => {} };
  const fixture = await renderSheets(React.createElement(ChatsView, props));
  try {
    assert.equal(fixture.host.querySelectorAll('[data-ai-activity]').length, 1);
    const indicator = fixture.host.querySelector('[data-ai-activity]')!;
    assert.equal(indicator.textContent, '', 'the visible indicator contains no status words');
    assert.equal(indicator.children.length, 3);
    await act(async () => fixture.root.render(React.createElement(ChatsView, { ...props, activeThreadId: 'other-run' })));
    assert.equal(fixture.host.querySelector('[data-ai-activity]'), indicator, 'switching conversations preserves the running marker');
    for (const state of ['idle', 'error', 'interrupted'] as const) {
      await act(async () => fixture.root.render(React.createElement(ChatsView, { ...props, threads: [{ ...base, state }] })));
      assert.equal(fixture.host.querySelector('[data-ai-activity]'), null);
    }
    await act(async () => fixture.root.render(React.createElement(ChatsView, { ...props, threads: [base, { ...base, id: 'second-run' }] })));
    assert.equal(fixture.host.querySelectorAll('[data-ai-activity]').length, 2, 'parallel runs have independent markers');
  } finally { await fixture.close(); }
});

test('waiting status shows a real stage beside the animation, keeps the trace container, and stops on completion', async () => {
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, traceProps));
  try {
    const trace = fixture.host.querySelector('[data-ai-trace]');
    const indicator = fixture.host.querySelector('[data-ai-activity]')!;
    assert.ok(indicator);
    assert.equal(indicator.textContent, '');
    assert.equal(indicator.getAttribute('aria-label'), '已收到，马上开始');
    assert.equal(fixture.host.querySelector('[data-ai-progress-label]')?.textContent, '已收到，马上开始');
    assert.equal(fixture.host.querySelector('[data-ai-wait-detail]'), null, 'a quick wait is the mark, the stage and the time only');
    const mark = fixture.host.querySelector('.ai-flow-mark')!;
    assert.ok(mark.hasAttribute('data-live'));
    // A tool starts: the timeline shows it as the running step; the header names the stage.
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, activeToolName: 'get_page', progress: { phase: 'tools', since: new Date().toISOString() } })));
    assert.equal(fixture.host.querySelector('[data-ai-activity]'), indicator);
    assert.equal(indicator.getAttribute('aria-label'), '正在处理');
    const step = fixture.host.querySelector('[data-ai-step][data-state="active"]')!;
    assert.match(step.textContent || '', /读取页面/);
    // A lost connection says so, and only then.
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, connection: 'reconnecting' as const })));
    assert.equal(indicator.getAttribute('aria-label'), '正在恢复连接');
    assert.ok(fixture.host.querySelector('[data-ai-wait-detail]'));
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, hasContent: true, isStreaming: false, elapsedMs: 5000 })));
    assert.equal(fixture.host.querySelector('[data-ai-trace]'), trace);
    assert.equal(fixture.host.querySelector('[data-ai-activity]'), null);
    assert.equal(fixture.host.querySelector('.ai-flow-mark'), mark, 'the mark stays the same element and stops');
    assert.ok(mark.hasAttribute('data-still'));
  } finally { await fixture.close(); }
});

test('the waiting mark is the conversation\'s own AI avatar, unchanged, and failures and stops end the flow honestly', async () => {
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, { ...traceProps, avatarIcon: 'avatar:cat' }));
  try {
    const avatar = fixture.host.querySelector('.ai-flow-mark svg[data-avatar]')!;
    assert.equal(avatar.getAttribute('data-avatar'), 'cat');
    assert.equal(avatar.getAttribute('data-mood'), 'thinking');
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, avatarIcon: 'avatar:cat', hasContent: true })));
    assert.equal(fixture.host.querySelector('.ai-flow-mark svg[data-avatar]'), avatar, 'the avatar is not remounted when text starts');
    assert.equal(avatar.getAttribute('data-mood'), 'writing');
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, avatarIcon: 'avatar:cat', isStreaming: false, hasContent: true, outcome: 'error' as const, elapsedMs: 4000 })));
    assert.match(fixture.host.querySelector('[data-ai-trace] button')!.textContent || '', /未完成 · 4 秒/);
    await act(async () => fixture.root.render(React.createElement(AiThinkingActivity, { ...traceProps, avatarIcon: 'avatar:cat', isStreaming: false, hasContent: true, outcome: 'interrupted' as const, elapsedMs: 2000 })));
    assert.match(fixture.host.querySelector('[data-ai-trace] button')!.textContent || '', /已停止 · 2 秒/);
    assert.equal(fixture.host.querySelector('[data-ai-activity]'), null, 'no endless loading after a failure');
  } finally { await fixture.close(); }
});

test('elapsed time is real, starts after one second and does not re-render the whole flow', async () => {
  const startedAt = new Date(Date.now() - 5400).toISOString();
  const fixture = await renderSheets(React.createElement(AiThinkingActivity, { ...traceProps, runStartedAt: startedAt }));
  try {
    assert.equal(fixture.host.querySelector('[data-ai-elapsed]')?.textContent, '5s');
    const label = fixture.host.querySelector('[data-ai-progress-label]');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
    assert.equal(fixture.host.querySelector('[data-ai-elapsed]')?.textContent, '6s', 'the ticker advances on its own');
    assert.equal(fixture.host.querySelector('[data-ai-progress-label]'), label, 'the stage label is not re-created by the clock');
  } finally { await fixture.close(); }
  const fresh = await renderSheets(React.createElement(AiThinkingActivity, { ...traceProps, runStartedAt: new Date().toISOString() }));
  try { assert.equal(fresh.host.querySelector('[data-ai-elapsed]')?.textContent, '', 'no "0s" flash'); } finally { await fresh.close(); }
});

const { ResponsiveTable } = await import('../components/ResponsiveTable');
const { default: GeneratedUi } = await import('../components/GeneratedUi');
const { UiMessageContext } = await import('./generatedUiContext');
const { offlineStore } = await import('./offlineStore');
const { api } = await import('./api');
test('table pagination bounds live DOM rows, keeps the selected page and copies all source rows', async () => {
  let copied = '';
  const original = navigator.clipboard.writeText;
  navigator.clipboard.writeText = async text => { copied = text; };
  const table = (count: number) => React.createElement(ResponsiveTable, { children: [React.createElement('thead', { key: 'h' }, React.createElement('tr', null, React.createElement('th', null, '编号'))), React.createElement('tbody', { key: 'b' }, Array.from({ length: count }, (_, i) => React.createElement('tr', { key: i }, React.createElement('td', null, '行' + i))))] });
  const fixture = await renderSheets(table(25));
  try {
    assert.equal(fixture.host.querySelectorAll('tbody tr').length, 10);
    await act(async () => fixture.host.querySelector<HTMLButtonElement>('[aria-label="表格下一页"]')!.click());
    assert.equal(fixture.host.querySelector('tbody td')!.textContent, '行10');
    const scroll = fixture.host.querySelector('.notion-table-scroll');
    await act(async () => fixture.root.render(table(26)));
    assert.equal(fixture.host.querySelector('.notion-table-scroll'), scroll);
    assert.equal(fixture.host.querySelector('tbody td')!.textContent, '行10');
    await act(async () => fixture.host.querySelector<HTMLButtonElement>('[aria-label="复制完整表格"]')!.click());
    assert.equal(copied.split('\n').length, 27); assert.ok(copied.includes('行25'));
    await act(async () => fixture.host.querySelector<HTMLButtonElement>('[aria-label="表格下一页"]')!.click());
    assert.equal(fixture.host.querySelectorAll('tbody tr').length, 6);
  } finally { navigator.clipboard.writeText = original; await fixture.close(); }
});

test('UI plans restore local edits/removals, keep input identity, and save only once on explicit click', async () => {
  const raw = JSON.stringify({ v: 1, id: 'reading', title: '阅读安排', type: 'plan', items: [{ id: 't1', text: '第一章' }, { id: 't2', text: '第二章' }] });
  const oldRead = offlineStore.read, oldWrite = offlineStore.write, oldRemove = offlineStore.remove, oldApply = api.applyUiAction;
  let cache: unknown = { items: [{ id: 't2', text: '本机修改' }], pageIds: [], parentId: '' };
  let calls = 0, request: any, received: any;
  offlineStore.read = async <T,>() => cache as T;
  offlineStore.write = async (_key, value) => { cache = structuredClone(value); return _key; };
  offlineStore.remove = async () => { cache = undefined; };
  const receipt = { opId: 'ui-save', uiCardId: 'reading', toolName: 'create_page', summary: '已保存', status: 'success' as const, pageId: 'saved', reversible: true };
  api.applyUiAction = async payload => { calls++; request = payload; return { receipt }; };
  const host = { messageId: 'message', streaming: true, pages: [], receipts: [] as import('../types/workspace').ToolReceipt[], onReceipt: (r: unknown) => { received = r; }, onOpenPage() {} };
  const view = () => React.createElement(UiMessageContext.Provider, { value: { ...host } }, React.createElement(GeneratedUi, { raw }));
  const fixture = await renderSheets(view());
  try {
    let input = fixture.host.querySelector<HTMLInputElement>('input:not([type=date])')!;
    assert.equal(input.value, '本机修改'); assert.equal(fixture.host.querySelectorAll('input[type=date]').length, 1, 'removed tasks do not reappear after hydration');
    assert.equal(input.disabled, true, 'no early save while the rest of the reply streams');
    host.streaming = false;
    await act(async () => fixture.root.render(view()));
    assert.equal(fixture.host.querySelector('input'), input); assert.equal(input.disabled, false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(input, '继续改成第三章');
      input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
    });
    assert.equal(calls, 0, 'typing never sends a request');
    await act(async () => { const save = Array.from(fixture.host.querySelectorAll('button')).find(b => b.textContent === '保存为笔记')!; save.click(); save.click(); });
    assert.equal(calls, 1); assert.equal(request.items[0].text, '继续改成第三章'); assert.equal(received, receipt);
    host.receipts = [receipt]; await act(async () => fixture.root.render(view()));
    assert.ok(fixture.host.textContent!.includes('已保存')); assert.ok(fixture.host.textContent!.includes('撤销'));
    assert.equal(cache, undefined);
  } finally { await fixture.close(); offlineStore.read = oldRead; offlineStore.write = oldWrite; offlineStore.remove = oldRemove; api.applyUiAction = oldApply; }
});

test('leaving an unsaved UI plan flushes edits locally without any API write', async () => {
  const oldRead = offlineStore.read, oldWrite = offlineStore.write;
  const writes: { key: string; value: any }[] = [];
  offlineStore.read = async () => undefined;
  offlineStore.write = async (key, value) => { writes.push({ key, value }); return key; };
  const raw = JSON.stringify({ v: 1, id: 'draft', title: '草稿', type: 'plan', items: [{ id: 'a', text: '任务甲' }, { id: 'b', text: '任务乙' }] });
  const fixture = await renderSheets(React.createElement(UiMessageContext.Provider, { value: { messageId: 'local-message', streaming: false, pages: [], receipts: [], onReceipt() { assert.fail('unsaved plan must not save'); }, onOpenPage() {} } }, React.createElement(GeneratedUi, { raw })));
  try {
    await act(async () => fixture.host.querySelector<HTMLButtonElement>('[aria-label="移除任务 1"]')!.click());
    await fixture.close();
    assert.equal(writes.length, 1); assert.equal(writes[0].key, 'ui-draft:local-message:draft');
    assert.deepEqual(writes[0].value.items.map((i: any) => i.id), ['b']);
  } finally { offlineStore.read = oldRead; offlineStore.write = oldWrite; }
});

test('P33 activity markers follow arbitrary conversation states and selection changes without changing message text', async () => {
  const { fc, options } = await import('../../tests/property');
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('streaming', 'idle', 'error', 'interrupted'), { minLength: 1, maxLength: 8 }), async states => {
    const base: import('../types/workspace').ChatThread = { id: 't', title: '对话', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] }, state: 'idle', pinned: false, draft: '', linkedPageId: null, createdAt: '2026-12-06', updatedAt: '2026-12-06' };
    const props = { threads: states.map((state, i) => ({ ...base, id: 't' + i, state })), agents: [], activeThreadId: 't0', onOpenThread() {}, onStartNewChat() {}, onOpenLinkedPage() {}, onRenameThread() {}, onTogglePinThread() {}, onDeleteThread() {}, onSaveAgent: async () => {}, onDeleteAgent: async () => {} };
    const fixture = await renderSheets(React.createElement(ChatsView, props));
    try { assert.equal(fixture.host.querySelectorAll('[data-ai-activity]').length, states.filter(s => s === 'streaming').length);
      await act(async () => fixture.root.render(React.createElement(ChatsView, { ...props, activeThreadId: 't' + (states.length - 1) })));
      assert.equal(fixture.host.querySelectorAll('[data-ai-activity]').length, states.filter(s => s === 'streaming').length);
      fixture.host.querySelectorAll('[data-ai-activity]').forEach(n => assert.equal(n.textContent, ''));
    } finally { await fixture.close(); }
  }), { ...options, numRuns: Math.min(options.numRuns, 30) });
});

test('AiChatPanel defaults to the bottom on thread entry and shows a persistent scroll-to-bottom button when scrolled up', async () => {
  const { register } = await import('node:module');
  register(
    `data:text/javascript,${encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }',
    )}`,
  );
  const { AiChatPanel } = await import('../components/AiChatPanel');
  const { threadCache } = await import('./workspaceCache');
  const oldFetchFresh = threadCache.fetchFresh.bind(threadCache);
  const oldTouchRecent = api.touchRecent;
  const oldRead = offlineStore.read;
  const oldWrite = offlineStore.write;
  const oldRemove = offlineStore.remove;

  const makeThread = (id: string, text: string): import('../types/workspace').ChatThreadWithMessages => ({
    id,
    title: '长对话',
    modelRef: '',
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
    state: 'idle',
    pinned: false,
    draft: '',
    linkedPageId: null,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    latestRun: null,
    messages: [
      { id: `${id}-u1`, threadId: id, role: 'user', content: '问题 ' + text, status: 'complete', createdAt: '2026-12-06T00:00:00.000Z' },
      { id: `${id}-a1`, threadId: id, role: 'assistant', content: '回答 ' + text, status: 'complete', createdAt: '2026-12-06T00:00:01.000Z' },
    ],
  });

  const t1 = makeThread('scroll-thread-1', '第一段长内容');
  const t2 = makeThread('scroll-thread-2', '第二段长内容');
  threadCache.replaceExact(t1);
  threadCache.replaceExact(t2);
  threadCache.fetchFresh = async (id: string) => (id === t2.id ? t2 : t1);
  api.touchRecent = async () => ({ recent: [] });
  offlineStore.read = async () => undefined;
  offlineStore.write = async (k) => k;
  offlineStore.remove = async () => {};

  const scrollHeightDesc = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'scrollHeight');
  const clientHeightDesc = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, 'clientHeight');
  Object.defineProperty(dom.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() { return this.tagName === 'MAIN' ? 2400 : 100; },
  });
  Object.defineProperty(dom.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return this.tagName === 'MAIN' ? 600 : 100; },
  });

  const baseProps = {
    threadId: t1.id as string | null,
    initialScope: { mode: 'workspace' as const, pageIds: [] as string[] },
    initialAgentId: 'agent-personal',
    defaultModelRef: '',
    pages: [],
    agents: [{ id: 'agent-personal', name: '个人助手', description: '', icon: 'sparkles', instructions: '', defaultScope: 'workspace' as const, isDefault: true, createdAt: '2026-12-06' }],
    providers: [],
    onClose() {},
    onOpenHistory() {},
    onOpenPage() {},
    onNewChat() {},
    onThreadChanged() {},
    onWorkspaceMutated() {},
    onNotify() {},
  };

  const fixture = await renderSheets(React.createElement(AiChatPanel, baseProps));
  try {
    const main = fixture.host.querySelector<HTMLElement>('main')!;
    // 1. Entering an existing thread defaults to the bottom, and the button is hidden at the bottom.
    assert.equal(main.scrollTop, 2400);
    assert.equal(fixture.host.querySelector('[data-scroll-to-bottom]'), null);

    // 2. Scrolling up to a non-bottom position reveals the persistent scroll-to-bottom button.
    await act(async () => {
      main.dispatchEvent(new dom.Event('wheel', { bubbles: true }) as unknown as Event);
      main.scrollTop = 300;
      main.dispatchEvent(new dom.Event('scroll', { bubbles: true }) as unknown as Event);
    });
    const btn = fixture.host.querySelector<HTMLButtonElement>('[data-scroll-to-bottom]');
    assert.ok(btn, 'scroll-to-bottom button should be visible when scrolled away from bottom');
    assert.equal(btn!.getAttribute('aria-label'), '回到底部');

    // 3. Clicking the button scrolls directly back to the bottom and hides the button.
    let scrolledToTop: number | null = null;
    main.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
      const targetTop = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? 0);
      scrolledToTop = targetTop;
      main.scrollTop = targetTop;
    }) as HTMLElement['scrollTo'];
    await act(async () => {
      btn!.click();
      main.dispatchEvent(new dom.Event('scroll', { bubbles: true }) as unknown as Event);
    });
    assert.equal(scrolledToTop, 2400);
    assert.equal(main.scrollTop, 2400);
    assert.equal(fixture.host.querySelector('[data-scroll-to-bottom]'), null);

    // 4. Switching to another thread also defaults to the bottom even if previously scrolled up.
    await act(async () => {
      main.scrollTop = 100;
      main.dispatchEvent(new dom.Event('scroll', { bubbles: true }) as unknown as Event);
    });
    assert.ok(fixture.host.querySelector('[data-scroll-to-bottom]'));
    await act(async () => {
      fixture.root.render(React.createElement(AiChatPanel, { ...baseProps, threadId: t2.id }));
      await nextFrame();
    });
    assert.equal(main.scrollTop, 2400);
    assert.equal(fixture.host.querySelector('[data-scroll-to-bottom]'), null);
  } finally {
    if (scrollHeightDesc) Object.defineProperty(dom.HTMLElement.prototype, 'scrollHeight', scrollHeightDesc);
    if (clientHeightDesc) Object.defineProperty(dom.HTMLElement.prototype, 'clientHeight', clientHeightDesc);
    threadCache.fetchFresh = oldFetchFresh;
    api.touchRecent = oldTouchRecent;
    offlineStore.read = oldRead;
    offlineStore.write = oldWrite;
    offlineStore.remove = oldRemove;
    await fixture.close();
  }
});

test('subscribeRunEvents pauses cleanly when switching apps and resumes without error on foreground return', async () => {
  const { api, subscribeRunEvents } = await import('./api');
  const oldGetRun = api.getRun;
  const oldEventSource = (globalThis as Record<string, unknown>).EventSource;
  const oldVisDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  let visibility: DocumentVisibilityState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  });

  const sockets: MockEventSource[] = [];
  class MockEventSource {
    static OPEN = 1;
    static CLOSED = 2;
    readyState = 1;
    url: string;
    onopen: (() => void) | null = null;
    onmessage: ((evt: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    listeners = new Map<string, (() => void)[]>();
    closed = false;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    addEventListener(name: string, fn: () => void) {
      const list = this.listeners.get(name) || [];
      list.push(fn);
      this.listeners.set(name, list);
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }
  (globalThis as Record<string, unknown>).EventSource = MockEventSource;

  let currentRunState: 'running' | 'completed' = 'running';
  let currentRunText = '第一段';
  let currentRunSeq = 5;
  api.getRun = async (runId: string) => ({
    run: {
      runId,
      requestId: 'req-bg-1',
      threadId: 'thr-bg-1',
      userMessageId: 'u-1',
      assistantMessageId: 'a-1',
      modelRef: 'test/m',
      state: currentRunState,
      seq: currentRunSeq,
      text: currentRunText,
      receipts: [],
      startedAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:05.000Z',
    },
  });

  const received: import('../types/workspace').AgentRunEvent[] = [];
  const errors: Error[] = [];
  const unsubscribe = subscribeRunEvents(
    'run-bg-1',
    0,
    (ev) => received.push(ev),
    (err) => errors.push(err),
  );

  try {
    assert.equal(sockets.length, 1);
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: 'delta',
        seq: 1,
        runId: 'run-bg-1',
        threadId: 'thr-bg-1',
        messageId: 'a-1',
        delta: '第一',
        timestamp: '2026-12-06T00:00:01.000Z',
      }),
    });

    // User switches to another app: socket closes silently with zero error banners.
    visibility = 'hidden';
    document.dispatchEvent(new dom.Event('visibilitychange') as unknown as Event);
    assert.equal(sockets[0].closed, true);
    assert.equal(errors.length, 0);

    // Meanwhile the server keeps generating in the background.
    currentRunText = '第一段，后台继续生成的第二段';
    currentRunSeq = 12;

    // User switches back after < 1 second: immediately probes snapshot & opens fresh SSE from seq 12.
    visibility = 'visible';
    document.dispatchEvent(new dom.Event('visibilitychange') as unknown as Event);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 0);
    assert.equal(received.at(-1)?.type, 'snapshot');
    assert.equal(received.at(-1)?.run?.text, '第一段，后台继续生成的第二段');
    assert.equal(sockets.length, 2);
    assert.ok(sockets[1].url.includes('afterSeq=12'), `expected afterSeq=12, got ${sockets[1].url}`);

    // User switches away again and the run completes while backgrounded.
    visibility = 'hidden';
    document.dispatchEvent(new dom.Event('visibilitychange') as unknown as Event);
    currentRunState = 'completed';
    currentRunText = '完整回答';
    currentRunSeq = 20;

    visibility = 'visible';
    document.dispatchEvent(new dom.Event('visibilitychange') as unknown as Event);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 0);
    assert.equal(received.at(-1)?.run?.state, 'completed');
    assert.equal(received.at(-1)?.run?.text, '完整回答');
    assert.equal(sockets.length, 2, 'should not reopen SSE once server run completed');
  } finally {
    unsubscribe();
    api.getRun = oldGetRun;
    if (oldEventSource === undefined) delete (globalThis as Record<string, unknown>).EventSource;
    else (globalThis as Record<string, unknown>).EventSource = oldEventSource;
    if (oldVisDesc) Object.defineProperty(document, 'visibilityState', oldVisDesc);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
  }
});

