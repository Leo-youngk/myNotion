import type { ChatThread, Page, SearchResultItem } from '../types/workspace';
import { normalizeSearchText } from './workspaceLogic';

export function buildTitleIndex(pages: readonly Page[], threads: readonly ChatThread[]) {
  return [
    ...pages.filter((page) => !page.deletedAt).map((page) => ({
      kind: 'page' as const, id: page.id, title: page.title || '无标题', icon: page.icon,
      updatedAt: page.updatedAt, normalized: normalizeSearchText(page.title),
    })),
    ...threads.map((thread) => ({
      kind: 'thread' as const, id: thread.id, title: thread.title || '新对话', icon: null,
      updatedAt: thread.updatedAt, normalized: normalizeSearchText(thread.title),
    })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function searchTitles(index: ReturnType<typeof buildTitleIndex>, query: string, filter: 'all' | 'page' | 'thread'): SearchResultItem[] {
  const normalized = normalizeSearchText(query).trim();
  if (!normalized) return [];
  const results: SearchResultItem[] = [];
  for (const item of index) {
    if ((filter === 'all' || filter === item.kind) && item.normalized.includes(normalized)) {
      const { normalized: _, ...result } = item;
      results.push({ ...result, matchedInTitle: true });
      if (results.length === 30) break;
    }
  }
  return results;
}
