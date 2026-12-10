// Shared happy-dom bootstrap for the consistency review tests (mirrors src/lib/interactions.test.ts).
// Import this module FIRST (before React / BlockNote / project components).
import { register } from 'node:module';
import { Window } from 'happy-dom';

register(
  `data:text/javascript,${encodeURIComponent(
    'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }',
  )}`,
);

export const dom = new Window({ url: 'https://mynotion.test', width: 390, height: 844 });
dom.document.write('<!DOCTYPE html><html><head></head><body></body></html>');
const keys = [
  'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'SVGElement', 'MutationObserver', 'ResizeObserver',
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'DOMParser', 'Range', 'getSelection', 'DocumentFragment',
  'HTMLDivElement', 'HTMLSpanElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLAnchorElement',
  'HTMLImageElement', 'ShadowRoot', 'matchMedia', 'sessionStorage', 'localStorage', 'CSS', 'IntersectionObserver',
  'CompositionEvent', 'customElements', 'DOMRect', 'DOMRectReadOnly', 'NodeFilter', 'XMLSerializer', 'FileReader', 'innerWidth', 'innerHeight', 'location', 'history',
];
for (const key of keys) {
  const value = key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key];
  if (value === undefined) continue;
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && /^[a-z]/.test(key) ? (value as (...a: unknown[]) => unknown).bind(dom) : value,
    configurable: true, writable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
delete (dom.Element.prototype as unknown as { animate?: unknown }).animate;
Object.defineProperty(dom.HTMLElement.prototype, 'getClientRects', { value() { return []; }, configurable: true });

export const nextFrame = () => new Promise<void>((resolve) => dom.requestAnimationFrame(() => resolve()));
export const sleep = (ms: number) => new Promise<void>((resolve) => dom.setTimeout(resolve, ms));
