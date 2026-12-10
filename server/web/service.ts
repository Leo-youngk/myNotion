import crypto from 'node:crypto';
import type {
  WebSearchMode,
  WebSearchProviderId,
  WebSearchSettingsSummary,
  WebSearchUsageSummary,
  WebSourceCitation,
} from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import { fetchReadableWebPage } from './fetch';
import { ExaSearchProvider, WEB_SEARCH_PROVIDERS_CATALOG } from './providers';
import { assertSafePublicUrl, canonicalizeUrl, extractDomain, isFetchAuthorized, sanitizeSearchQuery } from './safety';
import type {
  SearchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchConfigRecord,
  WebSearchItem,
  WebSearchRequest,
  WebSearchResponse,
  WebSearchUsageRecord,
} from './types';

const DEFAULT_CONFIG: WebSearchConfigRecord = {
  provider: 'exa',
  defaultMode: 'auto',
  dailySearchBudget: 100,
  monthlyBudgetUsd: 10,
};

const SEARCH_CACHE_TTL_MS = 15 * 60_000;
/** Results about fast-moving things (prices, today, latest…) go stale quickly. */
const VOLATILE_SEARCH_TTL_MS = 3 * 60_000;
const VOLATILE_QUERY = /(今天|今日|实时|最新|现在|当前|价格|股价|汇率|行情|比分|天气|news|today|latest|live|price|stock|score|weather)/i;
/** Outbound calls at once across all runs (the Durable Object is one isolate per workspace). */
const SEARCH_CONCURRENCY = 3;
const FETCH_CONCURRENCY = 4;
/** Per run: enough for a few rounds of research, not for a loop that burns the budget. */
const MAX_SEARCHES_PER_RUN = 8;
const MAX_FETCHES_PER_RUN = 10;
const PERSISTED_PAGE_MAX_CHARS = 60_000;
/** Exa /contents is billed per page; used only when a direct fetch fails or returns an empty shell. */
const EXA_CONTENTS_COST_USD = 0.001;
const MAX_TRACKED_RUNS = 64;
const FETCH_CACHE_TTL_MS = 30 * 60_000;

/** A FIFO gate for outbound requests. A waiter whose run is cancelled leaves the queue without taking a slot. */
class Gate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const grant = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
        const onAbort = () => {
          const index = this.queue.indexOf(grant);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal?.reason instanceof Error ? signal.reason : new Error('已取消'));
        };
        this.queue.push(grant);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      this.active += 1;
    }
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) next(); else this.active -= 1;
    }
  }
}

/** A caller stops waiting when its own run is cancelled; the shared request carries on for the other callers. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function hashKey(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export class WebSearchLimitError extends Error {}
const MAX_CACHE_ENTRIES = 64;

/** Higher trust score for official/primary/authoritative sources during ranking. */
function sourceAuthorityBoost(domain: string): number {
  if (!domain) return 0;
  if (domain.endsWith('.gov') || domain.endsWith('.edu') || domain.includes('.gov.')) return 0.35;
  if (/^(sec\.gov|investor\.|ir\.|docs\.|developer\.|arxiv\.org|nature\.com|science\.org|who\.int|imf\.org|worldbank\.org|federalreserve\.gov)/i.test(domain)) {
    return 0.3;
  }
  if (/^(reuters\.com|bloomberg\.com|ft\.com|wsj\.com|apnews\.com|openai\.com|anthropic\.com|deepmind\.google|ai\.google\.dev|microsoft\.com|apple\.com|github\.com)/i.test(domain)) {
    return 0.2;
  }
  return 0;
}

function stableCitationId(url: string): string {
  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 10);
  return `src-${hash}`;
}

