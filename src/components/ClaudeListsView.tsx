import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUp, ChevronRight, Plus, Search, X } from 'lucide-react';
import type { ChatThread, Page } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';
import { ClaudeFilterIcon, ClaudeMenuIcon } from './ClaudeIcons';
import { PageIcon } from './PageIcon';
import { AiActivityIndicator } from './AiActivityIndicator';
import { useLongPress } from '../lib/longPress';

export function formatClaudeRelativeDate(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const now = Date.now();
  const diffMs = Math.max(0, now - ts);
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay <= 7) return `${diffDay}天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

interface ClaudeChatsListViewProps {
  threads: ChatThread[];
  showSidebarToggle?: boolean;
  onOpenSidebar?: () => void;
  onSelectThread: (thread: ChatThread) => void;
  onStartNewChat: (initialPrompt?: string) => void;
  onOpenSearch: () => void;
  /** Long press / right click: rename, pin, move or delete. */
  onThreadActions?: (thread: ChatThread) => void;
}

/** Exact replica of Screenshot 3: `对话` list view with floating top pills and bottom `开始新对话` pill bar */
export function ClaudeChatsListView({
  threads,
  showSidebarToggle,
  onOpenSidebar,
  onSelectThread,
  onStartNewChat,
  onOpenSearch,
  onThreadActions,
}: ClaudeChatsListViewProps) {
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState('');
  const pressProps = useLongPress<ChatThread>((thread) => onThreadActions?.(thread));

  const visibleThreads = useMemo(() => {
    const list = pinnedOnly ? threads.filter((t) => t.pinned) : threads;
    return list;
  }, [threads, pinnedOnly]);

  const handleQuickSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickPrompt.trim();
    setQuickPrompt('');
    onStartNewChat(trimmed || undefined);
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--surface-canvas)] text-[var(--text-primary)]">
      {/* Top Floating Circular Controls */}
      <header
        className="shrink-0 px-4 sm:px-6 pb-2 flex items-center justify-between gap-2"
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 10px))' }}
      >
        <div>
          {showSidebarToggle && onOpenSidebar && (
            <button
              type="button"
              onClick={onOpenSidebar}
              aria-label="打开菜单"
              className="claude-circle-btn"
            >
              <ClaudeMenuIcon />
            </button>
          )}
        </div>

        <div className="claude-pill-capsule">
          <button
            type="button"
            onClick={onOpenSearch}
            aria-label="搜索对话"
            className="w-9 h-9 rounded-full flex items-center justify-center hover:bg-[var(--surface-hover)] transition-colors"
          >
            <Search className="w-[17px] h-[17px]" strokeWidth={1.85} />
          </button>
          <button
            type="button"
            onClick={() => setPinnedOnly((v) => !v)}
            aria-label={pinnedOnly ? '显示全部对话' : '仅看置顶'}
            title={pinnedOnly ? '显示全部对话' : '仅看置顶'}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
              pinnedOnly
                ? 'bg-[var(--surface-tile)] text-[var(--accent-brand)]'
                : 'hover:bg-[var(--surface-hover)]'
            }`}
          >
            <ClaudeFilterIcon />
          </button>
        </div>
      </header>

      {/* Scrollable Clean Chat List */}
      <div className="flex-1 overflow-y-auto px-5 sm:px-8 pt-2 pb-4">
        <div className="max-w-[680px] mx-auto">
          <div className="flex items-center justify-between mb-3">
            <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              对话
            </h1>
            {pinnedOnly && (
              <button
                type="button"
                onClick={() => setPinnedOnly(false)}
                className="text-[12.5px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <span>仅置顶</span>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {visibleThreads.length === 0 ? (
            <p className="py-16 text-center text-[14.5px] text-[var(--text-tertiary)]">
              {pinnedOnly ? '还没有置顶对话' : '还没有历史对话'}
            </p>
          ) : (
            <div className="space-y-0.5">
              {visibleThreads.map((thread) => (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onSelectThread(thread)}
                  {...pressProps(thread)}
                  className="w-full py-3.5 px-2.5 -mx-2.5 rounded-xl flex items-center justify-between gap-4 text-left hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] active:scale-[0.988] transition-[background-color,transform] duration-150"
                >
                  <span className="min-w-0 flex items-center gap-2">
                    <span className="text-[15.5px] text-[var(--text-primary)] truncate">
                      {thread.title || '新对话'}
                    </span>
                    {thread.state === 'streaming' && <AiActivityIndicator compact />}
                  </span>
                  <span className="text-[13.5px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
                    {formatClaudeRelativeDate(thread.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Floating Pill Composer (`+ 开始新对话`) */}
      <div className="shrink-0 px-4 sm:px-6 pt-2" style={{ paddingBottom: 'calc(var(--chrome-safe-bottom, 0px) + 10px)' }}>
        <form
          onSubmit={handleQuickSubmit}
          className="max-w-[680px] mx-auto h-[52px] rounded-full bg-[var(--surface-composer)] border border-[var(--border-subtle)] focus-within:border-[var(--border-strong)] shadow-[0_2px_14px_rgba(0,0,0,0.045)] focus-within:shadow-[0_4px_18px_rgba(0,0,0,0.08)] px-2 flex items-center gap-2 transition-[border-color,box-shadow] duration-150"
        >
          <button
            type="button"
            onClick={() => onStartNewChat()}
            aria-label="新对话"
            className="w-[34px] h-[34px] rounded-full bg-[var(--surface-tile)] text-[var(--text-primary)] flex items-center justify-center shrink-0 hover:bg-[var(--surface-pressed)] active:scale-95 transition-[background-color,transform] duration-150"
          >
            <Plus className="w-[18px] h-[18px]" strokeWidth={2} />
          </button>
          <input
            type="text"
            value={quickPrompt}
            onChange={(e) => setQuickPrompt(e.target.value)}
            placeholder="开始新对话"
            className="flex-1 min-w-0 bg-transparent text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />
          <button
            type="submit"
            aria-label="开始对话"
            className="w-[36px] h-[36px] rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] flex items-center justify-center shrink-0 active:scale-90 transition-transform duration-150"
          >
            <ArrowUp className="w-[17px] h-[17px]" strokeWidth={2.3} />
          </button>
        </form>
      </div>
    </div>
  );
}

interface ClaudeNotesListViewProps {
  pages: Page[];
  activePageId?: string | null;
  showSidebarToggle?: boolean;
  onOpenSidebar?: () => void;
  onOpenPage: (pageId: string) => void;
  onCreatePage: (parentId?: string | null) => void;
  onOpenSearch: () => void;
  /** Long press / right click: favorite, new subpage, move, trash. */
  onPageActions?: (page: Page) => void;
}

/** 4th Tab (`笔记`): Matching Claude clean flat list + bottom-right solid black `+` FAB */
export function ClaudeNotesListView({
  pages,
  activePageId,
  showSidebarToggle,
  onOpenSidebar,
  onOpenPage,
  onCreatePage,
  onOpenSearch,
  onPageActions,
}: ClaudeNotesListViewProps) {
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const pressProps = useLongPress<Page>((page) => onPageActions?.(page));
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const activePages = useMemo(() => pages.filter((p) => !p.deletedAt), [pages]);
  const childrenByParent = useMemo(() => {
    const map = new Map<string, Page[]>();
    for (const p of activePages) {
      const key = p.parentId || '__root__';
      const arr = map.get(key) || [];
      arr.push(p);
      map.set(key, arr);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return map;
  }, [activePages]);

  const rootPages = useMemo(() => {
    if (favoritesOnly) {
      return activePages
        .filter((p) => p.favorite)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return childrenByParent.get('__root__') || [];
  }, [activePages, childrenByParent, favoritesOnly]);

  const renderNode = (page: Page, depth = 0): React.ReactNode => {
    const children = favoritesOnly ? [] : childrenByParent.get(page.id) || [];
    const hasChildren = children.length > 0;
    const isExpanded = Boolean(expandedIds[page.id]);
    const isSelected = activePageId === page.id;

    return (
      <div key={page.id}>
        <div
          className={`group flex items-center gap-2 py-3 px-2.5 -mx-2.5 rounded-xl transition-[background-color,transform] duration-150 active:scale-[0.988] ${
            isSelected
              ? 'bg-[var(--surface-tile)]'
              : 'hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)]'
          }`}
          style={{ paddingLeft: `${10 + depth * 18}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={() => setExpandedIds((prev) => ({ ...prev, [page.id]: !prev[page.id] }))}
              aria-label={isExpanded ? '折叠子页面' : '展开子页面'}
              className="w-6 h-6 rounded-md flex items-center justify-center text-[var(--text-tertiary)] hover:bg-[var(--surface-pressed)] shrink-0 transition-colors"
            >
              <ChevronRight
                className={`w-3.5 h-3.5 transition-transform duration-150 ${isExpanded ? 'rotate-90' : ''}`}
              />
            </button>
          ) : (
            <span className="w-1 shrink-0" />
          )}

          <button
            type="button"
            onClick={() => onOpenPage(page.id)}
            {...pressProps(page)}
            className="flex-1 min-w-0 flex items-center justify-between gap-3 text-left"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <PageIcon icon={page.icon} className="w-4 h-4 shrink-0" />
              <span className="text-[15.5px] text-[var(--text-primary)] truncate">
                {page.title || '无标题'}
              </span>
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
              {formatClaudeRelativeDate(page.updatedAt)}
            </span>
          </button>
        </div>

        <AnimatePresence initial={false}>
          {hasChildren && isExpanded && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={NOTION_SPRINGS.disclosure}
            >
              {children.map((child) => renderNode(child, depth + 1))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  };

  return (
    <div className="relative flex-1 flex flex-col min-h-0 bg-[var(--surface-canvas)] text-[var(--text-primary)]">
      {/* Top Floating Controls */}
      <header
        className="shrink-0 px-4 sm:px-6 pb-2 flex items-center justify-between gap-2"
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 10px))' }}
      >
        <div>
          {showSidebarToggle && onOpenSidebar && (
            <button
              type="button"
              onClick={onOpenSidebar}
              aria-label="打开菜单"
              className="claude-circle-btn"
            >
              <ClaudeMenuIcon />
            </button>
          )}
        </div>

        <div className="claude-pill-capsule">
          <button
            type="button"
            onClick={onOpenSearch}
            aria-label="搜索笔记"
            className="w-9 h-9 rounded-full flex items-center justify-center hover:bg-[var(--surface-hover)] transition-colors"
          >
            <Search className="w-[17px] h-[17px]" strokeWidth={1.85} />
          </button>
          <button
            type="button"
            onClick={() => setFavoritesOnly((v) => !v)}
            aria-label={favoritesOnly ? '显示全部笔记' : '仅看收藏'}
            title={favoritesOnly ? '显示全部笔记' : '仅看收藏'}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
              favoritesOnly
                ? 'bg-[var(--surface-tile)] text-[var(--accent-brand)]'
                : 'hover:bg-[var(--surface-hover)]'
            }`}
          >
            <ClaudeFilterIcon />
          </button>
        </div>
      </header>

      {/* Scrollable Clean Notes List */}
      <div className="flex-1 overflow-y-auto px-5 sm:px-8 pt-2 pb-24">
        <div className="max-w-[680px] mx-auto">
          <div className="flex items-center justify-between mb-3">
            <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              笔记
            </h1>
            {favoritesOnly && (
              <button
                type="button"
                onClick={() => setFavoritesOnly(false)}
                className="text-[12.5px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <span>仅收藏</span>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {rootPages.length === 0 ? (
            <p className="py-16 text-center text-[14.5px] text-[var(--text-tertiary)]">
              {favoritesOnly ? '还没有收藏笔记' : '还没有笔记，点右下角 + 新建'}
            </p>
          ) : (
            <div className="space-y-0.5">{rootPages.map((p) => renderNode(p, 0))}</div>
          )}
        </div>
      </div>

      {/* Floating Solid Black `+` FAB */}
      <button
        type="button"
        onClick={() => onCreatePage(null)}
        aria-label="新建笔记"
        className="claude-fab absolute right-5 z-20"
        style={{ bottom: 'calc(var(--chrome-safe-bottom, 0px) + 20px)' }}
      >
        <Plus className="w-[24px] h-[24px]" strokeWidth={2.1} />
      </button>
    </div>
  );
}
