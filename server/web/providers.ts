import type { WebSearchProviderId } from '../../src/types/workspace';
import { assertSafePublicUrl, extractDomain } from './safety';
import type { SearchProvider, WebFetchRequest, WebFetchResult, WebSearchItem, WebSearchRequest } from './types';

export interface ProviderCatalogEntry {
  id: WebSearchProviderId;
  name: string;
  description: string;
  status: 'supported' | 'planned';
  envVarHint: string;
}

export const WEB_SEARCH_PROVIDERS_CATALOG: readonly ProviderCatalogEntry[] = [
  {
    id: 'exa',
    name: 'Exa',
    description: '高质量语义与实时检索，原生支持正文提取与新闻过滤（推荐）',
    status: 'supported',
    envVarHint: 'EXA_API_KEY',
  },
  {
    id: 'tavily',
    name: 'Tavily',
    description: '面向研究型 Agent 的联网搜索引擎（预留扩展接口）',
    status: 'planned',
    envVarHint: 'TAVILY_API_KEY',
  },
  {
    id: 'brave',
    name: 'Brave Search',
    description: '独立索引网页与新闻检索（预留扩展接口）',
    status: 'planned',
    envVarHint: 'BRAVE_SEARCH_API_KEY',
  },
  {
    id: 'jina',
    name: 'Jina Reader',
    description: '网页 Markdown 正文提取扩展（预留扩展接口）',
    status: 'planned',
    envVarHint: 'JINA_API_KEY',
  },
  {
    id: 'cf_browser',
    name: 'Cloudflare Browser Rendering',
    description: '动态渲染网页读取扩展（预留扩展接口）',
    status: 'planned',
    envVarHint: 'CF_BROWSER_API_TOKEN',
  },
];

function normalizeIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const match = raw.match(/\d{4}-\d{2}-\d{2}/);
  if (match) return match[0];
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : undefined;
}

export class ExaSearchProvider implements SearchProvider {
  readonly id = 'exa';
  readonly name = 'Exa';

  // workerd rejects the global fetch when it is called as a method of another object ("Illegal invocation"),
  // so the default is a wrapper that calls it unbound. Node accepts either, which is why only production failed.
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl?: typeof fetch) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async search(request: WebSearchRequest, apiKey: string): Promise<{ items: WebSearchItem[]; estimatedCostUsd: number }> {
    const numResults = Math.min(10, Math.max(1, request.limit ?? 6));
    const body: Record<string, unknown> = {
      query: request.query,
      type: 'auto',
      numResults,
      contents: {
        text: { maxCharacters: request.includeText ? 3200 : 1200 },
        highlights: { numSentences: 3, highlightsPerUrl: 2 },
      },
    };
    if (request.topic === 'news') body.category = 'news';
    if (request.topic === 'research') body.category = 'research paper';
    if (typeof request.recencyDays === 'number' && request.recencyDays > 0) {
      const start = new Date(Date.now() - Math.min(3650, request.recencyDays) * 86_400_000);
      body.startPublishedDate = start.toISOString();
    }
    if (request.includeDomains?.length) body.includeDomains = request.includeDomains.slice(0, 10);
    if (request.excludeDomains?.length) body.excludeDomains = request.excludeDomains.slice(0, 10);

    const timeout = AbortSignal.timeout(15_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

    const response = await this.fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      if (response.status === 401 || response.status === 403) {
        throw new Error('Exa API Key 无效或已失效，请在设置中检查联网搜索配置');
      }
      if (response.status === 429) {
        throw new Error('Exa 搜索频率或额度已达上限，请稍后再试');
      }
      throw new Error(`Exa 搜索请求失败（HTTP ${response.status}）${detail ? '：' + detail.slice(0, 140) : ''}`);
    }

    const payload = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        publishedDate?: string;
        author?: string;
        score?: number;
        text?: string;
        highlights?: string[];
      }>;
      costDollars?: { total?: number };
    };

    const items: WebSearchItem[] = [];
    for (const raw of payload.results || []) {
      if (!raw?.url) continue;
      let safeUrl: string;
      try {
        safeUrl = assertSafePublicUrl(raw.url).toString();
      } catch {
        continue;
      }
      const highlights = Array.isArray(raw.highlights) ? raw.highlights.filter(Boolean).join(' … ') : '';
      const rawText = typeof raw.text === 'string' ? raw.text.trim() : '';
      const snippet = (highlights || rawText.slice(0, 320)).replace(/\s+/g, ' ').trim();
      items.push({
        title: (raw.title || extractDomain(safeUrl) || safeUrl).trim().slice(0, 240),
        url: safeUrl,
        domain: extractDomain(safeUrl),
        snippet,
        text: rawText ? rawText.slice(0, 3200) : undefined,
        publishedDate: normalizeIsoDate(raw.publishedDate),
        author: typeof raw.author === 'string' && raw.author.trim() ? raw.author.trim().slice(0, 120) : undefined,
        score: typeof raw.score === 'number' ? raw.score : undefined,
      });
    }

    const estimatedCostUsd =
      typeof payload.costDollars?.total === 'number' && Number.isFinite(payload.costDollars.total)
        ? payload.costDollars.total
        : 0.005;

    return { items, estimatedCostUsd };
  }

  async fetchPage(request: WebFetchRequest, apiKey: string): Promise<WebFetchResult | null> {
    const startedAt = Date.now();
    const safeUrl = assertSafePublicUrl(request.url).toString();
    const maxChars = Math.min(40_000, Math.max(1_000, request.maxChars ?? 18_000));
    const timeout = AbortSignal.timeout(15_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

    const response = await this.fetchImpl('https://api.exa.ai/contents', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        urls: [safeUrl],
        text: { maxCharacters: maxChars },
      }),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      results?: Array<{ title?: string; url?: string; text?: string; publishedDate?: string }>;
    };
    const item = payload.results?.[0];
    if (!item?.text?.trim()) return null;
    const finalUrl = assertSafePublicUrl(item.url || safeUrl).toString();
    const domain = extractDomain(finalUrl);
    const accessedAt = new Date().toISOString();
    const title = (item.title || domain || finalUrl).trim().slice(0, 240);
    const publishedDate = normalizeIsoDate(item.publishedDate);
    const content = item.text.trim();
    const truncated = content.length >= maxChars;
    return {
      url: safeUrl,
      finalUrl,
      domain,
      title,
      content,
      totalChars: content.length,
      truncated,
      publishedDate,
      contentType: 'text/plain',
      accessedAt,
      cached: false,
      elapsedMs: Date.now() - startedAt,
      citation: {
        id: `src-exa-${Math.abs(simpleHash(finalUrl)).toString(36)}`,
        title,
        url: finalUrl,
        domain,
        snippet: content.slice(0, 220).replace(/\s+/g, ' ').trim(),
        publishedDate,
        accessedAt,
        provider: 'exa',
        readFull: true,
      },
    };
  }

  async testConnection(apiKey: string, signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    const startedAt = Date.now();
    await this.search({ query: 'Exa search API status', limit: 1, signal }, apiKey);
    const latencyMs = Date.now() - startedAt;
    return { ok: true, latencyMs, message: `Exa 连接正常（${latencyMs} ms）` };
  }
}