export class WebSearchService {
  private readonly providers = new Map<string, SearchProvider>();
  private readonly searchCache = new Map<string, { expiresAt: number; value: WebSearchResponse }>();
  private readonly fetchCache = new Map<string, { expiresAt: number; value: WebFetchResult }>();
  /** Canonical result URLs of web_search per run, the sources web_fetch may open (see isFetchAuthorized). */
  private readonly runSources = new Map<string, Set<string>>();
  private readonly runUsage = new Map<string, { searches: number; fetches: number }>();
  private readonly inflightSearches = new Map<string, Promise<WebSearchResponse>>();
  private readonly inflightFetches = new Map<string, Promise<WebFetchResult>>();
  private readonly searchGate = new Gate(SEARCH_CONCURRENCY);
  private readonly fetchGate = new Gate(FETCH_CONCURRENCY);
  /** Searches started but not yet recorded, so concurrent runs cannot overshoot the daily budget together. */
  private reservedSearches = 0;
  private readonly hostGuard?: (hostname: string) => Promise<void>;
  private readonly fetchImpl?: typeof fetch;

  constructor(
    private readonly store: WorkspaceStore,
    private readonly secret: () => string | undefined = () => undefined,
    private readonly env: () => Record<string, string | undefined> = () => (typeof process !== 'undefined' ? process.env : {}),
    options: { customProvider?: SearchProvider; fetchImpl?: typeof fetch; hostGuard?: (hostname: string) => Promise<void> } = {},
  ) {
    this.hostGuard = options.hostGuard;
    this.fetchImpl = options.fetchImpl;
    this.providers.set('exa', new ExaSearchProvider(options.fetchImpl));
    if (options.customProvider) {
      this.providers.set(options.customProvider.id, options.customProvider);
    }
  }

  private todayKeys(now = new Date()): { date: string; month: string } {
    const iso = now.toISOString();
    return { date: iso.slice(0, 10), month: iso.slice(0, 7) };
  }

  private vaultKey(providerId: string): string {
    return `websearch:${providerId}`;
  }

  private deriveCipherKey(secret: string): Buffer {
    return crypto.createHash('sha256').update('mynotion-websearch-v1\0').update(secret).digest();
  }

