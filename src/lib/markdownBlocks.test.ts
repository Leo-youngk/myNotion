import test from 'node:test';
import assert from 'node:assert/strict';
import { splitMarkdownBlocks } from './markdownBlocks';
import { cloneBlocksWithFreshIds } from './workspaceLogic';

test('splitMarkdownBlocks splits paragraphs at blank lines', () => {
  assert.deepEqual(splitMarkdownBlocks('第一段\n续行\n\n第二段\n\n\n- a\n- b'), ['第一段\n续行', '第二段', '- a\n- b']);
});

test('splitMarkdownBlocks keeps fenced code (with blank lines) in one block', () => {
  const md = '前言\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾';
  assert.deepEqual(splitMarkdownBlocks(md), ['前言', '```ts\nconst a = 1;\n\nconst b = 2;\n```', '结尾']);
});

test('splitMarkdownBlocks treats an unterminated fence (mid-stream) as one growing block', () => {
  assert.deepEqual(splitMarkdownBlocks('a\n\n~~~\nx\n\ny'), ['a', '~~~\nx\n\ny']);
});

test('splitMarkdownBlocks returns no blocks for empty input', () => {
  assert.deepEqual(splitMarkdownBlocks(''), []);
  assert.deepEqual(splitMarkdownBlocks('\n\n'), []);
});

test('cloneBlocksWithFreshIds renames ids and keeps nesting intact', () => {
  let n = 0;
  const out = cloneBlocksWithFreshIds(
    [
      { id: 'p', parentBlockId: null, type: 'paragraph' },
      { id: 'c', parentBlockId: 'p', type: 'paragraph' },
      { parentBlockId: 'missing', type: 'paragraph' },
    ],
    () => `n${++n}`
  );
  assert.equal(out[0].id !== 'p', true);
  assert.equal(out[1].parentBlockId, out[0].id);
  assert.equal(out[2].parentBlockId, null);
  assert.equal(new Set(out.map((b) => b.id)).size, 3);
});
