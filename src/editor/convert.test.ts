import test from 'node:test';
import assert from 'node:assert/strict';
import { blockNoteToBlocks, blocksToBlockNote, createDocumentSnapshot, extraProps, fingerprintBlocks, inlineToMarkdown, markdownToInline } from './convert';
import { fc, options } from '../../tests/property';
import type { Block } from '../types/workspace';
import type { NotionBlock } from './schema';

const roundTrip = (md: string) => inlineToMarkdown(markdownToInline(md));

test('incremental snapshots preserve canonical content, nesting, moves, deletions and no-op identity', () => {
  const snapshot = createDocumentSnapshot();
  const paragraph = (id: string, text: string, children: NotionBlock[] = []) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: { underline: true } }], children }) as unknown as NotionBlock;
  const child = paragraph('child', '中文 **literal**');
  const parent = paragraph('parent', '正文', [child]);
  const other = paragraph('other', '不改这个段落');
  const initial = snapshot([parent, other]);
  assert.deepEqual(initial.blocks, blockNoteToBlocks([parent, other]));
  assert.equal(initial.fingerprint, fingerprintBlocks(initial.blocks));
  assert.equal(snapshot([parent, other]), initial);
  const edited = paragraph('parent', '新的正文', [child]);
  const next = snapshot([edited, other]);
  assert.equal(next.blocks[1], initial.blocks[1]);
  assert.equal(next.blocks[2], initial.blocks[2]);
  assert.equal(snapshot(structuredClone([edited, other])), next, 'equivalent fresh nodes do not trigger a save');
  const movedDoc = [child, paragraph('parent', '新的正文'), other];
  const moved = snapshot(movedDoc);
  assert.deepEqual(moved.blocks, blockNoteToBlocks(movedDoc));
  assert.equal(moved.blocks[0].parentBlockId, null);
  assert.deepEqual(snapshot([other]).blocks, blockNoteToBlocks([other]));
});

test('inline markdown round-trips through BlockNote inline content', () => {
  const cases = [
    '普通文本',
    '这是**加粗**和*斜体*以及~~删除~~和`代码`',
    '链接 [OpenAI](https://openai.com) 结束',
    '引用页面 [[page-4000-weeks|四千周]] 之后',
    '字面星号 \\* 与反引号 \\` 保留',
  ];
  for (const md of cases) {
    assert.equal(roundTrip(md), md, md);
  }
  // Styled links normalize once (markers move inside the link) and then stay stable.
  const nested = roundTrip('**加粗里有[链接](https://a.b)**');
  assert.equal(nested, '**加粗里有**[**链接**](https://a.b)');
  assert.equal(roundTrip(nested), nested);
});

test('markdownToInline parses mentions, links and styles', () => {
  const items = markdownToInline('A **b** [[p1|页]] [x](https://x.y)');
  assert.deepEqual(
    items.map((i) => i.type),
    ['text', 'text', 'text', 'pageMention', 'text', 'link']
  );
  const bold = items[1];
  assert.ok(bold.type === 'text' && bold.styles.bold && bold.text === 'b');
});

test('unmatched markers stay literal text', () => {
  assert.equal(inlineToMarkdown(markdownToInline('5 * 3 = 15')), '5 \\* 3 = 15');
  assert.equal(markdownToInline('5 * 3 = 15').map((i) => (i.type === 'text' ? i.text : '')).join(''), '5 * 3 = 15');
});

