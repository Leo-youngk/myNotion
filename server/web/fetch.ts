import { assertSafePublicUrl, extractDomain, safeFetchWithRedirects } from './safety';
import type { WebFetchRequest, WebFetchResult } from './types';

const MAX_RESPONSE_BYTES = 1_500_000;
const DEFAULT_MAX_CHARS = 18_000;

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  middot: '·',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith('#')) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

function normalizeDateCandidate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const isoMatch = trimmed.match(/\b(\d{4}-\d{2}-\d{2})(?:[T\s]\d{2}:\d{2})?/);
  if (isoMatch) return isoMatch[1];
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts) && ts > Date.parse('1995-01-01') && ts < Date.parse('2100-01-01')) {
    return new Date(ts).toISOString().slice(0, 10);
  }
  return undefined;
}

function extractMetaContent(html: string, names: readonly string[]): string | undefined {
  const metaTagRegex = /<meta\b[^>]*>/gi;
  const targetSet = new Set(names.map((n) => n.toLowerCase()));
  for (const match of html.matchAll(metaTagRegex)) {
    const tag = match[0];
    const nameMatch = tag.match(/\b(?:name|property|itemprop)\s*=\s*["']([^"']+)["']/i);
    if (!nameMatch || !targetSet.has(nameMatch[1].toLowerCase())) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
    if (contentMatch?.[1]) return decodeHtmlEntities(contentMatch[1].trim());
  }
  return undefined;
}

function extractJsonLdDates(html: string): { publishedDate?: string; updatedDate?: string } {
  let publishedDate: string | undefined;
  let updatedDate: string | undefined;
  const scriptRegex = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRegex)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (!publishedDate) {
      const m = raw.match(/"datePublished"\s*:\s*"([^"]+)"/);
      if (m?.[1]) publishedDate = normalizeDateCandidate(m[1]);
    }
    if (!updatedDate) {
      const m = raw.match(/"dateModified"\s*:\s*"([^"]+)"/);
      if (m?.[1]) updatedDate = normalizeDateCandidate(m[1]);
    }
    if (publishedDate && updatedDate) break;
  }
  return { publishedDate, updatedDate };
}

export function extractReadableFromHtml(html: string, fallbackUrl: string): {
  title: string;
  content: string;
  publishedDate?: string;
  updatedDate?: string;
} {
  const ogTitle = extractMetaContent(html, ['og:title', 'twitter:title']);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (ogTitle || (titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '') || extractDomain(fallbackUrl) || fallbackUrl).slice(0, 240);

  const jsonLd = extractJsonLdDates(html);
  const publishedDate =
    jsonLd.publishedDate ||
    normalizeDateCandidate(extractMetaContent(html, ['article:published_time', 'og:published_time', 'pubdate', 'publishdate', 'date', 'dc.date.issued'])) ||
    normalizeDateCandidate(html.match(/<time\b[^>]*datetime\s*=\s*["']([^"']+)["']/i)?.[1]);

  const updatedDate =
    jsonLd.updatedDate ||
    normalizeDateCandidate(extractMetaContent(html, ['article:modified_time', 'og:updated_time', 'last-modified', 'modified']));

  // Prefer <article> or <main> if it has substantial content
  let body = html;
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const candidate = articleMatch?.[1] || mainMatch?.[1];
  if (candidate && candidate.length > 400) {
    body = candidate;
  } else {
    const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch?.[1]) body = bodyMatch[1];
  }

  // Strip non-content sections
  let text = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|canvas|template|nav|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag, inner: string) => `\n\n## ${inner}\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:p|div|section|br|tr|blockquote|pre|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|tr|blockquote|pre|ul|ol|table)>/gi, '\n')
    .replace(/<(?:td|th)\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/g, '\n')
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
): Promise<WebFetchResult> {
  const startedAt = Date.now();
  const normalizedUrl = assertSafePublicUrl(request.url).toString();
  const maxChars = Math.min(40_000, Math.max(1_000, request.maxChars ?? DEFAULT_MAX_CHARS));

  const { response, finalUrl } = await safeFetchWithRedirects(normalizedUrl, {
    signal: request.signal,
    timeoutMs: 12_000,
    maxRedirects: 5,
    fetchImpl,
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
