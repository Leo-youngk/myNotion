import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCodeLanguage,
  parseCalloutHeader,
  selectMarkdownPluginTier,
  stabilizeStreamingMarkdown,
  tableRowsToTsv,
} from './markdownEnhance';
import { splitMarkdownBlocks } from './markdownBlocks';

test('stabilizeStreamingMarkdown closes unclosed fenced code blocks cleanly', () => {
  const partial = '这里是一段代码：\n```ts\nconst x = 1;';
  assert.equal(stabilizeStreamingMarkdown(partial), '这里是一段代码：\n```ts\nconst x = 1;\n```');

  const closed = '```ts\nconst x = 1;\n```';
  assert.equal(stabilizeStreamingMarkdown(closed), closed);
});

test('stabilizeStreamingMarkdown closes unclosed inline bold, strike, and code without corrupting complete markdown', () => {
  assert.equal(stabilizeStreamingMarkdown('正在输入 **重要内容'), '正在输入 **重要内容**');
  assert.equal(stabilizeStreamingMarkdown('正在输入 ~~旧内容'), '正在输入 ~~旧内容~~');
  assert.equal(stabilizeStreamingMarkdown('调用 `useEffect'), '调用 `useEffect`');
  assert.equal(stabilizeStreamingMarkdown('正常 **加粗** 和 `code`'), '正常 **加粗** 和 `code`');
  // Do not close markers that live inside an unclosed inline code span
  assert.equal(stabilizeStreamingMarkdown('写法 `a ** b'), '写法 `a ** b`');
});

test('stabilizeStreamingMarkdown closes unclosed display math blocks when body is present', () => {
  assert.equal(stabilizeStreamingMarkdown('$$\nE = mc^2'), '$$\nE = mc^2\n$$');
  // Do not force-close an empty $$ opener before formula content arrives
  assert.equal(stabilizeStreamingMarkdown('$$'), '$$');
});

test('splitMarkdownBlocks keeps multi-line display math atomic across blank lines', () => {
  const md = '前文段落\n\n$$\na = b + c\n\nd = e + f\n$$\n\n后文段落';
  const chunks = splitMarkdownBlocks(md);
  assert.equal(chunks.length, 3);
  assert.ok(chunks[1].startsWith('$$') && chunks[1].endsWith('$$'));
});

test('parseCalloutHeader recognizes all GitHub/Notion callout variants and custom titles', () => {
  const tip = parseCalloutHeader('[!TIP]\n使用快捷键更快');
  assert.deepEqual(tip, { kind: 'tip', title: '技巧', bodyFirstLine: '使用快捷键更快' });

  const custom = parseCalloutHeader('[!WARNING] 破坏性操作\n请先备份数据');
  assert.deepEqual(custom, { kind: 'warning', title: '破坏性操作', bodyFirstLine: '请先备份数据' });

  assert.equal(parseCalloutHeader('普通引用文本'), null);
});

test('formatCodeLanguage and tableRowsToTsv produce clean outputs', () => {
  assert.equal(formatCodeLanguage('language-ts'), 'TypeScript');
  assert.equal(formatCodeLanguage('python'), 'Python');
  assert.equal(formatCodeLanguage(''), '代码');

  const tsv = tableRowsToTsv([
    ['名称', '耗时\n(ms)'],
    ['启动', '120\t'],
  ]);
  assert.equal(tsv, '名称\t耗时 (ms)\n启动\t120');
});

test('splitMarkdownBlocks and stabilizeStreamingMarkdown honor CommonMark nested fence lengths and multi-backtick spans', () => {
  const nestedMd = '前文\n\n````markdown\n```ts\nconst a = 1;\n```\n\n仍在外部代码块内\n````\n\n后文';
  const chunks = splitMarkdownBlocks(nestedMd);
  assert.equal(chunks.length, 3);
  assert.ok(chunks[1].startsWith('````markdown') && chunks[1].endsWith('````'));

  const unclosedNested = '````markdown\n```ts\nconst a = 1;\n```';
  assert.equal(stabilizeStreamingMarkdown(unclosedNested), `${unclosedNested}\n\`\`\`\``);

  assert.equal(stabilizeStreamingMarkdown('行内 ``a ` b'), '行内 ``a ` b``');
  assert.equal(stabilizeStreamingMarkdown('**第一行\n第二行'), '**第一行\n第二行**');
});

test('selectMarkdownPluginTier selects minimal plugin tier for plain, code, math, and combined blocks', () => {
  assert.equal(selectMarkdownPluginTier('普通段落 **加粗** 与 `inline` 链接'), 'plain');
  assert.equal(selectMarkdownPluginTier('行内公式 $E = mc^2$'), 'math');
  assert.equal(selectMarkdownPluginTier('```ts\nconst a = 1;\n```'), 'code');
  assert.equal(selectMarkdownPluginTier('~~~py\nprint(1)\n~~~'), 'code');
  assert.equal(selectMarkdownPluginTier('```ts\nconst price = "$5";\n```'), 'full');
});

test('stabilizeStreamingMarkdown smooths incomplete links, workspace mentions, and partial table separators', () => {
  // Incomplete trailing Markdown link hides raw URL/syntax until closing paren arrives
  assert.equal(
    stabilizeStreamingMarkdown('参考 [微软 Q4 财报](https://investor.microsoft.com/fy26'),
    '参考 微软 Q4 财报',
  );
  assert.equal(
    stabilizeStreamingMarkdown('参考 [微软 Q4 财报](https://investor.microsoft.com/fy26)'),
    '参考 [微软 Q4 财报](https://investor.microsoft.com/fy26)',
  );

  // Incomplete workspace page mention hides raw internal ID
  assert.equal(
    stabilizeStreamingMarkdown('已关联 [[page-abc123|微软研究'),
    '已关联 微软研究',
  );
  assert.equal(
    stabilizeStreamingMarkdown('已关联 [[page-abc123'),
    '已关联 ',
  );

  // Incomplete trailing table delimiter line is held cleanly until finished
  assert.equal(
    stabilizeStreamingMarkdown('| 指标 | 同比 |\n| --- |'),
    '| 指标 | 同比 |',
  );
});
