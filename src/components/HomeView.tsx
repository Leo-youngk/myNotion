import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PageIcon } from './PageIcon';
import { AnimatePresence, motion } from 'motion/react';
import {
  ChevronRight,
  Copy,
  FilePlus,
  FolderInput,
  MoreHorizontal,
  Plus,
  Star,
  Trash2,
} from 'lucide-react';
import type { Page, RecentItem } from '../types/workspace';
import { getPageSync } from '../lib/offlineSync';
import { pageCache, threadCache } from '../lib/workspaceCache';
import { buildChildrenByParent, listMoveTargets } from '../lib/listPageTree';
import { useLongPress } from '../lib/listLongPress';
import { warmChatPanel, warmEditor } from '../lib/shellWarm';
import { NOTION_SPRINGS } from '../lib/motion';
import { usePersistedScroll } from '../lib/hooks';
import { isUntitledTitle } from '../lib/pageTitle';
import { NotionChatBubbleIcon, NotionPageIcon } from './NotionIcons';
import { AiActivityIndicator } from './AiActivityIndicator';
import { ActionSheet } from './ActionSheet';

interface HomeViewProps {
  pages: Page[];
  recent: RecentItem[];
  runningThreadIds?: ReadonlySet<string>;
  activePageId: string | null;
  isBootstrapping?: boolean;
  onOpenPage: (pageId: string) => void;
  onOpenThread: (threadId: string) => void;
  onCreatePage: (parentId: string | null) => void;
  onToggleFavorite: (page: Page) => void;
  onMovePage: (pageId: string, newParentId: string | null) => void;
  onTrashPage: (pageId: string) => void;
  /** Opens Settings › 回收站 (the 私人 section's "…" menu). */
  onOpenTrash?: () => void;
  onNotify: (msg: string) => void;
}

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === '0') return false;
    if (v === '1') return true;
  } catch {
    // ignore
  }
  return fallback;
}

/**
 * CSS-grid disclosure. With `lazy`, the children are not built until the section is first opened, and are then
 * kept so the close animation can play. The first open mounts them collapsed, forces a style flush, then opens
 * in the same frame, so the expand transition still runs.
 */
