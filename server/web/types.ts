import type {
  WebSearchMode,
  WebSearchProviderId,
  WebSourceCitation,
} from '../../src/types/workspace';

export interface WebSearchRequest {
  query: string;
  limit?: number;
  topic?: 'general' | 'news' | 'finance' | 'tech' | 'research';
  recencyDays?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  includeText?: boolean;
  signal?: AbortSignal;
}

export interface WebSearchItem {
  title: string;
  url: string;
  domain: string;
  snippet: string;
  text?: string;
  publishedDate?: string;
  updatedDate?: string;
  author?: string;
  score?: number;
}

export interface WebSearchResponse {
  provider: string;
  query: string;
  results: WebSearchItem[];
  citations: WebSourceCitation[];
  cached: boolean;
  elapsedMs: number;
  estimatedCostUsd: number;
  isMock?: boolean;
}

export interface WebFetchRequest {
  url: string;
  maxChars?: number;
  signal?: AbortSignal;
}

export interface WebFetchResult {
  url: string;
  finalUrl: string;
  domain: string;
  title: string;
  content: string;
  totalChars: number;
  truncated: boolean;
  publishedDate?: string;
  updatedDate?: string;
  contentType: string;
  accessedAt: string;
  cached: boolean;
  elapsedMs: number;
  citation: WebSourceCitation;
  isMock?: boolean;
}

export interface SearchProvider {
  readonly id: string;
  readonly name: string;
  readonly isMock?: boolean;
  search(request: WebSearchRequest, apiKey: string): Promise<{ items: WebSearchItem[]; estimatedCostUsd: number }>;
  fetchPage?(request: WebFetchRequest, apiKey: string): Promise<WebFetchResult | null>;
  testConnection(apiKey: string, signal?: AbortSignal): Promise<{ ok: boolean; latencyMs: number; message: string }>;
}

export interface WebSearchConfigRecord {
  provider: WebSearchProviderId;
  defaultMode: WebSearchMode;
  dailySearchBudget: number;
  monthlyBudgetUsd: number;
}

export interface WebSearchUsageRecord {
  date: string;
  month: string;
  searchesToday: number;
  fetchesToday: number;
  totalSearches: number;
  totalFetches: number;
  estimatedCostTodayUsd: number;
  estimatedCostMonthUsd: number;
}
