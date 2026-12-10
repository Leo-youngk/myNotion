import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { assertSafePublicUrl, extractDomain, safeFetchWithRedirects } from './safety';
import type { WebFetchRequest, WebFetchResult } from './types';

const MAX_RESPONSE_BYTES = 1_500_000;
const DEFAULT_MAX_CHARS = 18_000;

type HtmlNode = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.Document;
type HtmlElement = DefaultTreeAdapterTypes.Element;

/** Subtrees that are never page content. */
const SKIPPED_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'iframe', 'canvas', 'template', 'nav', 'footer', 'aside', 'form', 'head']);
const LINE_TAGS = new Set(['p', 'div', 'section', 'br', 'tr', 'blockquote', 'pre', 'hr', 'ul', 'ol', 'table', 'article', 'main', 'header', 'figure', 'dl', 'dt', 'dd']);

function normalizeDateCandidate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed) return undefined;
  const isoMatch = trimmed.match(/\b(\d{4}-\d{2}-\d{2})(?:[T\s]\d{2}:\d{2})?/);
  if (isoMatch) return isoMatch[1];
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts) && ts > Date.parse('1995-01-01') && ts < Date.parse('2100-01-01')) {
    return new Date(ts).toISOString().slice(0, 10);
  }
  return undefined;
}

const isElement = (node: HtmlNode): node is HtmlElement => 'tagName' in node;
const attr = (node: HtmlElement, name: string) => node.attrs.find((item) => item.name === name)?.value;
const childrenOf = (node: HtmlNode): HtmlNode[] =>
  isElement(node) && node.tagName === 'template' ? [] : 'childNodes' in node ? node.childNodes : [];

/** Plain text of a subtree (iterative: an adversarial page can nest elements hundreds of thousands deep). */
function textOf(root: HtmlNode, limit = 20_000): string {
  let out = '';
  const stack: HtmlNode[] = [root];
  while (stack.length && out.length < limit) {
    const node = stack.pop()!;
    if (node.nodeName === '#text' && 'value' in node) out += node.value;
    else stack.push(...childrenOf(node).slice().reverse());
  }
  return out.slice(0, limit);
}

/**
 * Readable text of a subtree as light Markdown (headings, list items, table cells, line breaks).
 * One iterative pass, linear in the size of the tree.
 */
function renderReadable(root: HtmlNode): string {
  const parts: string[] = [];
  const stack: Array<HtmlNode | string> = [root];
  while (stack.length) {
    const item = stack.pop()!;
    if (typeof item === 'string') { parts.push(item); continue; }
    if (item.nodeName === '#text' && 'value' in item) { parts.push(item.value); continue; }
    if (item.nodeName === '#comment') continue;
    if (isElement(item)) {
      const tag = item.tagName;
      if (SKIPPED_TAGS.has(tag)) { parts.push('\n'); continue; }
      if (/^h[1-6]$/.test(tag)) {
        parts.push('\n\n## ' + textOf(item, 600).replace(/\s+/g, ' ').trim() + '\n');
        continue;
      }
      const children = childrenOf(item);
      if (tag === 'li') parts.push('\n- ');
      else if (tag === 'td' || tag === 'th') parts.push(' | ');
      else if (LINE_TAGS.has(tag)) { parts.push('\n'); stack.push('\n'); }
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
      continue;
    }
    for (const child of childrenOf(item).slice().reverse()) stack.push(child);
  }
  return parts.join('');
}

/** Head metadata and the main content candidates, collected in one iterative walk. */
function scanDocument(document: DefaultTreeAdapterTypes.Document) {
  const meta = new Map<string, string>();
  let title = '';
  let timeDate: string | undefined;
  let article: HtmlElement | undefined;
  let main: HtmlElement | undefined;
  let body: HtmlElement | undefined;
  const jsonLd: string[] = [];
  const stack: HtmlNode[] = [document];
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node)) {
      const tag = node.tagName;
      if (tag === 'meta') {
        const key = (attr(node, 'name') || attr(node, 'property') || attr(node, 'itemprop') || '').toLowerCase();
        const content = attr(node, 'content');
        if (key && content && !meta.has(key)) meta.set(key, content.trim());
      } else if (tag === 'title' && !title) title = textOf(node, 1000);
      else if (tag === 'time' && !timeDate) timeDate = attr(node, 'datetime');
      else if (tag === 'script' && /application\/ld\+json/i.test(attr(node, 'type') || '') && jsonLd.length < 8) jsonLd.push(textOf(node, 50_000));
      else if (tag === 'article' && !article) article = node;
      else if (tag === 'main' && !main) main = node;
      else if (tag === 'body' && !body) body = node;
      if (tag === 'script' || tag === 'style' || tag === 'template') continue;
    }
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  return { meta, title, timeDate, article, main, body, jsonLd };
}