const Collapsible: React.FC<{ open: boolean; lazy?: boolean; children: React.ReactNode | (() => React.ReactNode) }> = ({ open, lazy = false, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(open || !lazy);
  const [armed, setArmed] = useState(open || !lazy);
  if (open && !mounted) setMounted(true);
  useLayoutEffect(() => {
    if (!open || armed) return;
    void ref.current?.getBoundingClientRect();
    setArmed(true);
  }, [open, armed]);
  const visible = open && armed;
  return (
    <div ref={ref} className="notion-collapsible" data-open={visible ? 'true' : 'false'} aria-hidden={!open} inert={!open}>
      <div className="notion-collapsible-inner">{mounted ? (typeof children === 'function' ? children() : children) : null}</div>
    </div>
  );
};

const prefetchPage = (pageId: string) => pageCache.prefetch(pageId, (p) => getPageSync(p.id).absorb(p));

interface PageRowProps {
  page: Page;
  isSelected: boolean;
  hasChildren: boolean;
  isExpanded: boolean;
  onOpenPage: (pageId: string) => void;
  onToggleExpand: (pageId: string) => void;
  onOpenMenu: (page: Page) => void;
}

/** One tree row. Memoized: an autosave event re-renders only the row whose page object changed. */
const PageRow = memo(function PageRow({ page, isSelected, hasChildren, isExpanded, onOpenPage, onToggleExpand, onOpenMenu }: PageRowProps) {
  const longPress = useLongPress(() => {
    navigator.vibrate?.(10);
    onOpenMenu(page);
  }, 440);
  const untitled = isUntitledTitle(page.title);
  const intent = () => {
    prefetchPage(page.id);
    warmEditor();
  };

  return (
    <div
      className={`group notion-home-row flex items-center rounded-[11px] transition-colors ${
        isSelected
          ? 'bg-black/[0.06] dark:bg-white/[0.085]'
          : 'hover:bg-black/[0.036] dark:hover:bg-white/[0.045]'
      }`}
    >
      <button
        type="button"
        onPointerEnter={() => prefetchPage(page.id)}
        onPointerDown={intent}
        onTouchStart={longPress.onTouchStart}
        onTouchEnd={longPress.onTouchEnd}
        onTouchMove={longPress.onTouchMove}
        onTouchCancel={longPress.onTouchCancel}
        onClick={() => {
          if (longPress.consumeFired()) return;
          onOpenPage(page.id);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenMenu(page);
        }}
        className="notion-row notion-home-row flex-1 min-w-0 pl-2 py-1 pr-1 flex items-center gap-2.5 text-left rounded-[11px]"
      >
        <span className="notion-home-icon shrink-0 flex items-center justify-center leading-none text-[#7D7C78] dark:text-[#8E8C87]">
          {page.icon ? <PageIcon icon={page.icon} /> : <NotionPageIcon className="w-[1.45em] h-[1.45em]" />}
        </span>
        <span
          className={`notion-ui-text truncate ${
            untitled
              ? 'text-[#9B9A97] dark:text-[#6E6D69]'
              : 'text-[#191919] dark:text-[#EBEBEB]'
          }`}
        >
          {page.title.trim() || '无标题'}
        </span>
      </button>

      {hasChildren && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand(page.id);
          }}
          aria-label={`${isExpanded ? '折叠' : '展开'}「${page.title || '无标题'}」`}
          aria-expanded={isExpanded}
          className="notion-press shrink-0 w-8 h-8 flex items-center justify-center rounded-lg text-[#AEADA8] dark:text-[#706F6B] hover:bg-black/[0.055] dark:hover:bg-white/[0.08]"
        >
          <ChevronRight
            className={`w-[15px] h-[15px] transition-transform duration-200 ease-out ${
              isExpanded ? 'rotate-90' : 'rotate-0'
            }`}
          />
        </button>
      )}

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpenMenu(page);
        }}
        aria-label={`更多操作：${page.title || '无标题'}`}
        className="notion-press shrink-0 w-8 h-8 mr-1 rounded-lg hidden [@media(hover:hover)]:flex items-center justify-center text-[#8F8E8A] dark:text-[#8E8C87] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] transition-opacity"
      >
        <MoreHorizontal className="w-[16px] h-[16px]" />
      </button>
    </div>
  );
});

interface RecentRowProps {
  kind: RecentItem['kind'];
  targetId: string;
  title: string;
  icon?: string | null;
  isSelected: boolean;
  running: boolean;
  onOpenPage: (pageId: string) => void;
  onOpenThread: (threadId: string) => void;
}

const RecentRow = memo(function RecentRow({ kind, targetId, title, icon, isSelected, running, onOpenPage, onOpenThread }: RecentRowProps) {
  const untitled = kind === 'page' ? isUntitledTitle(title) : !title.trim();
  const intent = () => {
    if (kind === 'page') {
      prefetchPage(targetId);
      warmEditor();
    } else {
      threadCache.prefetch(targetId);
      warmChatPanel();
    }
  };
  return (
    <button
      type="button"
      onPointerEnter={() => (kind === 'page' ? prefetchPage(targetId) : threadCache.prefetch(targetId))}
      onPointerDown={intent}
      onClick={() => (kind === 'page' ? onOpenPage(targetId) : onOpenThread(targetId))}
      className={`notion-row notion-home-row w-full px-2 py-1 rounded-[11px] flex items-center gap-2.5 text-left ${
        isSelected
          ? 'bg-black/[0.06] dark:bg-white/[0.085]'
          : 'hover:bg-black/[0.036] dark:hover:bg-white/[0.045]'
      }`}
    >
      <span className="notion-home-icon shrink-0 flex items-center justify-center leading-none text-[#7D7C78] dark:text-[#8E8C87]">
        {kind === 'thread' ? (
          <NotionChatBubbleIcon className="w-[1.3em] h-[1.3em]" />
        ) : icon ? (
          <PageIcon icon={icon} />
        ) : (
          <NotionPageIcon className="w-[1.45em] h-[1.45em]" />
        )}
      </span>
      <span
        className={`notion-ui-text truncate ${
          untitled
            ? 'text-[#9B9A97] dark:text-[#6E6D69]'
            : 'text-[#191919] dark:text-[#EBEBEB]'
        }`}
      >
        {title.trim() || '无标题'}
      </span>
      {kind === 'thread' && <span className="ml-auto w-5 h-5 shrink-0 flex items-center justify-center">{running && <AiActivityIndicator compact />}</span>}
    </button>
  );
});