/**
 * Deterministic in-memory provider strictly for automated tests.
 * Never registered in production user UI and never shown as real search results.
 */
export class MockSearchProvider implements SearchProvider {
  readonly id = 'mock';
  readonly name = 'MockSearch';
  readonly isMock = true;

  constructor(
    private readonly fixtures: {
      searchResults?: Record<string, WebSearchItem[]>;
      pages?: Record<string, { title: string; content: string; publishedDate?: string; updatedDate?: string }>;
    } = {},
  ) {}

  async search(request: WebSearchRequest): Promise<{ items: WebSearchItem[]; estimatedCostUsd: number }> {
    const q = request.query.toLowerCase();
    const matched = Object.entries(this.fixtures.searchResults || {}).find(([key]) => q.includes(key.toLowerCase()));
    const items = (matched ? matched[1] : Object.values(this.fixtures.searchResults || {})[0] || []).slice(0, request.limit ?? 6);
    return { items, estimatedCostUsd: 0 };
  }

  async fetchPage(request: WebFetchRequest): Promise<WebFetchResult | null> {
    const safeUrl = assertSafePublicUrl(request.url).toString();
    const entry = this.fixtures.pages?.[safeUrl] ?? this.fixtures.pages?.[request.url];
    if (!entry) return null;
    const domain = extractDomain(safeUrl);
    const accessedAt = new Date().toISOString();
    const maxChars = request.maxChars ?? 18_000;
    const clipped = entry.content.slice(0, maxChars);
    return {
      url: safeUrl,
      finalUrl: safeUrl,
      domain,
      title: entry.title,
      content: clipped,
      totalChars: entry.content.length,
      truncated: entry.content.length > maxChars,
      publishedDate: entry.publishedDate,
      updatedDate: entry.updatedDate,
      contentType: 'text/plain',
      accessedAt,
      cached: false,
      elapsedMs: 1,
      isMock: true,
      citation: {
        id: `src-mock-${Math.abs(simpleHash(safeUrl)).toString(36)}`,
        title: entry.title,
        url: safeUrl,
        domain,
        snippet: clipped.slice(0, 220),
        publishedDate: entry.publishedDate,
        updatedDate: entry.updatedDate,
        accessedAt,
        provider: 'mock',
        readFull: true,
      },
    };
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; message: string }> {
    return { ok: true, latencyMs: 1, message: 'Mock provider ready (test only)' };
  }
}

function simpleHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
