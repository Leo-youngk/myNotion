import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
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
import { wouldCreateCycle } from '../lib/workspaceLogic';
import { NOTION_SPRINGS } from '../lib/motion';
import { usePersistedScroll } from '../lib/hooks';
import { NotionChatBubbleIcon, NotionPageIcon } from './NotionIcons';
import { ActionSheet } from './ActionSheet';

interface HomeViewProps {
  pages: Page[];
  recent: RecentItem[];
  activePageId: string | null;
  isBootstrapping?: boolean;
  onOpenPage: (pageId: string) => void;
  onOpenThread: (threadId: string) => void;
  onCreatePage: (parentId: string | null) => void;
  onToggleFavorite: (page: Page) => void;
  onMovePage: (pageId: string, newParentId: string | null) => void;
  onTrashPage: (pageId: string) => void;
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

export const HomeView = memo(function HomeView({
  pages,
  recent,
  activePageId,
  isBootstrapping = false,
  onOpenPage,
  onOpenThread,
  onCreatePage,
  onToggleFavorite,
  onMovePage,
  onTrashPage,
  onNotify,
}: HomeViewProps) {
  const [recentOpen, setRecentOpen] = useState(() => readBoolPref('notion_sec_recent', true));
  const [favOpen, setFavOpen] = useState(() => readBoolPref('notion_sec_fav', true));
  const [privateOpen, setPrivateOpen] = useState(() => readBoolPref('notion_sec_private', true));
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('mynotion-expanded-pages') || '{}'); }
    catch { return {}; }
  });
  useEffect(() => {
    try { localStorage.setItem('mynotion-expanded-pages', JSON.stringify(expandedIds)); } catch { /* storage disabled */ }
  }, [expandedIds]);
  const [showAllPrivate, setShowAllPrivate] = useState(false);
  const [actionPage, setActionPage] = useState<Page | null>(null);
  const [moveTargetPage, setMoveTargetPage] = useState<Page | null>(null);
  const longPressTimer = useRef<number | null>(null);
  // iOS still fires `click` when a long press ends; swallow it so the action sheet isn't followed by navigation.
  const longPressFiredRef = useRef(false);
  const { ref: scrollRef, onScroll } = usePersistedScroll<HTMLDivElement>('notion_scroll_home');

  const favorites = useMemo(() => pages.filter((p) => p.favorite), [pages]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, Page[]>();
    for (const p of pages) {
      const key = p.parentId ?? null;
      const arr = map.get(key) || [];
      arr.push(p);
      map.set(key, arr);
    }
    return map;
  }, [pages]);

  const rootPages = childrenByParent.get(null) || [];
  const PRIVATE_PREVIEW_LIMIT = 12;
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

  const toggleExpand = (pageId: string) => {
    setExpandedIds((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  };

  const startLongPress = (page: Page) => {
    cancelLongPress();
    longPressFiredRef.current = false;
    longPressTimer.current = window.setTimeout(() => {
      longPressTimer.current = null;
      longPressFiredRef.current = true;
      setActionPage(page);
    }, 480);
  };

  const cancelLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  };

  /** Wraps a row tap so it is ignored right after a long press opened the action sheet. */
  const tap = (fn: () => void) => () => {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    fn();
  };

  const copyPageLink = (page: Page) => {
    const url = `${window.location.origin}/page/${page.id}`;
    navigator.clipboard?.writeText(url).catch(() => {});
    onNotify('已复制页面链接');
    setActionPage(null);
  };

  const renderPageTree = (list: Page[], depth = 0): React.ReactNode => {
    return list.map((page) => {
      const children = childrenByParent.get(page.id) || [];
      const hasChildren = children.length > 0;
      const isExpanded = Boolean(expandedIds[page.id]);
      const isSelected = activePageId === page.id;

      return (
        <div key={page.id}>
          <div
            className={`group flex items-center min-h-[42px] md:min-h-[36px] rounded-[10px] transition-colors ${
              isSelected
                ? 'bg-black/[0.055] dark:bg-white/[0.08]'
                : 'hover:bg-black/[0.038] dark:hover:bg-white/[0.045]'
            }`}
            style={{ paddingLeft: `${depth * 18}px` }}
            onTouchStart={() => startLongPress(page)}
            onTouchEnd={cancelLongPress}
            onTouchMove={cancelLongPress}
            onTouchCancel={cancelLongPress}
          >
            {/* Same icon column as the Recent rows: Notion iOS lists private pages flush (Video 00:00, 01:04). */}
            <button
              type="button"
              onClick={tap(() => onOpenPage(page.id))}
              onContextMenu={(e) => {
                e.preventDefault();
                setActionPage(page);
              }}
              className="notion-row flex-1 min-w-0 min-h-[42px] md:min-h-[36px] pl-2.5 py-1.5 pr-2 flex items-center gap-2.5 text-left rounded-lg"
            >
              <span className="shrink-0 w-[21px] h-[21px] flex items-center justify-center text-[17px] text-[#8F8E8A] dark:text-[#8E8C87]">
                {page.icon ? page.icon : <NotionPageIcon className="w-[18px] h-[18px]" />}
              </span>
              <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] truncate">
                {page.title || '无标题'}
              </span>
            </button>

            {hasChildren && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpand(page.id);
                }}
                aria-label={`${isExpanded ? '折叠' : '展开'}「${page.title}」`}
                aria-expanded={isExpanded}
                className="shrink-0 w-9 h-9 mr-0.5 flex items-center justify-center rounded-lg text-[#B4B3AF] dark:text-[#6F6E6A] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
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
                setActionPage(page);
              }}
              aria-label={`更多操作：${page.title}`}
              className="hidden sm:flex shrink-0 w-8 h-8 mr-1 rounded-lg items-center justify-center text-[#8F8E8A] dark:text-[#8E8C87] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] transition-opacity"
            >
              <MoreHorizontal className="w-[16px] h-[16px]" />
            </button>
          </div>

          <AnimatePresence initial={false}>
            {hasChildren && isExpanded && (
              <motion.div
                key={`children-${page.id}`}
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={NOTION_SPRINGS.disclosure}
                className="overflow-hidden"
              >
                {renderPageTree(children, depth + 1)}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      );
    });
  };

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="notion-scroll flex-1 px-3 sm:px-4 pb-28"
      style={{ paddingTop: 'calc(var(--safe-top) + 64px)' }}
    >
      {/* Cold-start fixed-height skeleton prevents CLS flash of empty state */}
      {isBootstrapping && pages.length === 0 ? (
        <div className="space-y-2 px-2 pt-2" aria-busy="true" aria-label="正在载入工作区">
          <div className="h-5 w-12 rounded bg-black/[0.06] dark:bg-white/[0.06] mb-3" />
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div
              key={idx}
              className="h-[45px] px-2.5 rounded-[10px] flex items-center gap-3 animate-pulse"
            >
              <div className="w-5 h-5 rounded bg-black/[0.07] dark:bg-white/[0.07] shrink-0" />
              <div
                className="h-4 rounded bg-black/[0.07] dark:bg-white/[0.07]"
                style={{ width: `${55 + ((idx * 17) % 35)}%` }}
              />
            </div>
          ))}
        </div>
      ) : (
        <>
          {/* Recent Section (Pages + Threads deduplicated & sorted by lastOpenedAt) */}
          {recent.length > 0 && (
            <section aria-label="最近" className="mb-4">
              <div className="flex items-center justify-between px-2 mb-0.5">
                <button
                  type="button"
                  onClick={() => toggleSection('notion_sec_recent', setRecentOpen)}
                  aria-expanded={recentOpen}
                  className="flex items-center gap-1 py-1 notion-ui-small font-medium text-[#8F8E8A] dark:text-[#8F8D88] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
                >
                  <span>最近</span>
                  <ChevronRight
                    className={`w-3 h-3 transition-transform duration-200 ease-out ${
                      recentOpen ? 'rotate-90' : 'rotate-0'
                    }`}
                  />
                </button>
              </div>

              <AnimatePresence initial={false}>
                {recentOpen && (
                  <motion.div
                    key="recent-list"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={NOTION_SPRINGS.disclosure}
                    className="overflow-hidden"
                  >
                    {recent.slice(0, 8).map((item) => {
                      const isSelected = item.kind === 'page' && activePageId === item.targetId;
                      return (
                        <button
                          key={`${item.kind}-${item.targetId}`}
                          type="button"
                          onClick={() =>
                            item.kind === 'page'
                              ? onOpenPage(item.targetId)
                              : onOpenThread(item.targetId)
                          }
                          className={`notion-row w-full min-h-[42px] md:min-h-[36px] px-2.5 py-1.5 rounded-[10px] flex items-center gap-2.5 text-left ${
                            isSelected
                              ? 'bg-black/[0.055] dark:bg-white/[0.08]'
                              : 'hover:bg-black/[0.038] dark:hover:bg-white/[0.045]'
                          }`}
                        >
                          <span className="shrink-0 w-[21px] h-[21px] flex items-center justify-center text-[17px] text-[#8F8E8A] dark:text-[#8E8C87]">
                            {item.kind === 'thread' ? (
                              <NotionChatBubbleIcon className="w-[18px] h-[18px]" />
                            ) : item.icon ? (
                              item.icon
                            ) : (
                              <NotionPageIcon className="w-[18px] h-[18px]" />
                            )}
                          </span>
                          <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] truncate">
                            {item.title}
                          </span>
                        </button>
                      );
                    })}
                  </motion.div>
                )}
              </AnimatePresence>
            </section>
          )}

          {/* Favorites Section (Rendered ONLY when non-empty) */}
          {favorites.length > 0 && (
            <section aria-label="收藏" className="mb-4">
              <div className="flex items-center justify-between px-2 mb-0.5">
                <button
                  type="button"
                  onClick={() => toggleSection('notion_sec_fav', setFavOpen)}
                  aria-expanded={favOpen}
                  className="flex items-center gap-1 py-1 notion-ui-small font-medium text-[#8F8E8A] dark:text-[#8F8D88] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
                >
                  <span>收藏</span>
                  <ChevronRight
                    className={`w-3 h-3 transition-transform duration-200 ease-out ${
                      favOpen ? 'rotate-90' : 'rotate-0'
                    }`}
                  />
                </button>
              </div>
              <AnimatePresence initial={false}>
                {favOpen && (
                  <motion.div
                    key="fav-list"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={NOTION_SPRINGS.disclosure}
                    className="overflow-hidden"
                  >
                    {favorites.map((page) => (
                      <button
                        key={`fav-${page.id}`}
                        type="button"
                        onClick={() => onOpenPage(page.id)}
                        className="notion-row w-full min-h-[42px] md:min-h-[36px] px-2.5 py-1.5 rounded-[10px] flex items-center gap-2.5 text-left hover:bg-black/[0.038] dark:hover:bg-white/[0.045]"
                      >
                        <span className="shrink-0 w-[21px] h-[21px] flex items-center justify-center text-[17px] text-[#8F8E8A] dark:text-[#8E8C87]">
                          {page.icon ? page.icon : <NotionPageIcon className="w-[18px] h-[18px]" />}
                        </span>
                        <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] truncate">
                          {page.title || '无标题'}
                        </span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </section>
          )}

          {/* Private Page Tree */}
          <section aria-label="私人">
            <div className="flex items-center justify-between px-2 mb-0.5">
              <button
                type="button"
                onClick={() => toggleSection('notion_sec_private', setPrivateOpen)}
                aria-expanded={privateOpen}
                className="flex items-center gap-1 py-1 notion-ui-small font-medium text-[#8F8E8A] dark:text-[#8F8D88] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
              >
                <span>私人</span>
                <ChevronRight
                  className={`w-3 h-3 transition-transform duration-200 ease-out ${
                    privateOpen ? 'rotate-90' : 'rotate-0'
                  }`}
                />
              </button>

              <button
                type="button"
                onClick={() => onCreatePage(null)}
                aria-label="在私人目录新建页面"
                className="notion-press w-8 h-8 rounded-lg flex items-center justify-center text-[#8F8E8A] dark:text-[#8F8D88] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <Plus className="w-[17px] h-[17px]" />
              </button>
            </div>

            <AnimatePresence initial={false}>
              {privateOpen && (
                <motion.div
                  key="private-list"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={NOTION_SPRINGS.disclosure}
                  className="overflow-hidden"
                >
                  {rootPages.length === 0 ? (
                    <p className="px-3 py-6 text-[14px] text-[#8F8E8A] dark:text-[#8F8D88]">
                      还没有页面，点击右下角新建你的第一篇笔记。
                    </p>
                  ) : (
                    <>
                      {renderPageTree(visibleRootPages, 0)}
                      {hasMorePrivate && (
                        <button
                          type="button"
                          onClick={() => setShowAllPrivate(true)}
                          className="notion-row w-full min-h-[40px] px-2.5 py-1.5 rounded-[10px] flex items-center gap-2.5 text-left text-[15px] text-[#8F8E8A] dark:text-[#8F8D88] hover:bg-black/[0.038] dark:hover:bg-white/[0.045]"
                        >
                          <MoreHorizontal className="w-[18px] h-[18px] shrink-0" />
                          <span>查看更多</span>
                        </button>
                      )}
                    </>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </section>
        </>
      )}

      {/* Page Row Context Action Sheet */}
      <ActionSheet
        open={Boolean(actionPage)}
        title={actionPage?.title || '页面操作'}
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
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Star
                className={`w-[18px] h-[18px] ${
                  actionPage.favorite ? 'fill-amber-400 text-amber-400' : 'text-[#777773] dark:text-[#ABA9A4]'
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
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <FilePlus className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
              <span>新建子页面</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const target = actionPage;
                setActionPage(null);
                setMoveTargetPage(target);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <FolderInput className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
              <span>移动到…</span>
            </button>

            <button
              type="button"
              onClick={() => copyPageLink(actionPage)}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Copy className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
              <span>复制链接</span>
            </button>

            <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />

            <button
              type="button"
              onClick={() => {
                onTrashPage(actionPage.id);
                setActionPage(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-red-500 hover:bg-red-500/10"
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
        subtitle={moveTargetPage ? `选择「${moveTargetPage.title}」的新父页面` : ''}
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
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-2.5 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <span>📁</span>
              <span>私人根目录</span>
              {moveTargetPage.parentId === null && (
                <span className="ml-auto text-[12px] text-[#777773] dark:text-[#ABA9A4]">当前位置</span>
              )}
            </button>

            {pages
              .filter((p) => !wouldCreateCycle(pages, moveTargetPage.id, p.id) && p.id !== moveTargetPage.id)
              .map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  onClick={() => {
                    onMovePage(moveTargetPage.id, candidate.id);
                    setMoveTargetPage(null);
                  }}
                  className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-2.5 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                >
                  <span className="shrink-0 w-5 text-center">
                    {candidate.icon || '📄'}
                  </span>
                  <span className="truncate">{candidate.title || '无标题'}</span>
                  {moveTargetPage.parentId === candidate.id && (
                    <span className="ml-auto text-[12px] text-[#777773] dark:text-[#ABA9A4] shrink-0">当前</span>
                  )}
                </button>
              ))}
          </div>
        )}
      </ActionSheet>
    </div>
  );
});