export const HomeView = memo(function HomeView({
  pages,
  recent,
  runningThreadIds,
  activePageId,
  isBootstrapping = false,
  onOpenPage,
  onOpenThread,
  onCreatePage,
  onToggleFavorite,
  onMovePage,
  onTrashPage,
  onOpenTrash,
  onNotify,
}: HomeViewProps) {
  const [recentOpen, setRecentOpen] = useState(() => readBoolPref('notion_sec_recent', true));
  const [favOpen, setFavOpen] = useState(() => readBoolPref('notion_sec_fav', true));
  const [privateOpen, setPrivateOpen] = useState(() => readBoolPref('notion_sec_private', true));
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('mynotion-expanded-pages') || '{}');
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('mynotion-expanded-pages', JSON.stringify(expandedIds));
    } catch {
      /* storage disabled */
    }
  }, [expandedIds]);
  const [showAllPrivate, setShowAllPrivate] = useState(false);
  const [actionPage, setActionPage] = useState<Page | null>(null);
  const [moveTargetPage, setMoveTargetPage] = useState<Page | null>(null);
  const [privateMenuOpen, setPrivateMenuOpen] = useState(false);
  const { ref: scrollRef, onScroll } = usePersistedScroll<HTMLDivElement>('notion_scroll_home');

  const pageById = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const favorites = useMemo(() => pages.filter((p) => p.favorite), [pages]);
  const childrenByParent = useMemo(() => buildChildrenByParent(pages), [pages]);
  const moveTargets = useMemo(
    () => (moveTargetPage ? listMoveTargets(pages, moveTargetPage.id, childrenByParent) : []),
    [moveTargetPage, pages, childrenByParent],
  );

  const rootPages = childrenByParent.get(null) || [];
  const PRIVATE_PREVIEW_LIMIT = 14;
  const visibleRootPages = showAllPrivate ? rootPages : rootPages.slice(0, PRIVATE_PREVIEW_LIMIT);
  const hasMorePrivate = !showAllPrivate && rootPages.length > PRIVATE_PREVIEW_LIMIT;

  const toggleSection = (key: string, setter: React.Dispatch<React.SetStateAction<boolean>>) => {
    setter((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(key, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleExpand = useCallback((pageId: string) => {
    setExpandedIds((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  }, []);

  const copyPageLink = (page: Page) => {
    const url = `${window.location.origin}/page/${encodeURIComponent(page.id)}`;
    setActionPage(null);
    if (!navigator.clipboard?.writeText) {
      onNotify('当前环境不支持自动复制');
      return;
    }
    navigator.clipboard
      .writeText(url)
      .then(() => onNotify('已复制页面链接'))
      .catch(() => onNotify('复制页面链接失败'));
  };

  // Collapsed subtrees are not built at all (see Collapsible `lazy`): the mounted tree is only what the user opened.
  const renderPageTree = (list: Page[], depth = 0): React.ReactNode => {
    return list.map((page) => {
      const children = childrenByParent.get(page.id) || [];
      const hasChildren = children.length > 0;
      const isExpanded = Boolean(expandedIds[page.id]);

      return (
        <div key={page.id}>
          <PageRow
            page={page}
            isSelected={activePageId === page.id}
            hasChildren={hasChildren}
            isExpanded={isExpanded}
            onOpenPage={onOpenPage}
            onToggleExpand={toggleExpand}
            onOpenMenu={setActionPage}
          />

          {hasChildren && (
            <Collapsible open={isExpanded} lazy>
              {() => (
                <div
                  className="ml-[21px] pl-2.5 border-l border-black/[0.065] dark:border-white/[0.075]"
                  style={depth > 2 ? { marginLeft: '14px' } : undefined}
                >
                  {renderPageTree(children, depth + 1)}
                </div>
              )}
            </Collapsible>
          )}
        </div>
      );
    });
  };

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="notion-scroll flex-1 px-3 sm:px-4"
      style={{
        paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 6px) + 53px)',
        paddingBottom: 'calc(var(--dock-bottom) + 72px)',
      }}
    >
      {/* Cold-start fixed-height skeleton prevents CLS flash of empty state */}
      {isBootstrapping && pages.length === 0 ? (
        <div className="space-y-2 px-2 pt-2" aria-busy="true" aria-label="正在载入工作区">
          <div className="h-4 w-12 rounded bg-black/[0.055] dark:bg-white/[0.06] mb-3" />
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div key={idx} className="h-[43px] px-2.5 rounded-[11px] flex items-center gap-3 animate-pulse">
              <div className="w-5 h-5 rounded bg-black/[0.065] dark:bg-white/[0.07] shrink-0" />
              <div
                className="h-4 rounded bg-black/[0.065] dark:bg-white/[0.07]"
                style={{ width: `${55 + ((idx * 17) % 35)}%` }}
              />
            </div>
          ))}
        </div>
      ) : (
        <>
          {/* Recent Section */}
          {recent.length > 0 && (
            <section aria-label="最近" className="mb-[11px]">
              <div className="notion-home-row flex items-center justify-between px-2">
                <button
                  type="button"
                  onClick={() => toggleSection('notion_sec_recent', setRecentOpen)}
                  aria-expanded={recentOpen}
                  className="notion-home-header flex items-center gap-1 py-1 hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
                >
                  <span>最近</span>
                  <ChevronRight
                    className={`w-[0.85em] h-[0.85em] text-[#A3A29E] transition-transform duration-200 ease-out ${
                      recentOpen ? 'rotate-90' : 'rotate-0'
                    }`}
                  />
                </button>
              </div>

              <Collapsible open={recentOpen}>
                <div>
                  {recent.slice(0, 8).map((item) => {
                    const livePage = item.kind === 'page' ? pageById.get(item.targetId) : undefined;
                    return (
                      <RecentRow
                        key={`${item.kind}-${item.targetId}`}
                        kind={item.kind}
                        targetId={item.targetId}
                        title={livePage ? livePage.title : item.title}
                        icon={livePage ? livePage.icon : item.icon}
                        isSelected={item.kind === 'page' && activePageId === item.targetId}
                        running={item.kind === 'thread' && Boolean(runningThreadIds?.has(item.targetId))}
                        onOpenPage={onOpenPage}
                        onOpenThread={onOpenThread}
                      />
                    );
                  })}
                </div>
              </Collapsible>
            </section>
          )}

          {/* Favorites Section */}
          <Collapsible open={favorites.length > 0}>
            <section aria-label="收藏" className="mb-[11px]">
              <div className="notion-home-row flex items-center justify-between px-2">
                <button
                  type="button"
                  onClick={() => toggleSection('notion_sec_fav', setFavOpen)}
                  aria-expanded={favOpen}
                  className="notion-home-header flex items-center gap-1 py-1 hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
                >
                  <span>收藏</span>
                  <ChevronRight
                    className={`w-[0.85em] h-[0.85em] text-[#A3A29E] transition-transform duration-200 ease-out ${
                      favOpen ? 'rotate-90' : 'rotate-0'
                    }`}
                  />
                </button>
              </div>
              <Collapsible open={favOpen}>
                <div>
                  <AnimatePresence initial={false}>
                    {favorites.map((page) => {
                      const untitled = isUntitledTitle(page.title);
                      return (
                        <motion.button
                          key={`fav-${page.id}`}
                          layout="position"
                          initial={{ opacity: 0, y: -6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -6 }}
                          transition={NOTION_SPRINGS.disclosure}
                          type="button"
                          onPointerEnter={() => pageCache.prefetch(page.id, (p) => getPageSync(p.id).absorb(p))}
                          onPointerDown={() => pageCache.prefetch(page.id, (p) => getPageSync(p.id).absorb(p))}
                          onClick={() => onOpenPage(page.id)}
                          className="notion-row notion-home-row w-full px-2 py-1 rounded-[11px] flex items-center gap-2.5 text-left hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
                        >
                          <span className="notion-home-icon shrink-0 flex items-center justify-center leading-none text-[#7D7C78] dark:text-[#8E8C87]">
                            {page.icon ? <PageIcon icon={page.icon} /> : <NotionPageIcon className="w-[1.45em] h-[1.45em]" />}
                          </span>
                          <span
                            className={`notion-ui-text truncate ${
                              untitled
                                ? 'text-[#9B9A97] dark:text-[#6E6D69]'
                                : 'text-[#191919] dark:text-[#EBEBEB]'
                            }`}
                          >
                            {page.title.trim() || '无标题'}
                          </span>
                        </motion.button>
                      );
                    })}
                  </AnimatePresence>
                </div>
              </Collapsible>
            </section>
          </Collapsible>

          {/* Private Page Tree */}
          <section aria-label="私人">
            <div className="notion-home-row flex items-center justify-between pl-2 pr-0.5">
              <button
                type="button"
                onClick={() => toggleSection('notion_sec_private', setPrivateOpen)}
                aria-expanded={privateOpen}
                className="notion-home-header flex items-center gap-1 py-1 hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
              >
                <span>私人</span>
                <ChevronRight
                  className={`w-[0.85em] h-[0.85em] text-[#A3A29E] transition-transform duration-200 ease-out ${
                    privateOpen ? 'rotate-90' : 'rotate-0'
                  }`}
                />
              </button>

              <button
                type="button"
                onClick={() => setPrivateMenuOpen(true)}
                aria-label="私人页面更多操作"
                className="notion-press w-9 h-9 rounded-lg flex items-center justify-center text-[#7D7C78] dark:text-[#8E8C87] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <MoreHorizontal className="w-[20px] h-[20px]" strokeWidth={2} />
              </button>
            </div>

            <Collapsible open={privateOpen}>
              <div>
                {rootPages.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => onCreatePage(null)}
                    className="notion-row notion-home-row w-full px-2 py-1 rounded-[11px] flex items-center gap-2.5 text-left text-[#7D7C78] dark:text-[#8E8C87]"
                  >
                    <span className="notion-home-icon shrink-0 flex items-center justify-center">
                      <Plus className="w-[1.1em] h-[1.1em]" />
                    </span>
                    <span className="notion-ui-text">新建第一篇笔记</span>
                  </button>
                ) : (
                  <>
                    {renderPageTree(visibleRootPages, 0)}
                    {hasMorePrivate && (
                      <button
                        type="button"
                        onClick={() => setShowAllPrivate(true)}
                        className="notion-row notion-home-row w-full px-2 py-1 rounded-[11px] flex items-center gap-2.5 text-left text-[#7D7C78] dark:text-[#8E8C87] hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
                      >
                        <span className="notion-home-icon shrink-0 flex items-center justify-center">
                          <MoreHorizontal className="w-[1.1em] h-[1.1em]" />
                        </span>
                        <span className="notion-ui-text">查看更多（共 {rootPages.length} 页）</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </Collapsible>
          </section>
        </>
      )}

      {/* 私人 section "…" menu (native Notion iOS) */}
      <ActionSheet open={privateMenuOpen} title="私人" onClose={() => setPrivateMenuOpen(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          <button
            type="button"
            onClick={() => {
              setPrivateMenuOpen(false);
              onCreatePage(null);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <FilePlus className="w-[18px] h-[18px] text-[#787774] dark:text-[#ABA9A4]" />
            <span>新建页面</span>
          </button>
          {onOpenTrash && (
            <button
              type="button"
              onClick={() => {
                setPrivateMenuOpen(false);
                onOpenTrash();
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Trash2 className="w-[18px] h-[18px] text-[#787774] dark:text-[#ABA9A4]" />
              <span>回收站</span>
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Page Row Context Action Sheet */}
      <ActionSheet
        open={Boolean(actionPage)}
        title={actionPage?.title.trim() || '无标题'}
        onClose={() => setActionPage(null)}
      >
        {actionPage && (
          <div className="space-y-0.5 px-1 pb-1">
            <button
              type="button"
              onClick={() => {
                onToggleFavorite(actionPage);
                setActionPage(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Star
                className={`w-[18px] h-[18px] ${
                  actionPage.favorite ? 'fill-amber-400 text-amber-400' : 'text-[#787774] dark:text-[#ABA9A4]'
                }`}
              />
              <span>{actionPage.favorite ? '取消收藏' : '收藏'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const pid = actionPage.id;
                setActionPage(null);
                setExpandedIds((prev) => ({ ...prev, [pid]: true }));
                onCreatePage(pid);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <FilePlus className="w-[18px] h-[18px] text-[#787774] dark:text-[#ABA9A4]" />
              <span>新建子页面</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const target = actionPage;
                setActionPage(null);
                setMoveTargetPage(target);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <FolderInput className="w-[18px] h-[18px] text-[#787774] dark:text-[#ABA9A4]" />
              <span>移动到…</span>
            </button>

            <button
              type="button"
              onClick={() => copyPageLink(actionPage)}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Copy className="w-[18px] h-[18px] text-[#787774] dark:text-[#ABA9A4]" />
              <span>复制链接</span>
            </button>

            <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />

            <button
              type="button"
              onClick={() => {
                onTrashPage(actionPage.id);
                setActionPage(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#EB5757] hover:bg-[#EB5757]/10"
            >
              <Trash2 className="w-[18px] h-[18px]" />
              <span>移入回收站</span>
            </button>
          </div>
        )}
      </ActionSheet>

      {/* Move Page Destination Picker */}
      <ActionSheet
        open={Boolean(moveTargetPage)}
        title="移动到"
        subtitle={moveTargetPage ? `选择「${moveTargetPage.title.trim() || '无标题'}」的新父页面` : ''}
        onClose={() => setMoveTargetPage(null)}
      >
        {moveTargetPage && (
          <div className="space-y-0.5 px-1 pb-2">
            <button
              type="button"
              onClick={() => {
                onMovePage(moveTargetPage.id, null);
                setMoveTargetPage(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-2.5 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <span>📁</span>
              <span>私人根目录</span>
              {moveTargetPage.parentId === null && (
                <span className="ml-auto text-[12px] text-[#787774] dark:text-[#ABA9A4]">当前位置</span>
              )}
            </button>

            {moveTargets.map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  onClick={() => {
                    onMovePage(moveTargetPage.id, candidate.id);
                    setMoveTargetPage(null);
                  }}
                  className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-2.5 text-[15.5px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                >
                  <span className="shrink-0 w-5 text-center"><PageIcon icon={candidate.icon} /></span>
                  <span className={`truncate ${!candidate.title.trim() ? 'text-[#9B9A97]' : ''}`}>
                    {candidate.title.trim() || '无标题'}
                  </span>
                  {moveTargetPage.parentId === candidate.id && (
                    <span className="ml-auto text-[12px] text-[#787774] dark:text-[#ABA9A4] shrink-0">当前</span>
                  )}
                </button>
              ))}
          </div>
        )}
      </ActionSheet>
    </div>
  );
});