test('workspace blocks survive a BlockNote round trip, including nesting and legacy toggles', () => {
  const now = new Date().toISOString();
  const mk = (id: string, type: Block['type'], content: string, props: Block['props'] = {}, parentBlockId: string | null = null, orderKey = 0): Block => ({
    id,
    pageId: 'p',
    parentBlockId,
    orderKey,
    type,
    content,
    props,
    updatedAt: now,
  });
  const blocks: Block[] = [
    mk('b1', 'heading_1', '标题', {}, null, 1000),
    mk('b2', 'bullet_list', '父项', {}, null, 2000),
    mk('b3', 'bullet_list', '子项 **粗**', {}, 'b2', 3000),
    mk('b4', 'todo', '待办', { checked: true }, null, 4000),
    mk('b5', 'callout', '提示', { icon: '⚠️' }, null, 5000),
    mk('b6', 'code', 'const a = 1;', { language: 'typescript' }, null, 6000),
    mk('b7', 'table', '', { rows: [['A', 'B'], ['1', '2']] }, null, 7000),
    mk('b8', 'toggle', '折叠', { details: '隐藏内容' }, null, 8000),
    mk('b9', 'subpage', '子页面标题', { targetPageId: 'page-x' }, null, 9000),
    mk('b10', 'divider', '', {}, null, 10000),
  ];
  const bn = blocksToBlockNote(blocks) as unknown as NotionBlock[];
  // Simulate BlockNote filling ids/children for the generated legacy toggle child.
  const normalize = (list: NotionBlock[]): NotionBlock[] =>
    list.map((b, i) => ({
      ...b,
      id: b.id || `gen-${i}`,
      props: (b as { props?: object }).props || {},
      children: normalize(((b as { children?: NotionBlock[] }).children || []) as NotionBlock[]),
    })) as NotionBlock[];
  const back = blockNoteToBlocks(normalize(bn));

  const byId = new Map(back.map((b) => [b.id, b]));
  assert.equal(byId.get('b1')?.type, 'heading_1');
  assert.equal(byId.get('b3')?.parentBlockId, 'b2');
  assert.equal(byId.get('b3')?.content, '子项 **粗**');
  assert.equal(byId.get('b4')?.props.checked, true);
  assert.equal(byId.get('b5')?.props.icon, '⚠️');
  assert.equal(byId.get('b6')?.content, 'const a = 1;');
  assert.equal(byId.get('b6')?.props.language, 'typescript');
  assert.deepEqual(byId.get('b7')?.props.rows, [['A', 'B'], ['1', '2']]);
  assert.equal(byId.get('b9')?.props.targetPageId, 'page-x');
  assert.equal(byId.get('b9')?.content, '子页面标题');
  assert.equal(byId.get('b10')?.type, 'divider');
  const toggleChild = back.find((b) => b.parentBlockId === 'b8');
  assert.equal(toggleChild?.content, '隐藏内容');
});

test('colors are kept losslessly via props.rich while content stays plain markdown', () => {
  const bn = [
    {
      id: 'x',
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text: '红色', styles: { textColor: 'red' } }],
      children: [],
    },
  ] as unknown as NotionBlock[];
  const [b] = blockNoteToBlocks(bn);
  assert.equal(b.content, '红色');
  assert.ok(Array.isArray(b.props.rich));
  assert.equal(b.props.richSrc, '红色');
  const again = blocksToBlockNote([{ ...b, pageId: 'p', orderKey: 1, updatedAt: '' }]);
  const content = (again[0] as { content: { styles: { textColor?: string } }[] }).content;
  assert.equal(content[0].styles.textColor, 'red');
});

test('inline markdown handles bold+italic, balanced URL parentheses, multi-backtick code spans, and escaped brackets', () => {
  const bi = markdownToInline('***粗斜体***');
  assert.equal(bi.length, 1);
  assert.ok(bi[0].type === 'text' && bi[0].styles.bold && bi[0].styles.italic && bi[0].text === '粗斜体');

  const wikiLink = '参考 [函数](https://en.wikipedia.org/wiki/Function_(mathematics)) 说明';
  assert.equal(roundTrip(wikiLink), wikiLink);

  const multiTick = '代码 ``a ` b`` 保留';
  assert.equal(roundTrip(multiTick), multiTick);

  const bracketed = '数组 [foo \\[0\\]](https://example.com) 结束';
  const parsedBracket = markdownToInline(bracketed);
  const linkNode = parsedBracket.find((n) => n.type === 'link');
  assert.ok(linkNode && linkNode.type === 'link' && linkNode.href === 'https://example.com');
  assert.equal(roundTrip(bracketed), bracketed);
});