  private readVaultApiKey(providerId: string): string | undefined {
    const secret = this.secret();
    if (!secret) return undefined;
    const encoded = this.store.getProviderVault()[this.vaultKey(providerId)];
    if (!encoded) return undefined;
    try {
      const raw = Buffer.from(encoded, 'base64');
      const cipher = crypto.createDecipheriv('aes-256-gcm', this.deriveCipherKey(secret), raw.subarray(0, 12));
      cipher.setAuthTag(raw.subarray(12, 28));
      cipher.setAAD(Buffer.from(this.vaultKey(providerId)));
      const decrypted = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8')) as { apiKey?: string };
      return typeof decrypted.apiKey === 'string' && decrypted.apiKey.trim() ? decrypted.apiKey.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private writeVaultApiKey(providerId: string, apiKey: string): void {
    const secret = this.secret();
    if (!secret) {
      throw new Error('请先配置后端 MYNOTION_CONFIG_KEY 或应用访问码，再在界面中保存搜索 API Key');
    }
    const aad = this.vaultKey(providerId);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.deriveCipherKey(secret), nonce);
    cipher.setAAD(Buffer.from(aad));
    const payload = Buffer.concat([cipher.update(JSON.stringify({ apiKey: apiKey.trim().slice(0, 4096) }), 'utf8'), cipher.final()]);
    const encoded = Buffer.concat([nonce, cipher.getAuthTag(), payload]).toString('base64');
    this.store.setProviderVault({ ...this.store.getProviderVault(), [aad]: encoded });
  }

  private removeVaultApiKey(providerId: string): void {
    const vault = { ...this.store.getProviderVault() };
    delete vault[this.vaultKey(providerId)];
    this.store.setProviderVault(vault);
  }

  private resolveApiKey(providerId: WebSearchProviderId): { apiKey?: string; source: 'vault' | 'env' | 'none' } {
    const fromVault = this.readVaultApiKey(providerId);
    if (fromVault) return { apiKey: fromVault, source: 'vault' };
    const catalog = WEB_SEARCH_PROVIDERS_CATALOG.find((p) => p.id === providerId);
    const fromEnv = catalog ? this.env()[catalog.envVarHint]?.trim() : undefined;
    if (fromEnv) return { apiKey: fromEnv, source: 'env' };
    return { source: 'none' };
  }

  getConfig(): WebSearchConfigRecord {
    const saved = this.store.getWebSearchConfig();
    return {
      provider: saved?.provider ?? DEFAULT_CONFIG.provider,
      defaultMode: saved?.defaultMode ?? DEFAULT_CONFIG.defaultMode,
      dailySearchBudget: saved?.dailySearchBudget ?? DEFAULT_CONFIG.dailySearchBudget,
      monthlyBudgetUsd: saved?.monthlyBudgetUsd ?? DEFAULT_CONFIG.monthlyBudgetUsd,
    };
  }

  private getRolledUsage(): WebSearchUsageRecord {
    const { date, month } = this.todayKeys();
    const saved = this.store.getWebSearchUsage();
    if (!saved) {
      return {
        date,
        month,
        searchesToday: 0,
        fetchesToday: 0,
        totalSearches: 0,
        totalFetches: 0,
        estimatedCostTodayUsd: 0,
        estimatedCostMonthUsd: 0,
      };
    }
    const sameDay = saved.date === date;
    const sameMonth = saved.month === month;
    return {
      date,
      month,
      searchesToday: sameDay ? saved.searchesToday : 0,
      fetchesToday: sameDay ? saved.fetchesToday : 0,
      totalSearches: saved.totalSearches,
      totalFetches: saved.totalFetches,
      estimatedCostTodayUsd: sameDay ? saved.estimatedCostTodayUsd : 0,
      estimatedCostMonthUsd: sameMonth ? saved.estimatedCostMonthUsd : 0,
    };
  }

  private recordUsage(kind: 'search' | 'fetch', costUsd: number): void {
    const next = this.getRolledUsage();
    if (kind === 'search') {
      next.searchesToday += 1;
      next.totalSearches += 1;
    } else {
      next.fetchesToday += 1;
      next.totalFetches += 1;
    }
    next.estimatedCostTodayUsd = Number((next.estimatedCostTodayUsd + costUsd).toFixed(6));
    next.estimatedCostMonthUsd = Number((next.estimatedCostMonthUsd + costUsd).toFixed(6));
    this.store.setWebSearchUsage(next);
  }

  isConfigured(providerId?: WebSearchProviderId): boolean {
    const target = providerId ?? this.getConfig().provider;
    if (this.providers.has('mock') && this.providers.get('mock')?.isMock) {
      return true;
    }
    const provider = this.providers.get(target);
    if (!provider) return false;
    return Boolean(this.resolveApiKey(target).apiKey);
  }

  getSettingsSummary(): WebSearchSettingsSummary {
    const cfg = this.getConfig();
    const usage = this.getRolledUsage();
    const activeKey = this.resolveApiKey(cfg.provider);
    const providers = WEB_SEARCH_PROVIDERS_CATALOG.map((entry) => {
      const resolved = this.resolveApiKey(entry.id);
      return {
        ...entry,
        configured: entry.status === 'supported' && Boolean(resolved.apiKey),
        keySource: resolved.source,
      };
    });
    const activeSupported = WEB_SEARCH_PROVIDERS_CATALOG.find((p) => p.id === cfg.provider)?.status === 'supported';
    const usageSummary: WebSearchUsageSummary = {
      ...usage,
      dailySearchBudget: cfg.dailySearchBudget,
      monthlyBudgetUsd: cfg.monthlyBudgetUsd,
    };
    return {
      provider: cfg.provider,
      configured: Boolean(activeSupported && activeKey.apiKey),
      keySource: activeKey.source,
      defaultMode: cfg.defaultMode,
      dailySearchBudget: cfg.dailySearchBudget,
      monthlyBudgetUsd: cfg.monthlyBudgetUsd,
      providers,
      usage: usageSummary,
    };
  }

  saveSettings(input: {
    provider?: WebSearchProviderId;
    apiKey?: string;
    defaultMode?: WebSearchMode;
    dailySearchBudget?: number;
    monthlyBudgetUsd?: number;
  }): WebSearchSettingsSummary {
    const prev = this.getConfig();
    const provider: WebSearchProviderId =
      input.provider && WEB_SEARCH_PROVIDERS_CATALOG.some((p) => p.id === input.provider)
        ? input.provider
        : prev.provider;
    const defaultMode: WebSearchMode =
      input.defaultMode && ['auto', 'force', 'deep_research', 'off'].includes(input.defaultMode)
        ? input.defaultMode
        : prev.defaultMode;
    const dailySearchBudget =
      typeof input.dailySearchBudget === 'number' && Number.isFinite(input.dailySearchBudget)
        ? Math.max(1, Math.min(5000, Math.round(input.dailySearchBudget)))
        : prev.dailySearchBudget;
    const monthlyBudgetUsd =
      typeof input.monthlyBudgetUsd === 'number' && Number.isFinite(input.monthlyBudgetUsd)
        ? Math.max(0.5, Math.min(1000, Number(input.monthlyBudgetUsd.toFixed(2))))
        : prev.monthlyBudgetUsd;

    if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const catalog = WEB_SEARCH_PROVIDERS_CATALOG.find((p) => p.id === provider);
      if (catalog?.status !== 'supported') {
        throw new Error(`${catalog?.name || provider} 尚未启用，当前优先支持 Exa`);
      }
      this.writeVaultApiKey(provider, input.apiKey.trim());
    }

    this.store.setWebSearchConfig({
      provider,
      defaultMode,
      dailySearchBudget,
      monthlyBudgetUsd,
    });
    return this.getSettingsSummary();
  }

