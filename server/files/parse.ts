import { unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { extractText, getDocumentProxy } from 'unpdf';
import { posix } from 'node:path';

import { hasReadableAttachmentText, requireReadableAttachmentText, typeByExtension } from './types';
export { attachmentMime, validateAttachmentBytes } from './types';

const MAX_EXTRACTED_TEXT_CHARS = 1_500_000;

function decode(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true, ignoreBOM: false }).decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true, ignoreBOM: false }).decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false, ignoreBOM: false }).decode(data);
    } catch {
      return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(data);
    }
  }
}

function zipEntries(data: Uint8Array, accepts: (path: string) => boolean, budget = { total: 0 }): Record<string, Uint8Array> {
  return unzipSync(data, { filter(entry) {
    if (!accepts(entry.name)) return false;
    budget.total += entry.originalSize;
    if (entry.originalSize > 6_000_000 || budget.total > 12_000_000) throw new Error('解压后的正文超过 12 MB 上限');
    return true;
  } });
}

type HtmlNode = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.Document;
function markdown(node: HtmlNode, depth = 0): string {
  if (depth > 180) throw new Error('HTML 文档嵌套层级过深');
  if ('value' in node && node.nodeName === '#text') return node.value;
  if (!('childNodes' in node)) return '';
  const tag = 'tagName' in node ? node.tagName : '';
  if (['head', 'script', 'style', 'iframe', 'template', 'svg'].includes(tag)) return '';
  if (tag === 'br') return '\n';
  const inner = node.childNodes.map((child) => markdown(child, depth + 1)).join('');
  if (!hasReadableAttachmentText(inner)) return '';
  if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + inner.trim() + '\n\n';
  if (tag === 'p' || tag === 'section' || tag === 'article' || tag === 'div') return '\n\n' + inner.trim() + '\n\n';
  if (tag === 'li') return '\n- ' + inner.trim();
  if (tag === 'blockquote') return '\n> ' + inner.trim().replace(/\n/g, '\n> ') + '\n';
  if (tag === 'strong' || tag === 'b') return '**' + inner + '**';
  if (tag === 'em' || tag === 'i') return '*' + inner + '*';
  if (tag === 'pre') return '\n\n~~~\n' + inner.trimEnd() + '\n~~~\n\n';
  if (tag === 'code') return '`' + inner + '`';
  if (tag === 'a' && 'attrs' in node) {
    const href = node.attrs.find((item) => item.name === 'href')?.value;
    if (href && /^https?:\/\//i.test(href)) return '[' + inner + '](' + href + ')';
  }
  if (tag === 'td' || tag === 'th') return ' | ' + inner.trim();
  if (tag === 'tr') return inner.trim() + ' |\n';
  return inner;
}

const clean = (input: string) => input.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const xml = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, trimValues: false });
const list = <T>(item: T | T[] | undefined): T[] => item === undefined ? [] : Array.isArray(item) ? item : [item];

