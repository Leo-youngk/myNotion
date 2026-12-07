import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PageIcon } from '../components/PageIcon';
import { PAGE_SYMBOL_ARTWORK, type SymbolSvgNode } from './pageSymbolArtwork';
import { PAGE_SYMBOLS, formatPageSymbol, parsePageSymbol } from './pageSymbols';
test('every selectable vector icon round-trips and renders as a labeled local SVG', () => {
  assert.equal(PAGE_SYMBOLS.length, 36);
  assert.deepEqual(Object.keys(PAGE_SYMBOL_ARTWORK).sort(), PAGE_SYMBOLS.map((i) => i.id).sort());
  for (const symbol of PAGE_SYMBOLS) {
    const value = formatPageSymbol(symbol.id);
    assert.equal(parsePageSymbol(value)?.id, symbol.id);
    const html = renderToStaticMarkup(createElement(PageIcon, { icon: value }));
    assert.ok(html.includes('<svg')); assert.ok(html.includes(`aria-label="${symbol.name}图标"`)); assert.ok(!html.includes('symbol:'));
  }
});
test('legacy emoji survives and invalid icon tokens cannot inject markup or leak identifiers', () => {
  const legacy = renderToStaticMarkup(createElement(PageIcon, { icon: '📚' }));
  assert.ok(legacy.includes('📚')); assert.ok(!legacy.includes('<svg'));
  for (const icon of ['symbol:unknown', 'symbol:planet:extra']) {
    const html = renderToStaticMarkup(createElement(PageIcon, { icon }));
    assert.ok(html.includes('<svg')); assert.ok(!html.includes('symbol:'));
  }
  assert.ok(!renderToStaticMarkup(createElement(PageIcon, { icon: '<script>alert(1)</script>' })).includes('<script>'));
  const tags = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'g']);
  const visit = (node: SymbolSvgNode) => { assert.ok(tags.has(node.tag)); for (const [k, v] of Object.entries(node.attrs)) { assert.ok(!/^on|href|style/i.test(k)); assert.ok(!/https?:|javascript:|url\(/i.test(v)); } node.children?.forEach(visit); };
  Object.values(PAGE_SYMBOL_ARTWORK).flat().forEach(visit);
});

test('identifier variants and arbitrary labels never become visible icon text', () => {
  for (const icon of [' SYMBOL:SUN-HORIZON ', 'symbol : ghost', 'sun-horizon']) {
    const html = renderToStaticMarkup(createElement(PageIcon,{icon}));
    assert.ok(html.includes('<svg'));
    assert.ok(!html.includes('symbol:') && !html.includes('sun-horizon'));
  }
  for (const icon of ['Symbol:obsolete',' symbol:unknown ','sunxxx','a long label','avatar:unknown','<script>oops</script>']) {
    const html=renderToStaticMarkup(createElement(PageIcon,{icon}));
    assert.ok(html.includes('<svg'),`${icon}: fallback SVG`);
    assert.ok(!html.includes('sunxxx') && !html.includes('obsolete') && !html.includes('avatar:'));
  }
  for (const icon of ['🌅','🇨🇳','👩🏽‍💻','1️⃣','💡','A']) {
    const html=renderToStaticMarkup(createElement(PageIcon,{icon}));
    assert.ok(html.includes(icon));
    assert.ok(html.includes('overflow-hidden'));
  }
});