function jsonLdDate(blocks: readonly string[], key: 'datePublished' | 'dateModified'): string | undefined {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"([^"]{1,64})"`);
  for (const raw of blocks) {
    const found = normalizeDateCandidate(raw.match(pattern)?.[1]);
    if (found) return found;
  }
  return undefined;
}

export function extractReadableFromHtml(html: string, fallbackUrl: string): {
  title: string;
  content: string;
  publishedDate?: string;
  updatedDate?: string;
} {
  // parse5 is a spec-compliant tokenizer: linear on any input, including unclosed tags and comments
  // (the previous regex chain took over a minute on a 1.5 MB page of unclosed <nav> tags).
  const document = parse(html);
  const scan = scanDocument(document);
  const metaOf = (...keys: string[]) => keys.map((key) => scan.meta.get(key)).find(Boolean);
  const title = (metaOf('og:title', 'twitter:title') || scan.title.replace(/\s+/g, ' ').trim() || extractDomain(fallbackUrl) || fallbackUrl).slice(0, 240);
  const publishedDate = jsonLdDate(scan.jsonLd, 'datePublished')
    || normalizeDateCandidate(metaOf('article:published_time', 'og:published_time', 'pubdate', 'publishdate', 'date', 'dc.date.issued'))
    || normalizeDateCandidate(scan.timeDate);
  const updatedDate = jsonLdDate(scan.jsonLd, 'dateModified')
    || normalizeDateCandidate(metaOf('article:modified_time', 'og:updated_time', 'last-modified', 'modified'));

  // Prefer <article> or <main> when it carries substantial text.
  const candidate = scan.article || scan.main;
  const root = candidate && textOf(candidate, 401).trim().length > 400 ? candidate : scan.body || document;
  const text = renderReadable(root)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, content: text, publishedDate, updatedDate };
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(combined);
}

export async function fetchReadableWebPage(
  request: WebFetchRequest,
  fetchImpl?: typeof fetch,
  hostGuard?: (hostname: string) => Promise<void>,
): Promise<WebFetchResult> {
  const startedAt = Date.now();
  const normalizedUrl = assertSafePublicUrl(request.url).toString();
  const maxChars = Math.min(40_000, Math.max(1_000, request.maxChars ?? DEFAULT_MAX_CHARS));

  const { response, finalUrl } = await safeFetchWithRedirects(normalizedUrl, {
    signal: request.signal,
    timeoutMs: 12_000,
    maxRedirects: 5,
    fetchImpl,
    hostGuard,
  });

  if (!response.ok) {
    throw new Error(`抓取网页失败（HTTP ${response.status}）`);
  }

  const contentType = (response.headers.get('content-type') || 'text/html').split(';')[0].trim().toLowerCase();
  const allowedText =
    contentType.startsWith('text/') ||
    contentType === 'application/xhtml+xml' ||
    contentType === 'application/json' ||
    contentType === 'application/xml' ||
    contentType === 'application/rss+xml' ||
    contentType === 'application/atom+xml';

  if (!allowedText) {
    throw new Error(`不支持直接读取该文件类型（${contentType}）`);
  }

  const rawBody = await readResponseTextBounded(response, MAX_RESPONSE_BYTES);
  const accessedAt = new Date().toISOString();
  const domain = extractDomain(finalUrl);

  let title = domain || finalUrl;
  let content = rawBody.trim();
  let publishedDate: string | undefined;
  let updatedDate: string | undefined;

  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
    const parsed = extractReadableFromHtml(rawBody, finalUrl);
    title = parsed.title;
    content = parsed.content;
    publishedDate = parsed.publishedDate;
    updatedDate = parsed.updatedDate;
  } else if (contentType === 'application/json') {
    try {
      content = JSON.stringify(JSON.parse(rawBody), null, 2);
    } catch {
      content = rawBody;
    }
  }

  const totalChars = content.length;
  const truncated = totalChars > maxChars;
  const clipped = truncated ? content.slice(0, maxChars) : content;

  return {
    url: normalizedUrl,
    finalUrl,
    domain,
    title,
    content: clipped,
    totalChars,
    truncated,
    publishedDate,
    updatedDate,
    contentType,
    accessedAt,
    cached: false,
    elapsedMs: Date.now() - startedAt,
    citation: {
      id: `src-${domain || 'web'}-${Math.abs(hashString(finalUrl)).toString(36)}`,
      title,
      url: finalUrl,
      domain,
      snippet: clipped.slice(0, 220).replace(/\s+/g, ' ').trim(),
      publishedDate,
      updatedDate,
      accessedAt,
      provider: 'web_fetch',
      readFull: true,
    },
  };
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
