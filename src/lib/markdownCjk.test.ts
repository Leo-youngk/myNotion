import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import { stabilizeStreamingMarkdown } from './markdownEnhance';
const render = (text: string) => renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkCjkFriendly, remarkMath] }, text));

test('the reported Chinese quote case and punctuation-adjacent emphasis render as formatting', () => {
  const screenshot = '在时钟普及之前，中世纪的农民活在**“任务导向”和“深度时间”**里：奶牛该挤奶了就去挤。';
  assert.equal(render(screenshot), '<p>在时钟普及之前，中世纪的农民活在<strong>“任务导向”和“深度时间”</strong>里：奶牛该挤奶了就去挤。</p>');
  for (const quote of ['“时间”', '「时间」', '（时间）', '时间。', '《时间》']) assert.equal(render('中**' + quote + '**文'), '<p>中<strong>' + quote + '</strong>文</p>');
  assert.equal(render('中*“时间”*文'), '<p>中<em>“时间”</em>文</p>');
  assert.ok(render('中**“[资料](https://example.com)和 `a * b`”**文').includes('<strong>“<a href="https://example.com">资料</a>和 <code>a * b</code>”</strong>'));
});
test('code, escaped literal asterisks, lists and mathematical content retain their meaning', () => {
  assert.equal(render('`a ** b`'), '<p><code>a ** b</code></p>');
  assert.equal(render('```python\na ** b\n```'), '<pre><code class="language-python">a ** b\n</code></pre>');
  assert.equal(render('\\*\\*“原样显示”\\*\\*'), '<p>**“原样显示”**</p>');
  assert.equal(render('2 * 3 = 6'), '<p>2 * 3 = 6</p>');
  assert.equal(render('* 任务甲\n* 任务乙'), '<ul>\n<li>任务甲</li>\n<li>任务乙</li>\n</ul>');
  assert.ok(render('$a * b$').includes('a * b'));
});
test('streaming holds bare openers and repairs a half closing marker without flashing an asterisk', () => {
  for (const [source, expected] of [['中*', '<p>中</p>'], ['中**', '<p>中</p>'], ['中**“任务', '<p>中<strong>“任务</strong></p>'], ['中**“任务”*', '<p>中<strong>“任务”</strong></p>'], ['中**“任务”**', '<p>中<strong>“任务”</strong></p>']]) assert.equal(render(stabilizeStreamingMarkdown(source)), expected, source);
  assert.equal(stabilizeStreamingMarkdown('`a ** b`'), '`a ** b`');
  assert.equal(stabilizeStreamingMarkdown('\\*'), '\\*');
  assert.equal(render(stabilizeStreamingMarkdown('**粗体和 *斜体*')), '<p><strong>粗体和 <em>斜体</em></strong></p>');
});

test('P28 Chinese emphasis preserves generated content at every supported quote/punctuation boundary', async () => {
  const { fc, options } = await import('../../tests/property');
  fc.assert(fc.property(fc.array(fc.constantFrom('中', '文', 'a', '😀', '１２'), { minLength: 1, maxLength: 20 }).map(xs => xs.join('')), fc.constantFrom(['“', '”'], ['「', '」'], ['（', '）'], ['《', '》']), (text, [left, right]) => {
    assert.equal(render('中**' + left + text + right + '**文'), '<p>中<strong>' + left + text + right + '</strong>文</p>');
  }), options);
});