test('image previewWidth and toggleable heading props survive BlockNote round-trip', () => {
  const now = new Date().toISOString();
  const blocks: Block[] = [
    {
      id: 'h1',
      pageId: 'p',
      parentBlockId: null,
      orderKey: 1000,
      type: 'heading_2',
      content: '可折叠标题',
      props: { isToggleable: true },
      updatedAt: now,
    },
    {
      id: 'img1',
      pageId: 'p',
      parentBlockId: null,
      orderKey: 2000,
      type: 'image',
      content: '',
      props: { url: '/api/attachments/att-1', fileName: 'pic.png', caption: '图注', previewWidth: 420, align: 'center' },
      updatedAt: now,
    },
  ];
  const bn = blocksToBlockNote(blocks) as unknown as NotionBlock[];
  const back = blockNoteToBlocks(
    bn.map((b) => ({ ...b, children: [] })) as unknown as NotionBlock[]
  );
  assert.equal(back[0].props.isToggleable, true);
  assert.equal(back[1].props.previewWidth, 420);
  assert.equal(back[1].props.align, 'center');
});

test('AI-authored markdown with bold/italic/strike/link around code and malformed props always produces valid BlockNote initialContent', async () => {
  const { Window } = await import('happy-dom');
  const dom = new Window({ url: 'https://mynotion.test' });
  const prev = new Map<string, PropertyDescriptor | undefined>();
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'SVGElement', 'DOMParser', 'MutationObserver', 'getComputedStyle'];
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: key === 'window' ? dom : (dom as unknown as Record<string, unknown>)[key],
      configurable: true,
    });
  }
  try {
    const { BlockNoteEditor } = await import('@blocknote/core');
    const { notionSchema } = await import('./schema');
    const { createSpecContext, normalizeBlockSpecs } = await import('../../server/ai/blockSpecs');
    const now = new Date().toISOString();
    let seq = 1;
    const ctx = createSpecContext(() => `norm-${seq++}`);
    const normalizedFromAi = normalizeBlockSpecs(ctx, [
      { type: 'heading_2', content: '**`API`** 整理概览' },
      { type: 'paragraph', content: '执行 **`npm run build`**，详见 [`package.json`](https://example.com/pkg) 与 ~~`old()`~~ / *`iter`*。' },
      { type: 'table', content: '| 项 | 命令 |\n| --- | --- |\n| 构建 | **`vite build`** |\n| 文档 | [`README.md`](https://example.com) |' },
      { type: 'table', props: { rows: [{ col1: 123, col2: null }] } },
      { type: 'code', content: 'echo ok', props: { language: 42 } },
    ]);

    const blocks: Block[] = [
      ...normalizedFromAi.map((b, idx) => ({
        id: b.id || `ai-${idx}`,
        pageId: 'p1',
        parentBlockId: b.parentBlockId ?? null,
        orderKey: (idx + 1) * 1000,
        type: b.type,
        content: b.content,
        props: b.props || {},
        updatedAt: now,
      })),
      // Also test corrupted legacy/remote blocks directly through blocksToBlockNote:
      {
        id: 'corrupt-rich',
        pageId: 'p1',
        parentBlockId: null,
        orderKey: 9000,
        type: 'paragraph',
        content: 'hi',
        props: {
          rich: [
            null,
            { type: 'unknown' },
            { type: 'text', text: 'hi', styles: { bold: true, code: true, bogus: 'x' } },
            { type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'docs', styles: { code: true, bold: true } }] },
          ],
          richSrc: 'hi',
        } as unknown as Block['props'],
        updatedAt: now,
      },
      {
        id: 'corrupt-table',
        pageId: 'p1',
        parentBlockId: null,
        orderKey: 10000,
        type: 'table',
        content: '',
        props: { rows: 'not-an-array' } as unknown as Block['props'],
        updatedAt: now,
      },
      {
        id: 'cycle-a',
        pageId: 'p1',
        parentBlockId: 'cycle-b',
        orderKey: 11000,
        type: 'paragraph',
        content: 'A',
        props: null as unknown as Block['props'],
        updatedAt: now,
      },
      {
        id: 'cycle-b',
        pageId: 'p1',
        parentBlockId: 'cycle-a',
        orderKey: 12000,
        type: 'paragraph',
        content: 'B',
        props: {},
        updatedAt: now,
      },
    ];

    const initialContent = blocksToBlockNote(blocks);
    const editor = BlockNoteEditor.create({ schema: notionSchema, initialContent });
    assert.ok(editor.document.length >= 6, 'all blocks including rescued cyclic nodes should mount cleanly');
  } finally {
    await dom.happyDOM.cancelAsync();
    for (const key of keys) {
      const desc = prev.get(key);
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

// ---- Version skew: an editor must hand back what it cannot represent, unchanged ----

const stored = (id: string, type: string, content: string, props: Record<string, unknown>, parentBlockId: string | null = null): Block =>
  ({ id, pageId: 'p', parentBlockId, orderKey: 0, type, content, props, updatedAt: 't' }) as unknown as Block;
const roundTripBlocks = (blocks: Block[]) => {
  const extras = new Map(blocks.flatMap((b) => { const e = extraProps(b); return e ? [[b.id, e] as const] : []; }));
  return createDocumentSnapshot((id) => extras.get(id))(blocksToBlockNote(blocks.map((b, i) => ({ ...b, orderKey: (i + 1) * 1000 }))) as NotionBlock[]).blocks;
};

test('F6 a block type this version does not know comes back with its type, content, props and children unchanged', () => {
  const future = stored('f1', 'kanban_board', 'Board **title**', { columns: [{ id: 'c1', cards: ['x'] }], icon: 'symbol:planet' });
  const child = stored('f2', 'paragraph', 'child of the unknown block', {}, 'f1');
  const out = roundTripBlocks([stored('a', 'paragraph', 'before', {}), future, child]);
  assert.deepEqual(out.map((b) => [b.id, b.parentBlockId, b.type]), [['a', null, 'paragraph'], ['f1', null, 'kanban_board'], ['f2', 'f1', 'paragraph']]);
  assert.equal(out[1].content, future.content);
  assert.deepEqual(out[1].props, future.props);
});

test('F6 props the editor cannot represent survive an edit of the block (attachment size, toggle state, future fields)', () => {
  const attachment = stored('att', 'attachment', '', { url: '/api/attachments/abc', fileName: 'a.pdf', caption: '', fileSize: 1234, mimeType: 'application/pdf' });
  const toggle = stored('tg', 'toggle', 'details', { collapsed: true, textColor: 'red', futureFlag: { nested: [1, 2] } });
  const [att, tg] = roundTripBlocks([attachment, toggle]);
  assert.deepEqual(att.props, { url: '/api/attachments/abc', fileName: 'a.pdf', caption: '', attachmentId: 'abc', fileSize: 1234, mimeType: 'application/pdf' });
  assert.deepEqual(tg.props, { collapsed: true, textColor: 'red', futureFlag: { nested: [1, 2] } });
  assert.equal(extraProps(stored('p', 'paragraph', 'x', { textColor: 'red' })), undefined, 'handled props are not extras');
});

test('P37 arbitrary block types and extra props round-trip through the editor model', () => {
  const type = fc.oneof(
    fc.constantFrom('paragraph', 'heading_2', 'bullet_list', 'todo', 'toggle', 'quote', 'callout', 'code', 'image', 'attachment', 'subpage', 'divider'),
    fc.stringMatching(/^[a-z_]{3,10}$/).map((name) => 'future_' + name),
  );
  const extra = fc.dictionary(fc.stringMatching(/^x[A-Za-z]{1,6}$/), fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.array(fc.string(), { maxLength: 2 })), { maxKeys: 3 });
  fc.assert(fc.property(fc.array(fc.tuple(type, fc.string({ maxLength: 6 }), extra), { minLength: 1, maxLength: 6 }), (items) => {
    const blocks = items.map(([t, content, props], i) => stored('id' + i, t, t === 'divider' || t === 'image' || t === 'attachment' || t === 'subpage' ? '' : content, { ...props }));
    const out = roundTripBlocks(blocks);
    assert.equal(out.length, blocks.length);
    blocks.forEach((original, i) => {
      assert.equal(out[i].type, original.type);
      for (const [key, value] of Object.entries(original.props)) assert.deepEqual((out[i].props as Record<string, unknown>)[key], value, `${original.type}.${key}`);
      if (original.type.startsWith('future_')) { assert.equal(out[i].content, original.content); assert.deepEqual(out[i].props, original.props); }
    });
  }), options);
});