function safeDecodeUri(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function epub(data: Uint8Array): string {
  // EPUB declares its content in container/manifest/spine; filenames need no extension.
  // Extract just those entries, keeping one shared decompression budget across the passes.
  const budget = { total: 0 };
  const entries = zipEntries(data, (name) => name === 'META-INF/container.xml', budget);
  const container = Object.hasOwn(entries, 'META-INF/container.xml') ? entries['META-INF/container.xml'] : undefined;
  if (!container) throw new Error('EPUB 容器缺少目录描述');
  const description = xml.parse(decode(container));
  const root = list(description.container?.rootfiles?.rootfile)[0] as Record<string, string> | undefined;
  const packagePath = root?.['@_full-path']?.trim();
  if (!packagePath) throw new Error('EPUB 缺少书籍包描述');
  Object.assign(entries, zipEntries(data, (name) => name === packagePath, budget));
  if (!Object.hasOwn(entries, packagePath)) throw new Error('EPUB 缺少书籍包描述');
  const book = xml.parse(decode(entries[packagePath])).package;
  const manifest = new Map(list<Record<string, string>>(book?.manifest?.item).map((item) => [item['@_id'], { href: item['@_href'], mediaType: item['@_media-type'] || '' }]));
  const spine = list<Record<string, string>>(book?.spine?.itemref);
  if (!spine.length) throw new Error('EPUB 缺少阅读顺序');
  const chapterPaths = spine.map((ref) => {
    const item = manifest.get(ref['@_idref']);
    if (!item?.href) throw new Error('EPUB 章节引用无效');
    const cleanHref = safeDecodeUri(item.href.split('#')[0]);
    const path = posix.normalize(posix.join(posix.dirname(packagePath), cleanHref));
    // Skip non-HTML spine items (e.g. SVG/image covers) instead of failing the entire book.
    if (!/\.(xhtml|html|htm|xml)$/i.test(path) && !item.mediaType.includes('html')) return '';
    return path;
  }).filter(Boolean);
  const needed = new Set(chapterPaths);
  Object.assign(entries, zipEntries(data, (name) => needed.has(name), budget));
  const sections = chapterPaths.map((path) => {
    if (!Object.hasOwn(entries, path)) throw new Error('EPUB 缺少章节文件：' + path);
    return clean(markdown(parse(decode(entries[path]))));
  });
  return sections.filter(Boolean).join('\n\n');
}

function docx(data: Uint8Array): string {
  const entries = zipEntries(data, (name) => name === 'word/document.xml');
  if (!Object.hasOwn(entries, 'word/document.xml')) throw new Error('DOCX 缺少文档正文');
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, preserveOrder: true, trimValues: false });
  type XmlNode = Record<string, XmlNode[] | Record<string, string> | string>;
  const render = (nodes: XmlNode[], depth = 0): string => {
    if (depth > 180) throw new Error('DOCX 文档嵌套层级过深');
    return nodes.map((node) => {
      const tag = Object.keys(node).find((key) => key !== ':@');
      if (!tag) return '';
      const content = node[tag];
      if (tag === '#text') return String(content);
      if (tag === 'tab') return '\t';
      if (tag === 'br') return '\n';
      if (!Array.isArray(content)) return '';
      const text = render(content, depth + 1);
      if (tag === 'p') {
        const style = content.find((child) => child.pPr)?.pPr as XmlNode[] | undefined;
        const heading = style?.find((child) => child.pStyle)?.[':@'] as Record<string, string> | undefined;
        const level = /heading\s*([1-6])/i.exec(heading?.['@_val'] || '');
        return '\n\n' + (level ? '#'.repeat(Number(level[1])) + ' ' : '') + text.trim();
      }
      if (tag === 'tc') return ' | ' + text.trim();
      if (tag === 'tr') return '\n' + text.trim() + ' |';
      return text;
    }).join('');
  };
  return clean(render(parser.parse(decode(entries['word/document.xml']))));
}

function capExtractedText(text: string): string {
  if (text.length <= MAX_EXTRACTED_TEXT_CHARS) return text;
  return text.slice(0, MAX_EXTRACTED_TEXT_CHARS) + '\n\n…（正文过长，已自动截断至 150 万字符）';
}

async function extractAttachment(data: Uint8Array, mimeType: string): Promise<string> {
  if (mimeType === typeByExtension.pdf) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const doc = await getDocumentProxy(view, { useSystemFonts: false });
    try {
      const { text } = await extractText(doc, { mergePages: false });
      if (!text.some((entry) => entry.trim())) throw new Error('PDF 没有文本层，扫描页需要 OCR');
      return capExtractedText(
        text.map((page, index) => '## 第 ' + (index + 1) + ' 页\n\n' + (page.trim() || '（本页无可提取文本）')).join('\n\n'),
      );
    } finally {
      try { await doc.cleanup(); } catch { /* ignore */ }
      try { await doc.loadingTask.destroy(); } catch { /* ignore */ }
    }
  }
  if (mimeType === typeByExtension.epub) return capExtractedText(epub(data));
  if (mimeType === typeByExtension.docx) return capExtractedText(docx(data));
  if (mimeType === 'text/html') return capExtractedText(clean(markdown(parse(decode(data)))));
  if (mimeType.startsWith('text/') || mimeType === 'application/json') return capExtractedText(decode(data));
  throw new Error('此类型没有可提取的正文');
}

export async function parseAttachment(data: Uint8Array, mimeType: string): Promise<string> {
  return requireReadableAttachmentText(await extractAttachment(data, mimeType), mimeType);
}
