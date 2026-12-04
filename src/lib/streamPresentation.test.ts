import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamTextPresenter } from './streamPresentation';
import { StreamingMarkdownBlocks, splitMarkdownBlocks } from './markdownBlocks';

test('bursty output starts immediately, advances every frame and catches up within 100ms', () => {
  const stream = new StreamTextPresenter();
  const source = '这是一段连续的回复。'.repeat(1000);
  stream.update(source, true, 0);
  assert.ok(stream.text.length > 0 && stream.text.length < source.length);
  let previous = stream.text;
  for (const now of [16, 32, 48, 64, 80, 96]) {
    stream.advance(now);
    assert.ok(stream.text.startsWith(previous) && stream.text.length > previous.length);
    assert.ok(source.startsWith(stream.text));
    previous = stream.text;
  }
  stream.advance(100);
  assert.equal(stream.text, source);
  assert.equal(stream.pending, false);
});

test('finishing drains its short buffer without losing data; history, replacements and visibility snaps are immediate', () => {
  const history = new StreamTextPresenter('历史消息');
  assert.equal(history.text, '历史消息');
  history.update('替换后的历史', false, 0);
  assert.equal(history.text, '替换后的历史');
  const stream = new StreamTextPresenter();
  const source = '新的回复'.repeat(400);
  stream.update(source, true, 0);
  stream.update(source + '结束', false, 10);
  assert.ok(stream.pending);
  stream.advance(110);
  assert.equal(stream.text, source + '结束');
  stream.update('重连快照', false, 120);
  assert.equal(stream.text, '重连快照');
  stream.update('重连快照' + source, true, 130);
  stream.update('重连快照' + source, true, 131, true);
  assert.equal(stream.pending, false);
});

test('new chunks cannot delay earlier chunks, and interpolation keeps grapheme boundaries', () => {
  const stream = new StreamTextPresenter();
  const first = '👩🏽‍💻你好é'.repeat(80);
  const boundaries = new Set([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(first)].map((p) => p.index + p.segment.length));
  stream.update(first, true, 0);
  for (let now = 16; now <= 96; now += 16) { stream.advance(now); assert.ok(boundaries.has(stream.text.length)); }
  stream.update(first + '后来的一大段'.repeat(1000), true, 99);
  stream.advance(100);
  assert.ok(stream.text.length >= first.length);
  stream.advance(199);
  assert.equal(stream.pending, false);
});

test('incremental Markdown agrees with full parsing at every character, including partial fences, math and reconnects', () => {
  const cases = [
    '开头\n\n段落 **强调**\n\n最后一段',
    '前面\n\n```ts\nconst n = 1;\n\nconsole.log(n)\n```\n\n结尾',
    '~~~md\n```js\n\nnot a boundary\n```\n~~~\n\nnext',
    '$$\nx + y\n\nz\n$$\n\n接着 $x$ 的段落',
    '\n\n  \n\n标题\n\n\n末尾\n\n',
    'a\r\n\r\nb\r\n\r\n```js\r\n\r\nx\r\n```\r\n\r\nz',
  ];
  for (const source of cases) {
    const blocks = new StreamingMarkdownBlocks();
    for (let i = 0; i <= source.length; i++) assert.deepEqual(blocks.update(source.slice(0, i)), splitMarkdownBlocks(source.slice(0, i)), `prefix ${i}: ${JSON.stringify(source)}`);
    assert.deepEqual(blocks.update('替换\n\n新内容'), splitMarkdownBlocks('替换\n\n新内容'));
  }
});