  removeApiKey(providerId?: WebSearchProviderId): WebSearchSettingsSummary {
    const target = providerId ?? this.getConfig().provider;
    this.removeVaultApiKey(target);
    return this.getSettingsSummary();
  }

  async testConnection(input: { provider?: WebSearchProviderId; apiKey?: string; signal?: AbortSignal } = {}): Promise<{
    ok: boolean;
    provider: WebSearchProviderId;
    latencyMs: number;
    message: string;
  }> {
    const cfg = this.getConfig();
    const providerId = input.provider ?? cfg.provider;
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`搜索服务 ${providerId} 暂未接入，当前支持 Exa`);
    }
    const key = input.apiKey?.trim() || this.resolveApiKey(providerId).apiKey;
    if (!key) {
      throw new Error('未配置搜索 API Key，请先填写并保存');
    }
    const res = await provider.testConnection(key, input.signal);
    return { ...res, provider: providerId };
  }

  /** Records which URLs a run's web_search returned; web_fetch may open them in that run (and its continuations). */
  rememberSources(runKey: string, urls: readonly string[]): void {
    const known = this.runSources.get(runKey) ?? new Set<string>();
    for (const url of urls.slice(0, 50)) known.add(canonicalizeUrl(url));
    this.runSources.delete(runKey);
    this.runSources.set(runKey, known);
    while (this.runSources.size > MAX_TRACKED_RUNS) {
      const oldest = this.runSources.keys().next().value;
      if (oldest === undefined) break;
      this.runSources.delete(oldest);
    }
  }

  /** Whether web_fetch may open `url` for a run: see isFetchAuthorized. */
  canFetch(url: string, userText: string, runKeys: readonly (string | undefined)[]): boolean {
    const known = new Set<string>();
    for (const key of runKeys) if (key) for (const item of this.runSources.get(key) ?? []) known.add(item);
    return isFetchAuthorized(url, userText, known);
  }

  /** What a run may still do (shown to the model so it plans its last searches instead of hitting the limit). */
  runAllowanceLeft(runKey: string | undefined): { searches: number; fetches: number } {
    const usage = (runKey && this.runUsage.get(runKey)) || { searches: 0, fetches: 0 };
    return { searches: Math.max(0, MAX_SEARCHES_PER_RUN - usage.searches), fetches: Math.max(0, MAX_FETCHES_PER_RUN - usage.fetches) };
  }

  /** Counts a search or fetch against its run; throws a WebSearchLimitError once the run has used its share. */
  private takeRunAllowance(runKey: string | undefined, kind: 'search' | 'fetch'): void {
    if (!runKey) return;
    const usage = this.runUsage.get(runKey) ?? { searches: 0, fetches: 0 };
    if (kind === 'search' && usage.searches >= MAX_SEARCHES_PER_RUN) {
      throw new WebSearchLimitError(`本轮已搜索 ${MAX_SEARCHES_PER_RUN} 次，请基于已找到的来源回答`);
    }
    if (kind === 'fetch' && usage.fetches >= MAX_FETCHES_PER_RUN) {
      throw new WebSearchLimitError(`本轮已阅读 ${MAX_FETCHES_PER_RUN} 个网页，请基于已读内容回答`);
    }
    if (kind === 'search') usage.searches += 1; else usage.fetches += 1;
    this.runUsage.delete(runKey);
    this.runUsage.set(runKey, usage);
    while (this.runUsage.size > MAX_TRACKED_RUNS) {
      const oldest = this.runUsage.keys().next().value;
      if (oldest === undefined) break;
      this.runUsage.delete(oldest);
    }
  }

  private withinBudget(): boolean {
    try { this.assertWithinBudget(); return true; } catch { return false; }
  }

  private assertWithinBudget(): void {
    const cfg = this.getConfig();
    const usage = this.getRolledUsage();
    if (usage.searchesToday + this.reservedSearches >= cfg.dailySearchBudget) {
      throw new Error(`已达到今日联网搜索预算上限（${cfg.dailySearchBudget} 次），可在设置中调整预算`);
    }
    if (usage.estimatedCostMonthUsd >= cfg.monthlyBudgetUsd) {
      throw new Error(`已达到本月联网搜索费用预算上限（$${cfg.monthlyBudgetUsd}），可在设置中调整预算`);
    }
  }

  async search(request: WebSearchRequest & { runKey?: string }): Promise<WebSearchResponse> {
    const startedAt = Date.now();
    const query = sanitizeSearchQuery(request.query);
    const limit = Math.min(10, Math.max(1, request.limit ?? 6));
    const cfg = this.getConfig();

    const mockProvider = this.providers.get('mock');
    const activeProvider = mockProvider?.isMock ? mockProvider : this.providers.get(cfg.provider);
    if (!activeProvider) {
      throw new Error(`当前所选搜索服务（${cfg.provider}）暂未启用，请在设置中切换到 Exa`);
    }
    const apiKey = activeProvider.isMock ? 'mock-test-key' : this.resolveApiKey(cfg.provider).apiKey;
    if (!apiKey) {
      throw new Error('联网搜索尚未配置 API Key，请前往「设置 › 联网搜索」配置 Exa API Key');
    }

    const cacheKey = JSON.stringify([
      activeProvider.id, query.toLowerCase(), limit, request.topic ?? 'general', request.recencyDays ?? null,
      request.includeDomains ?? [], request.excludeDomains ?? [], Boolean(request.includeText),
    ]);
    const persistedKey = 'websearch:q:' + hashKey(cacheKey);
    const hit = (value: WebSearchResponse): WebSearchResponse => ({ ...value, cached: true, elapsedMs: Date.now() - startedAt });
    const memory = this.searchCache.get(cacheKey);
    if (memory && memory.expiresAt > Date.now()) return hit(memory.value);
    const persisted = this.store.getExternalCache<WebSearchResponse>(persistedKey);
    if (persisted?.results) {
      this.remember(this.searchCache, cacheKey, persisted, VOLATILE_QUERY.test(query) ? VOLATILE_SEARCH_TTL_MS : SEARCH_CACHE_TTL_MS);
      return hit(persisted);
    }
    // The same query from parallel tool calls or another open tab shares one provider request.
    const pending = this.inflightSearches.get(cacheKey);
    if (pending) return hit(await untilAborted(pending, request.signal));

    this.takeRunAllowance(request.runKey, 'search');
    this.assertWithinBudget();
    this.reservedSearches += 1;
    const job = (async () => {
      try {
        // The shared request has its own timeout instead of the first caller's signal.
        const raw = await this.searchGate.run(() => activeProvider.search({ ...request, query, limit, signal: AbortSignal.timeout(20_000) }, apiKey));
        const deduped = this.dedupeAndRank(raw.items, limit);
        const accessedAt = new Date().toISOString();
        const citations: WebSourceCitation[] = deduped.map((item) => ({
          id: stableCitationId(item.url), title: item.title, url: item.url, domain: item.domain,
          snippet: item.snippet.slice(0, 260), publishedDate: item.publishedDate, updatedDate: item.updatedDate,
          accessedAt, provider: activeProvider.id, readFull: false,
        }));
        if (!activeProvider.isMock) this.recordUsage('search', raw.estimatedCostUsd);
        const response: WebSearchResponse = {
          provider: activeProvider.id, query, results: deduped, citations, cached: false,
          elapsedMs: Date.now() - startedAt, estimatedCostUsd: raw.estimatedCostUsd,
          ...(activeProvider.isMock ? { isMock: true } : {}),
        };
        const ttl = VOLATILE_QUERY.test(query) ? VOLATILE_SEARCH_TTL_MS : SEARCH_CACHE_TTL_MS;
        this.remember(this.searchCache, cacheKey, response, ttl);
        // Persisted so a Durable Object restart (deploys, eviction) does not pay for the same search again.
        if (deduped.length) { try { this.store.setExternalCache(persistedKey, response, ttl); } catch { /* cache only */ } }
        return response;
      } finally {
        this.reservedSearches -= 1;
      }
    })();
    this.inflightSearches.set(cacheKey, job);
    job.catch(() => {}).finally(() => this.inflightSearches.delete(cacheKey));
    return untilAborted(job, request.signal);
  }

  /**
   * Several phrasings of one information need, in parallel (Onyx's multi-query search). One failed query does
   * not fail the call; results are interleaved round-robin and de-duplicated so every phrasing contributes.
   */
  async searchMany(queries: readonly string[], request: Omit<WebSearchRequest, 'query'> & { runKey?: string }): Promise<{
    responses: WebSearchResponse[]; results: WebSearchItem[]; citations: WebSourceCitation[]; failures: { query: string; error: string }[];
  }> {
    const unique = [...new Set(queries.map((item) => item.trim()).filter(Boolean))].slice(0, 3);
    const settled = await Promise.allSettled(unique.map((query) => this.search({ ...request, query })));
    const responses: WebSearchResponse[] = [];
    const failures: { query: string; error: string }[] = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled') responses.push(outcome.value);
      else failures.push({ query: unique[index], error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) });
    });
    if (!responses.length) {
      request.signal?.throwIfAborted();
      const limit = failures.find((failure) => /本轮已搜索/.test(failure.error));
      throw new Error(limit ? limit.error : failures.length ? `联网搜索失败：${failures[0].error}` : '没有可用的检索词');
    }
    const limit = Math.min(12, Math.max(1, request.limit ?? 6) * Math.max(1, responses.length));
    const results: WebSearchItem[] = [];
    const citations: WebSourceCitation[] = [];
    const seen = new Set<string>();
    for (let rank = 0; results.length < limit; rank++) {
      let added = false;
      for (const response of responses) {
        const item = response.results[rank];
        if (!item) continue;
        added = true;
        const key = canonicalizeUrl(item.url);
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(item);
        const citation = response.citations.find((cite) => cite.url === item.url);
        if (citation) citations.push(citation);
        if (results.length >= limit) break;
      }
      if (!added) break;
    }
    return { responses, results, citations, failures };
  }

  private remember<T>(cache: Map<string, { expiresAt: number; value: T }>, key: string, value: T, ttlMs: number): void {
    cache.delete(key);
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, { expiresAt: Date.now() + ttlMs, value });
  }

  async fetchPage(request: WebFetchRequest & { runKey?: string }, fetchImpl?: typeof fetch): Promise<WebFetchResult> {
    const safeUrl = assertSafePublicUrl(request.url).toString();
    const canonical = canonicalizeUrl(safeUrl);
    const maxChars = Math.min(40_000, Math.max(1_000, request.maxChars ?? 18_000));
    const cacheKey = `${canonical}|${maxChars}`;
    const persistedKey = 'websearch:p:' + hashKey(cacheKey);
    const memory = this.fetchCache.get(cacheKey);
    if (memory && memory.expiresAt > Date.now()) return { ...memory.value, cached: true };
    const persisted = this.store.getExternalCache<WebFetchResult>(persistedKey);
    if (persisted?.content !== undefined) {
      this.remember(this.fetchCache, cacheKey, persisted, FETCH_CACHE_TTL_MS);
      return { ...persisted, cached: true };
    }
    const pending = this.inflightFetches.get(cacheKey);
    if (pending) return { ...(await untilAborted(pending, request.signal)), cached: true };
    this.takeRunAllowance(request.runKey, 'fetch');
    const job = this.fetchGate.run(() => this.fetchUncached({ ...request, signal: AbortSignal.timeout(25_000) }, safeUrl, maxChars, fetchImpl))
      .then((result) => {
        this.remember(this.fetchCache, cacheKey, result, FETCH_CACHE_TTL_MS);
        if (!result.isMock && result.content.length <= PERSISTED_PAGE_MAX_CHARS) {
          try { this.store.setExternalCache(persistedKey, result, FETCH_CACHE_TTL_MS); } catch { /* cache only */ }
        }
        return result;
      });
    this.inflightFetches.set(cacheKey, job);
    job.catch(() => {}).finally(() => this.inflightFetches.delete(cacheKey));
    return untilAborted(job, request.signal);
  }

  private async fetchUncached(request: WebFetchRequest, safeUrl: string, maxChars: number, fetchImpl?: typeof fetch): Promise<WebFetchResult> {
    const mockProvider = this.providers.get('mock');
    if (mockProvider?.isMock && mockProvider.fetchPage) {
      const mocked = await mockProvider.fetchPage({ ...request, url: safeUrl, maxChars }, 'mock-test-key');
      if (mocked) return mocked;
    }

    // Exa /contents is the paid fallback when a direct fetch is blocked (anti-bot) or returns an empty JS shell.
    // It counts against the same budget as searches.
    let paidCost = 0;
    const viaExa = async (): Promise<WebFetchResult | null> => {
      const cfg = this.getConfig();
      const exa = this.providers.get(cfg.provider);
      const apiKey = this.resolveApiKey(cfg.provider).apiKey;
      if (!exa?.fetchPage || !apiKey || !this.withinBudget()) return null;
      const fetched = await exa.fetchPage({ ...request, url: safeUrl, maxChars }, apiKey).catch(() => null);
      paidCost += EXA_CONTENTS_COST_USD;
      return fetched;
    };

    let result: WebFetchResult | null = null;
    try {
      result = await fetchReadableWebPage({ ...request, url: safeUrl, maxChars }, fetchImpl ?? this.fetchImpl, this.hostGuard);
    } catch (directError) {
      result = await viaExa();
      if (!result) {
        if (paidCost) this.recordUsage('fetch', paidCost);
        throw directError;
      }
    }

    if (result.content.length < 180 && result.citation.provider !== 'exa') {
      const enriched = await viaExa();
      if (enriched && enriched.content.length > result.content.length) result = enriched;
    }

    this.recordUsage('fetch', paidCost);
    return result;
  }

  private dedupeAndRank(items: readonly WebSearchItem[], limit: number): WebSearchItem[] {
    const byCanonical = new Map<string, WebSearchItem>();
    for (const item of items) {
      const canonical = canonicalizeUrl(item.url);
      if (!byCanonical.has(canonical)) {
        byCanonical.set(canonical, {
          ...item,
          domain: item.domain || extractDomain(item.url),
        });
      }
    }
    const ranked = [...byCanonical.values()].map((item, idx) => {
      const baseScore = typeof item.score === 'number' ? item.score : Math.max(0.1, 1 - idx * 0.08);
      const authority = sourceAuthorityBoost(item.domain);
      const datedBoost = item.publishedDate ? 0.06 : 0;
      return { item, rankScore: baseScore + authority + datedBoost };
    });
    ranked.sort((a, b) => b.rankScore - a.rankScore);
    return ranked.slice(0, limit).map((entry) => entry.item);
  }
}
