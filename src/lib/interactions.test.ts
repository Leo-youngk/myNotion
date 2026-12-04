import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import type { Block } from '../types/workspace';

const dom = new Window({ url: 'https://mynotion.test' });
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
