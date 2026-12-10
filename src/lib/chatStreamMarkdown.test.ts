/**
 * iPhone review: streaming Markdown must never show markers that the stabilizer itself invented,
 * nor a raw/clickable half link. Pure functions + react-markdown static render (same plugin set as
 * MarkdownFragment's "plain" tier). Fully modelled in Node; no layout involved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';

const SRC = '..';
const { stabilizeStreamingMarkdown } = await import(`${SRC}/lib/markdownEnhance`);
const html = (md: string) => renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkCjkFriendly] }, md));
const visibleText = (md: string) => html(md).replace(/<[^>]+>/g, '');

test('a literal "a ** b" in the streaming tail does not grow a trailing "**"', () => {
  const tail = '第二段 a ** b 运算';
  assert.equal(visibleText(stabilizeStreamingMarkdown(tail)).trim(), tail);
});

test('"***重点" streams as bold-italic, not as a raw leading "*"', () => {
  assert.doesNotMatch(visibleText(stabilizeStreamingMarkdown('***重点')), /\*/);
});

test('an unfinished single-star italic does not show a raw "*"', () => {
  assert.doesNotMatch(visibleText(stabilizeStreamingMarkdown('这是 *斜体')), /\*/);
});

test('a half-received link is neither raw "[..](" nor a clickable truncated URL', () => {
  const out = html(stabilizeStreamingMarkdown('详见 [文档](https://exa'));
  assert.doesNotMatch(out, /href="https:\/\/exa"/, 'truncated URL must not become a tappable link');
  assert.doesNotMatch(out.replace(/<[^>]+>/g, ''), /\]\(/);
});

test('guard: completed CJK bold and list bold render without markers', () => {
  assert.doesNotMatch(visibleText(stabilizeStreamingMarkdown('**“引用”**后面')), /\*/);
  assert.doesNotMatch(visibleText(stabilizeStreamingMarkdown('- **步骤一**：打开\n- **步骤二')), /\*/);
  assert.equal(stabilizeStreamingMarkdown('`code'), '`code`');
});

test('literal "a ** b", bullets and held openers stay exactly as typed', () => {
  assert.equal(stabilizeStreamingMarkdown('a ** b'), 'a ** b');
  assert.equal(stabilizeStreamingMarkdown('* 条目\n* 条目二'), '* 条目\n* 条目二');
  assert.equal(stabilizeStreamingMarkdown('中*'), '中');
  assert.equal(stabilizeStreamingMarkdown('中**'), '中');
  assert.equal(stabilizeStreamingMarkdown('**粗体*'), '**粗体**');
});

test('closers go in reverse order and before trailing whitespace', () => {
  assert.equal(stabilizeStreamingMarkdown('***重点'), '***重点***');
  assert.equal(stabilizeStreamingMarkdown('**粗 *斜体'), '**粗 *斜体***');
  assert.equal(stabilizeStreamingMarkdown('**粗体 \n'), '**粗体**');
  assert.equal(stabilizeStreamingMarkdown('这是 *斜体'), '这是 *斜体*');
  assert.equal(stabilizeStreamingMarkdown('详见 [文档](https://exa'), '详见 文档');
  assert.equal(stabilizeStreamingMarkdown('看图 ![图](https://exa'), '看图 ');
});

test('at every streaming prefix of a finished reply no marker the model did not type is visible', () => {
  const reply = '先说结论：**这是重点**，其次 *强调一下* 和 ***二者兼有***。\n\n详见 [官方文档](https://example.com/docs) 与 `inline code`。\n\n- **步骤一**：打开设置\n- ~~旧做法~~ 新做法';
  for (let end = 1; end <= reply.length; end++) {
    const shown = visibleText(stabilizeStreamingMarkdown(reply.slice(0, end)));
    assert.doesNotMatch(shown, /\*/, `stray "*" at prefix ${end}: ${JSON.stringify(reply.slice(0, end))}`);
    assert.doesNotMatch(shown, /\]\(/, `raw link syntax at prefix ${end}`);
    const hrefs = [...html(stabilizeStreamingMarkdown(reply.slice(0, end))).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    for (const href of hrefs) assert.equal(href, 'https://example.com/docs', `truncated URL became a link at prefix ${end}`);
  }
  assert.equal(stabilizeStreamingMarkdown(reply), reply, 'a finished reply is returned unchanged');
});

test('inline math is opaque to the stabilizer: a "*" inside $…$ never gains a closing star (review R2-4b)', () => {
  for (const text of ['令 $x^*$ 为最优解，继续推导', '卷积 $f*g$ 的性质如下', '共轭 $A^*$', '这里 $a*b$', '块内 $$x^*$$ 公式']) {
    assert.equal(stabilizeStreamingMarkdown(text), text, text);
  }
  // A formula still arriving holds back emphasis handling after it, and emphasis before it still closes.
  assert.equal(stabilizeStreamingMarkdown('**重点** 令 $x^*'), '**重点** 令 $x^*');
  assert.equal(stabilizeStreamingMarkdown('**重点 $x$ 继续'), '**重点 $x$ 继续**');
});
