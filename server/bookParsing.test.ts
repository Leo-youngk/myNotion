import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { parseAttachment } from './files/parse';
import { AttachmentService } from './files/attachments';
import { WorkspaceStore } from './db/store';
import { executeWorkspaceTool } from './ai/tools';

function book(chapters: Record<string, string>, order = Object.keys(chapters), extra: Record<string, Uint8Array> = {}) {
  return zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OPS/package"/></rootfiles></container>'),
    'OPS/package': strToU8('<package><manifest>' + Object.keys(chapters).map((path, i) => `<item id="c${i}" href="${encodeURI(path)}" media-type="application/xhtml+xml"/>`).join('') + '</manifest><spine>' + order.map((path) => `<itemref idref="c${Object.keys(chapters).indexOf(path)}"/>`).join('') + '</spine></package>'),
    ...Object.fromEntries(Object.entries(chapters).map(([path, text]) => ['OPS/' + path, strToU8('<html><head><title>元数据不是正文</title></head><body>' + text + '</body></html>')])),
    ...extra,
  });
}
function fixture(parser = parseAttachment) {
  const store = new WorkspaceStore();
  const memory = new Map<string, Uint8Array>();
  const blobs = { put: async (key: string, bytes: Uint8Array) => { memory.set(key, bytes); }, get: async (key: string) => memory.get(key) ?? null, delete: async (key: string) => { memory.delete(key); } };
  const attachments = new AttachmentService(store, blobs, parser);
  return { store, memory, blobs, attachments };
}

test('EPUB follows manifest MIME and spine for extensionless/custom-suffix chapters and package files', async () => {
  const bytes = book({ 'chapter.bin': '<h2>第二章</h2><p>SECOND-END</p>', '中文 章': '<h2>第一章</h2><p>FIRST-BEGIN &amp; 中文</p>' }, ['中文 章', 'chapter.bin']);
  const text = await parseAttachment(bytes, 'application/epub+zip');
  assert.ok(text.startsWith('## 第一章'));
  assert.ok(text.includes('FIRST-BEGIN & 中文'));
  assert.ok(text.indexOf('FIRST-BEGIN') < text.indexOf('SECOND-END'));
  assert.ok(text.endsWith('SECOND-END'));
  assert.ok(!text.includes('元数据不是正文'));
});

test('EPUB extracts only referenced chapters while retaining the cumulative ZIP safety budget', async () => {
  const small = book({ 'chapter': '<p>正确正文</p>' }, undefined, { 'unused.xml': strToU8('x'.repeat(6_100_000)) });
  assert.equal(await parseAttachment(small, 'application/epub+zip'), '正确正文');
  const oversized = book({ 'a': '<p>' + 'x'.repeat(4_100_000) + '</p>', 'b': '<p>' + 'y'.repeat(4_100_000) + '</p>', 'c': '<p>' + 'z'.repeat(4_100_000) + '</p>' });
  await assert.rejects(() => parseAttachment(oversized, 'application/epub+zip'), /12 MB/);
  const corrupted = zipSync({ 'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="missing"/></rootfiles></container>') });
  await assert.rejects(() => parseAttachment(corrupted, 'application/epub+zip'), /缺少书籍包描述/);
});

test('image-only/blank EPUBs and blank documents fail with an actionable error instead of empty success', async () => {
  for (const body of ['<p>  </p>', '<div><img src="cover.jpg"/></div>', '<script>ignored</script><style>ignored</style>', '<p>\u200b\ufeff</p>', '<h1><img src="a.png"/></h1><strong></strong><pre></pre>']) {
    await assert.rejects(() => parseAttachment(book({ chapter: body }), 'application/epub+zip'), /没有可提取.*文字正文/);
  }
  const imageOnly = zipSync({ 'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'), 'book.opf': strToU8('<package><manifest><item id="cover" href="cover.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="cover"/></spine></package>'), 'cover.svg': strToU8('<svg/>') });
  await assert.rejects(() => parseAttachment(imageOnly, 'application/epub+zip'), /纯图片.*OCR/);
  await assert.rejects(() => parseAttachment(strToU8(' \n\t\u200b'), 'text/plain'), /没有可提取/);
  await assert.rejects(() => parseAttachment(strToU8('<html><head><title>title</title></head><body><img src="a.png"/></body></html>'), 'text/html'), /没有可提取/);
});

test('upload → parse → full-text tool read retains a repaired EPUB and its original bytes', async () => {
  const { store, attachments, memory } = fixture();
  const bytes = book({ chapter: '<h2>测试书</h2><p>正文起点</p><p>正文终点</p>' });
  const file = await attachments.upload('book.epub', 'application/epub+zip', Buffer.from(bytes).toString('base64'));
  await attachments.process();
  assert.equal(store.getAttachment(file.id)?.parseStatus, 'ready');
  const result = await executeWorkspaceTool(store, 'read_attachment', { attachment_id: file.id, offset: 0, limit: 50000 }, { runId: 'book-test', toolCallId: 'read', userInstruction: '阅读这本书' });
  assert.match(String(result.modelOutput.text), /正文终点$/);
  assert.equal(result.modelOutput.next_offset, null);
  assert.deepEqual(Buffer.from(memory.get(file.storagePath)!), Buffer.from(bytes));
});

test('service rejects an empty parser response, preserves the original and supports successful retry', async () => {
  let output = ' \n\u200b';
  const { store, attachments, memory } = fixture(async () => output);
  const file = await attachments.upload('empty.txt', 'text/plain', Buffer.from('original').toString('base64'));
  await attachments.process();
  assert.equal(store.getAttachment(file.id)?.parseStatus, 'failed');
  assert.match(store.getAttachment(file.id)?.parseError ?? '', /没有可提取/);
  assert.equal(store.getAttachment(file.id)?.extractedText, undefined);
  assert.ok(memory.has(file.storagePath));
  output = '重试后的正确正文';
  attachments.retry(file.id);
  await attachments.process();
  assert.equal(store.getAttachment(file.id)?.parseStatus, 'ready');
  assert.equal(store.getAttachment(file.id)?.extractedText, output);
  assert.equal(store.getAttachment(file.id)?.parseError, undefined);
});

test('previously saved empty-ready attachments become failed on startup; valid text and image vision remain intact', async () => {
  const { store, attachments, blobs } = fixture();
  const empty = await attachments.upload('old.epub', 'application/epub+zip', Buffer.from(book({ chapter: '<p>original</p>' })).toString('base64'));
  store.saveAttachmentRecord({ ...empty, parseStatus: 'ready', extractedText: '' });
  const valid = await attachments.upload('valid.txt', 'text/plain', Buffer.from('正文').toString('base64'));
  await attachments.process();
  const image = await attachments.upload('image.png', 'image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64'));
  new AttachmentService(store, blobs, parseAttachment);
  assert.equal(store.getAttachment(image.id)?.parseStatus, 'vision');
  assert.equal(store.getAttachment(empty.id)?.parseStatus, 'failed');
  assert.equal(store.getAttachment(valid.id)?.parseStatus, 'ready');
  assert.equal(store.getAttachment(valid.id)?.extractedText, '正文');
});
