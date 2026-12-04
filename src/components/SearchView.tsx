import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PageIcon } from './PageIcon';
import { Search, X } from 'lucide-react';
import type { ChatThread, Page, RecentItem, SearchResultItem } from '../types/workspace';
import { buildTitleIndex, searchTitles } from '../lib/titleSearch';
import { api } from '../lib/api';
import { splitHighlightSegments } from '../lib/workspaceLogic';
import { usePersistedScroll } from '../lib/hooks';
import { NotionChatBubbleIcon, NotionPageIcon } from './NotionIcons';

interface SearchViewProps {
  initialQuery: string;
  recent: RecentItem[];
  pages: Page[];
  threads: ChatThread[];
  onQueryChange: (q: string) => void;
  onClose: () => void;
  onOpenPage: (pageId: string) => void;
  onOpenThread: (threadId: string) => void;
}

const HighlightText: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const parts = splitHighlightSegments(text, query);
  return (
    <>
      {parts.map((seg, i) =>
        seg.match ? (
          <mark
            key={i}
            className="bg-amber-400/30 dark:bg-amber-300/25 text-inherit rounded-[3px] px-0.5"
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
};

export const SearchView: React.FC<SearchViewProps> = ({
  initialQuery,
  recent,
  pages,
  threads,
  onQueryChange,
  onClose,
  onOpenPage,
  onOpenThread,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const restoredForQueryRef = useRef<string | null>(null);
  const initialQueryRef = useRef(initialQuery);
  const [indexVersion, setIndexVersion] = useState(0);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    const refresh = () => setIndexVersion((version) => version + 1);
    window.addEventListener('mynotion:workspace-index', refresh);
    return () => window.removeEventListener('mynotion:workspace-index', refresh);
  }, []);
  const [filter, setFilter] = useState<'all' | 'page' | 'thread'>('all');
  const [titleMatches, setTitleMatches] = useState<SearchResultItem[]>([]);
  const [contentMatches, setContentMatches] = useState<SearchResultItem[]>([]);
  const [searching, setSearching] = useState(false);
  const titleIndex = useMemo(() => buildTitleIndex(pages, threads), [pages, threads]);
  // Scoped to this search session and invalidated by every workspace-index update.
  const resultCache = useMemo(() => new Map<string, { titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] }>(), [titleIndex, indexVersion]);
  const { ref: scrollRef, onScroll: persistScroll } = usePersistedScroll<HTMLElement>('notion_scroll_search');

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (query === initialQueryRef.current && restoredForQueryRef.current !== query) {
      if (titleMatches.length > 0 || contentMatches.length > 0) {
        restoredForQueryRef.current = query;
        try {
          const saved = Number(sessionStorage.getItem('notion_scroll_search') || '0');
          if (saved > 0) el.scrollTop = saved;
        } catch {
          // ignore
        }
      }
    }
  }, [query, titleMatches.length, contentMatches.length, scrollRef]);

  useEffect(() => {
    if (query !== initialQueryRef.current || filter !== 'all') {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
  }, [query, filter, scrollRef]);

  useEffect(() => {
    onQueryChange(query);
    if (!query.trim()) {
      setTitleMatches([]);
      setContentMatches([]);
      setSearching(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const key = JSON.stringify([filter, query.trim()]);
    const cached = resultCache.get(key);
    setTitleMatches(cached?.titleMatches ?? searchTitles(titleIndex, query, filter));
    setContentMatches(cached?.contentMatches ?? []);
    setSearching(!cached);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.search(query.trim(), filter, controller.signal);
        if (!cancelled) {
          resultCache.delete(key);
          resultCache.set(key, res);
          if (resultCache.size > 20) resultCache.delete(resultCache.keys().next().value!);
          setTitleMatches(res.titleMatches);
          setContentMatches(res.contentMatches);
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          // Offline/error still leaves the known title results usable.
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 150);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, filter, onQueryChange, resultCache, titleIndex]);

  const handleSelect = (item: { kind: 'page' | 'thread'; id: string }) => {
    if (item.kind === 'page') onOpenPage(item.id);
    else onOpenThread(item.id);
  };

  return (
    <div
      data-glass-backdrop=""
      className="flex-1 flex flex-col h-full bg-[#FFFFFF] dark:bg-[#191919]"
    >
      {/* Header */}
      <header
        data-ui-header
        className="shrink-0 px-3.5 sm:px-5 pb-2.5 border-b border-black/[0.06] dark:border-white/[0.07]"
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 8px))' }}
      >
        {/* iOS search bar: field + 取消 on one row (no duplicate back button) */}
        <div className="flex items-center gap-2">
          <div
            data-glass-static=""
            className="notion-glass-field relative flex-1 min-w-0 flex items-center h-11 rounded-full"
          >
            <Search className="w-[18px] h-[18px] absolute z-10 left-3.5 text-[#787774] dark:text-[#8E8C87] pointer-events-none" />
            <input
              type="text"
              role="searchbox"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
              placeholder="搜索页面和对话"
              aria-label="搜索工作区"
              className="relative z-10 w-full h-11 pl-10 pr-10 rounded-full bg-transparent text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#9B9A97] dark:placeholder:text-[#8E8C87] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="清除搜索词"
                className="absolute z-10 right-2 w-8 h-8 rounded-full flex items-center justify-center text-[#787774] dark:text-[#ABA9A4]"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="notion-press shrink-0 h-11 pl-1.5 pr-1 rounded-xl text-[16px] text-[#191919] dark:text-[#EBEBEB] hover:opacity-70"
          >
            取消
          </button>
        </div>

        {/* Filter Tabs: 全部 / 页面 / 对话 */}
        <div className="flex items-center gap-5 mt-3 px-1" role="tablist" aria-label="搜索筛选">
          {[
            { id: 'all' as const, label: '全部' },
            { id: 'page' as const, label: '页面' },
            { id: 'thread' as const, label: '对话' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={filter === tab.id}
              onClick={() => setFilter(tab.id)}
              className={`pb-1.5 text-[14.5px] font-medium border-b-2 transition-colors whitespace-nowrap ${
                filter === tab.id
                  ? 'border-[#191919] dark:border-[#EBEBEB] text-[#191919] dark:text-[#EBEBEB]'
                  : 'border-transparent text-[#787774] dark:text-[#8E8C87] hover:text-[#191919] dark:hover:text-[#EBEBEB]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      {/* Results List */}
      <main
        ref={scrollRef}
        onScroll={persistScroll}
        className="notion-scroll flex-1 px-3 sm:px-5 pt-3"
        style={{ paddingBottom: 'calc(var(--dock-bottom) + 20px)' }}
      >
        {!query.trim() ? (
          <div>
            <div className="px-2 py-1.5 text-[13px] font-medium text-[#777773] dark:text-[#8E8C87]">
              最近访问
            </div>
            <div className="space-y-0.5">
              {recent
                .filter((r) => filter === 'all' || r.kind === filter)
                .map((item) => (
                  <button
                    key={`${item.kind}-${item.targetId}`}
                    type="button"
                    onClick={() => handleSelect({ kind: item.kind, id: item.targetId })}
                    className="notion-press w-full min-h-[45px] px-2.5 py-2 rounded-[10px] flex items-center gap-3 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  >
                    <span className="shrink-0 w-5 h-5 flex items-center justify-center text-[#777773] dark:text-[#8E8C87]">
                      {item.kind === 'thread' ? (
                        <NotionChatBubbleIcon className="w-[18px] h-[18px]" />
                      ) : item.icon ? (
                        <PageIcon icon={item.icon} size={18} />
                      ) : (
                        <NotionPageIcon className="w-[18px] h-[18px]" />
                      )}
                    </span>
                    <span className="text-[16px] truncate">{item.title}</span>
                  </button>
                ))}
            </div>
          </div>
        ) : searching && titleMatches.length === 0 && contentMatches.length === 0 ? (
          <p className="px-2 py-6 text-[14.5px] text-[#777773] dark:text-[#8E8C87]">正在检索…</p>
        ) : titleMatches.length === 0 && contentMatches.length === 0 ? (
          <p className="px-2 py-8 text-[14.5px] text-[#777773] dark:text-[#8E8C87]">
            未找到与“{query}”匹配的页面或对话。
          </p>
        ) : (
          <div className="space-y-5">
            {titleMatches.length > 0 && (
              <section aria-label="标题匹配">
                <div className="space-y-0.5">
                  {titleMatches.map((item) => (
                    <button
                      key={`t-${item.kind}-${item.id}`}
                      type="button"
                      onClick={() => handleSelect(item)}
                      className="notion-press w-full min-h-[45px] px-2.5 py-2 rounded-[10px] flex items-center gap-3 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                    >
                      <span className="shrink-0 w-5 h-5 flex items-center justify-center text-[#777773] dark:text-[#8E8C87]">
                        {item.kind === 'thread' ? (
                          <NotionChatBubbleIcon className="w-[18px] h-[18px]" />
                        ) : item.icon ? (
                          <PageIcon icon={item.icon} size={18} />
                        ) : (
                          <NotionPageIcon className="w-[18px] h-[18px]" />
                        )}
                      </span>
                      <span className="text-[16px] truncate">
                        <HighlightText text={item.title} query={query} />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {contentMatches.length > 0 && (
              <section aria-label="正文匹配">
                <div className="px-2.5 py-1.5 text-[13px] font-medium text-[#777773] dark:text-[#8E8C87]">
                  正文匹配
                </div>
                <div className="space-y-1">
                  {contentMatches.map((item) => (
                    <button
                      key={`c-${item.kind}-${item.id}`}
                      type="button"
                      onClick={() => handleSelect(item)}
                      className="notion-press w-full px-2.5 py-2.5 rounded-[10px] flex flex-col gap-1 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="shrink-0 w-4 h-4 flex items-center justify-center text-[#777773] dark:text-[#8E8C87]">
                          {item.kind === 'thread' ? (
                            <NotionChatBubbleIcon className="w-4 h-4" />
                          ) : item.icon ? (
                            <PageIcon icon={item.icon} size={16} />
                          ) : (
                            <NotionPageIcon className="w-4 h-4" />
                          )}
                        </span>
                        <span className="text-[15.5px] font-medium truncate">{item.title}</span>
                      </div>
                      {item.snippet && (
                        <p className="pl-6 text-[13.5px] leading-[1.45] text-[#777773] dark:text-[#ABA9A4] line-clamp-2">
                          <HighlightText text={item.snippet} query={query} />
                        </p>
                      )}
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </main>
    </div>
  );
};
