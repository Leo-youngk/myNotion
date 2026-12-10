import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  FolderInput,
  FolderKanban,
  MoreHorizontal,
  PenLine,
  Pin,
  Plus,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { ChatThread, Page, WorkspaceProject } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';
import { usePersistedScroll } from '../lib/hooks';
import { wouldCreateCycle } from '../lib/workspaceLogic';
import { ActionSheet } from './ActionSheet';
import { ViewportSheet } from './ViewportSheet';
import { ClaudeFilterIcon, ClaudeMenuIcon } from './ClaudeIcons';
import { PageIcon } from './PageIcon';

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
  onTogglePinThread?: (thread: ChatThread) => Promise<void> | void;
  onRenameThread?: (threadId: string, title: string) => Promise<void> | void;
  onDeleteThread?: (threadId: string) => Promise<void> | void;
  /** Files a conversation under a project (or takes it out with `null`); it then follows that project's rules. */
  onMoveThreadToProject?: (thread: ChatThread, projectId: string | null) => Promise<void> | void;
  projects?: WorkspaceProject[];
  onOpenSearch: () => void;
}

/** `对话` list view with floating top pills, item management menu, and bottom `开始新对话` pill bar */
export function ClaudeChatsListView({
  threads,
  showSidebarToggle,
  onOpenSidebar,
  onSelectThread,
  onStartNewChat,
  onTogglePinThread,
  onRenameThread,
  onDeleteThread,
  onMoveThreadToProject,
  projects = [],
  onOpenSearch,
}: ClaudeChatsListViewProps) {
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [menuThread, setMenuThread] = useState<ChatThread | null>(null);
  const [confirmDeleteThread, setConfirmDeleteThread] = useState<ChatThread | null>(null);
  const [movingThread, setMovingThread] = useState<ChatThread | null>(null);
  const [renamingThread, setRenamingThread] = useState<ChatThread | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const hasThreadActions = Boolean(onTogglePinThread || onRenameThread || onDeleteThread || onMoveThreadToProject);
  const touch = useRef<{ timer: number; x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const cancelHold = () => {
    if (touch.current) window.clearTimeout(touch.current.timer);
    touch.current = null;
  };
  useEffect(() => cancelHold, []);
  const scroll = usePersistedScroll<HTMLDivElement>('mynotion_scroll_chat_list');

  const visibleThreads = useMemo(() => {
    return pinnedOnly ? threads.filter((t) => t.pinned) : threads;
  }, [threads, pinnedOnly]);

  const handleQuickSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickPrompt.trim();
    setQuickPrompt('');
    onStartNewChat(trimmed || undefined);
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingThread || !onRenameThread) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setSavingRename(true);
    try {
      await onRenameThread(renamingThread.id, trimmed);
      setRenamingThread(null);
    } finally {
      setSavingRename(false);
    }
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
      <div {...scroll} className="flex-1 overflow-y-auto px-5 sm:px-8 pt-2 pb-4">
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
                <div
                  key={thread.id}
                  className="group flex items-center gap-1 py-2.5 px-2.5 -mx-2.5 rounded-xl hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors [content-visibility:auto] [contain-intrinsic-block-size:48px]"
                >
                  <button
                    type="button"
                    onPointerDown={(event) => {
                      // Long press on touch opens the same menu as the ··· button (release iOS behaviour).
                      cancelHold();
                      longPressed.current = false;
                      if (event.pointerType !== 'touch' || !hasThreadActions) return;
                      const timer = window.setTimeout(() => {
                        longPressed.current = true;
                        setMenuThread(thread);
                      }, 480);
                      touch.current = { timer, x: event.clientX, y: event.clientY };
                    }}
                    onPointerMove={(event) => {
                      const hold = touch.current;
                      if (hold && Math.hypot(hold.x - event.clientX, hold.y - event.clientY) > 10) cancelHold();
                    }}
                    onPointerUp={cancelHold}
                    onPointerCancel={cancelHold}
                    onContextMenu={(event) => {
                      if (!hasThreadActions) return;
                      event.preventDefault();
                      cancelHold();
                      setMenuThread(thread);
                    }}
                    onClick={(event) => {
                      if (!longPressed.current || event.detail === 0) onSelectThread(thread);
                      longPressed.current = false;
                    }}
                    className="flex-1 min-w-0 min-h-11 py-1 flex items-center justify-between gap-4 text-left"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="text-[15.5px] text-[var(--text-primary)] truncate">
                        {thread.title || '新对话'}
                      </span>
                      {thread.pinned && (
                        <Pin className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
                      )}
                    </span>
                    <span className="text-[13.5px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
                      {formatClaudeRelativeDate(thread.updatedAt)}
                    </span>
                  </button>
                  {hasThreadActions && (
                    <button
                      type="button"
                      onClick={() => setMenuThread(thread)}
                      aria-label={`管理对话「${thread.title || '新对话'}」`}
                      className="shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-pressed)] sm:w-8 sm:h-8 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Floating Pill Composer (`+ 开始新对话`) */}
      <div className="shrink-0 px-4 sm:px-6 pt-2 pb-2.5">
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
            className="flex-1 min-w-0 bg-transparent text-[16px] sm:text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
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

      {/* Thread Management ActionSheet */}
      <ActionSheet
        open={Boolean(menuThread)}
        title={menuThread?.title || '新对话'}
        onClose={() => setMenuThread(null)}
      >
        {menuThread && (
          <div className="space-y-0.5 px-1 pb-1">
            {onTogglePinThread && (
              <button
                type="button"
                onClick={() => {
                  const target = menuThread;
                  setMenuThread(null);
                  void onTogglePinThread(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <Pin className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>{menuThread.pinned ? '取消置顶' : '置顶对话'}</span>
              </button>
            )}
            {onRenameThread && (
              <button
                type="button"
                onClick={() => {
                  const target = menuThread;
                  setMenuThread(null);
                  setRenameDraft(target.title || '');
                  setRenamingThread(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <PenLine className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>重命名对话</span>
              </button>
            )}
            {onMoveThreadToProject && (
              <button
                type="button"
                onClick={() => {
                  const target = menuThread;
                  setMenuThread(null);
                  setMovingThread(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <FolderKanban className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>{menuThread.projectId ? '移到其他项目' : '移到项目'}</span>
              </button>
            )}
            {onDeleteThread && (
              <>
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                <button
                  type="button"
                  onClick={() => {
                    const target = menuThread;
                    setMenuThread(null);
                    setConfirmDeleteThread(target);
                  }}
                  className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-red-500 hover:bg-red-500/8"
                >
                  <Trash2 className="w-[17px] h-[17px]" />
                  <span>删除对话</span>
                </button>
              </>
            )}
          </div>
        )}
      </ActionSheet>

      {/* Filing a conversation under a project: it continues with that project's instructions and permissions. */}
      <ActionSheet
        open={Boolean(movingThread)}
        title="移到项目"
        subtitle="对话会按目标项目的指令和权限继续"
        onClose={() => setMovingThread(null)}
      >
        {movingThread && onMoveThreadToProject && (
          <div className="space-y-0.5 px-1 pb-1" data-move-thread-sheet="">
            {movingThread.projectId && (
              <button
                type="button"
                onClick={() => { const target = movingThread; setMovingThread(null); void onMoveThreadToProject(target, null); }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <X className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>移出项目</span>
              </button>
            )}
            {projects.filter((project) => project.id !== movingThread.projectId).map((project) => (
              <button
                key={project.id}
                type="button"
                onClick={() => { const target = movingThread; setMovingThread(null); void onMoveThreadToProject(target, project.id); }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <FolderKanban className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span className="truncate">{project.name}</span>
              </button>
            ))}
            {projects.filter((project) => project.id !== movingThread.projectId).length === 0 && !movingThread.projectId && (
              <p className="px-3 py-4 text-[14px] text-[var(--text-tertiary)]">还没有项目，可以在「项目」里创建</p>
            )}
          </div>
        )}
      </ActionSheet>

      {/* Deleting a conversation cannot be undone, so it always takes a second, explicit tap. */}
      <ActionSheet
        open={Boolean(confirmDeleteThread)}
        title="删除对话？"
        subtitle={confirmDeleteThread ? `「${confirmDeleteThread.title || '新对话'}」及其消息会被永久删除，无法撤销。` : undefined}
        onClose={() => setConfirmDeleteThread(null)}
      >
        {confirmDeleteThread && onDeleteThread && (
          <div className="flex justify-end gap-2 px-1 pb-1">
            <button type="button" className="min-h-11 px-4 rounded-xl hover:bg-[var(--surface-hover)]" onClick={() => setConfirmDeleteThread(null)}>
              取消
            </button>
            <button
              type="button"
              className="min-h-11 px-4 rounded-xl text-red-500 hover:bg-red-500/8"
              onClick={() => {
                const id = confirmDeleteThread.id;
                setConfirmDeleteThread(null);
                void onDeleteThread(id);
              }}
            >
              确认删除
            </button>
          </div>
        )}
      </ActionSheet>

      {/* Keyboard-aware Rename Thread Sheet */}
      <AnimatePresence>
        {renamingThread && (
          <ViewportSheet
            ariaLabel="重命名对话"
            maxWidthClass="sm:max-w-[420px]"
            onClose={() => setRenamingThread(null)}
            onSubmit={handleRenameSubmit}
            initialFocusRef={renameInputRef}
            header={(startDrag) => (
              <div
                onPointerDown={startDrag}
                className="px-5 pt-2 sm:pt-4 pb-3 flex items-center justify-between touch-none"
              >
                <button
                  type="button"
                  onClick={() => setRenamingThread(null)}
                  aria-label="关闭"
                  className="claude-circle-btn !w-10 !h-10"
                >
                  <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
                </button>
                <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">重命名对话</h2>
                <button
                  type="submit"
                  disabled={!renameDraft.trim() || savingRename}
                  aria-label="保存标题"
                  className="w-10 h-10 rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-40 flex items-center justify-center active:scale-95 transition-transform"
                >
                  <Check className="w-[18px] h-[18px]" strokeWidth={2.2} />
                </button>
              </div>
            )}
          >
            <input
              ref={renameInputRef}
              type="text"
              required
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              placeholder="输入新的对话标题"
              className="w-full h-12 px-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--border-strong)]"
            />
          </ViewportSheet>
        )}
      </AnimatePresence>
    </div>
  );
}

interface ClaudeNotesListViewProps {
  pages: Page[];
  activePageId?: string | null;
  /** Expanded tree rows, owned by App so they survive switching tabs (release iOS behaviour). */
  expandedIds?: Record<string, boolean>;
  onToggleExpanded?: (id: string) => void;
  showSidebarToggle?: boolean;
  onOpenSidebar?: () => void;
  onOpenPage: (pageId: string) => void;
  onCreatePage: (parentId?: string | null) => void;
  onToggleFavoritePage?: (page: Page) => Promise<void> | void;
  onRenamePage?: (pageId: string, title: string) => Promise<void> | void;
  onMovePage?: (pageId: string, parentId: string | null) => Promise<void> | void;
  onDuplicatePage?: (pageId: string) => Promise<void> | void;
  onTrashPage?: (pageId: string) => Promise<void> | void;
  onOpenSearch: () => void;
}

/** 4th Tab (`笔记`): Clean flat/tree list + item management menu + bottom-right solid black `+` FAB */
export function ClaudeNotesListView({
  pages,
  activePageId,
  expandedIds: controlledExpandedIds,
  onToggleExpanded,
  showSidebarToggle,
  onOpenSidebar,
  onOpenPage,
  onCreatePage,
  onToggleFavoritePage,
  onRenamePage,
  onMovePage,
  onDuplicatePage,
  onTrashPage,
  onOpenSearch,
}: ClaudeNotesListViewProps) {
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [localExpandedIds, setLocalExpandedIds] = useState<Record<string, boolean>>({});
  const expandedIds = controlledExpandedIds ?? localExpandedIds;
  const toggleExpanded = (id: string) => {
    if (onToggleExpanded) onToggleExpanded(id);
    else setLocalExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };
  const scroll = usePersistedScroll<HTMLDivElement>('mynotion_scroll_notes');
  const [menuPage, setMenuPage] = useState<Page | null>(null);
  const [renamingPage, setRenamingPage] = useState<Page | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [movingPage, setMovingPage] = useState<Page | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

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

  const moveTargets = useMemo(() => {
    if (!movingPage) return [];
    return activePages.filter(
      (candidate) =>
        candidate.id !== movingPage.id &&
        !wouldCreateCycle(activePages, movingPage.id, candidate.id),
    );
  }, [activePages, movingPage]);

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingPage || !onRenamePage) return;
    setSavingRename(true);
    try {
      await onRenamePage(renamingPage.id, renameDraft.trim());
      setRenamingPage(null);
    } finally {
      setSavingRename(false);
    }
  };

  const hasRowActions = Boolean(
    onToggleFavoritePage || onRenamePage || onMovePage || onDuplicatePage || onTrashPage,
  );

  const renderNode = (page: Page, depth = 0): React.ReactNode => {
    const children = favoritesOnly ? [] : childrenByParent.get(page.id) || [];
    const hasChildren = children.length > 0;
    const isExpanded = Boolean(expandedIds[page.id]);
    const isSelected = activePageId === page.id;

    return (
      <div key={page.id}>
        <div
          className={`group flex items-center gap-1.5 py-2.5 px-2.5 -mx-2.5 rounded-xl transition-colors ${
            isSelected
              ? 'bg-[var(--surface-tile)]'
              : 'hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)]'
          }`}
          style={{ paddingLeft: `${10 + depth * 18}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              onClick={() => toggleExpanded(page.id)}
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
            className="flex-1 min-w-0 py-0.5 flex items-center justify-between gap-3 text-left"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <PageIcon icon={page.icon} className="w-4 h-4 shrink-0" />
              <span className="text-[15.5px] text-[var(--text-primary)] truncate">
                {page.title || '无标题'}
              </span>
              {page.favorite && (
                <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 shrink-0" />
              )}
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
              {formatClaudeRelativeDate(page.updatedAt)}
            </span>
          </button>

          {hasRowActions && (
            <button
              type="button"
              onClick={() => setMenuPage(page)}
              aria-label={`管理笔记「${page.title || '无标题'}」`}
              className="shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-pressed)] sm:w-8 sm:h-8 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          )}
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
      <div {...scroll} className="flex-1 overflow-y-auto px-5 sm:px-8 pt-2 pb-24">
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
        className="claude-fab absolute right-5 bottom-5 z-20"
      >
        <Plus className="w-[24px] h-[24px]" strokeWidth={2.1} />
      </button>

      {/* Page Management ActionSheet */}
      <ActionSheet
        open={Boolean(menuPage)}
        title={menuPage?.title || '无标题'}
        onClose={() => setMenuPage(null)}
      >
        {menuPage && (
          <div className="space-y-0.5 px-1 pb-1">
            {onToggleFavoritePage && (
              <button
                type="button"
                onClick={() => {
                  const target = menuPage;
                  setMenuPage(null);
                  void onToggleFavoritePage(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <Star className={`w-[17px] h-[17px] ${menuPage.favorite ? 'text-amber-500 fill-amber-500' : 'text-[var(--text-secondary)]'}`} />
                <span>{menuPage.favorite ? '取消收藏' : '收藏笔记'}</span>
              </button>
            )}
            {onRenamePage && (
              <button
                type="button"
                onClick={() => {
                  const target = menuPage;
                  setMenuPage(null);
                  setRenameDraft(target.title || '');
                  setRenamingPage(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <PenLine className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>重命名</span>
              </button>
            )}
            {onMovePage && (
              <button
                type="button"
                onClick={() => {
                  const target = menuPage;
                  setMenuPage(null);
                  setMovingPage(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <FolderInput className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>移动到…</span>
              </button>
            )}
            {onDuplicatePage && (
              <button
                type="button"
                onClick={() => {
                  const id = menuPage.id;
                  setMenuPage(null);
                  void onDuplicatePage(id);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <Copy className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>创建副本</span>
              </button>
            )}
            {onTrashPage && (
              <>
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                <button
                  type="button"
                  onClick={() => {
                    const id = menuPage.id;
                    setMenuPage(null);
                    void onTrashPage(id);
                  }}
                  className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-red-500 hover:bg-red-500/8"
                >
                  <Trash2 className="w-[17px] h-[17px]" />
                  <span>移入回收站</span>
                </button>
              </>
            )}
          </div>
        )}
      </ActionSheet>

      {/* Move Page Sheet */}
      <ActionSheet
        open={Boolean(movingPage)}
        title="移动到"
        subtitle={movingPage ? `选择「${movingPage.title || '无标题'}」的新父页面` : undefined}
        onClose={() => setMovingPage(null)}
      >
        {movingPage && onMovePage && (
          <div className="space-y-0.5 px-1 pb-1">
            <button
              type="button"
              onClick={() => {
                const id = movingPage.id;
                setMovingPage(null);
                void onMovePage(id, null);
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between text-[15px] hover:bg-[var(--surface-hover)]"
            >
              <span>工作区根目录</span>
              {movingPage.parentId === null && <Check className="w-4 h-4 text-[var(--accent-brand)]" />}
            </button>
            {moveTargets.map((target) => (
              <button
                key={target.id}
                type="button"
                onClick={() => {
                  const id = movingPage.id;
                  setMovingPage(null);
                  void onMovePage(id, target.id);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-2 text-left text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <PageIcon icon={target.icon} className="w-4 h-4 shrink-0" />
                  <span className="truncate">{target.title || '无标题'}</span>
                </span>
                {movingPage.parentId === target.id && <Check className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />}
              </button>
            ))}
          </div>
        )}
      </ActionSheet>

      {/* Keyboard-aware Rename Page Sheet */}
      <AnimatePresence>
        {renamingPage && (
          <ViewportSheet
            ariaLabel="重命名笔记"
            maxWidthClass="sm:max-w-[420px]"
            onClose={() => setRenamingPage(null)}
            onSubmit={handleRenameSubmit}
            initialFocusRef={renameInputRef}
            header={(startDrag) => (
              <div
                onPointerDown={startDrag}
                className="px-5 pt-2 sm:pt-4 pb-3 flex items-center justify-between touch-none"
              >
                <button
                  type="button"
                  onClick={() => setRenamingPage(null)}
                  aria-label="关闭"
                  className="claude-circle-btn !w-10 !h-10"
                >
                  <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
                </button>
                <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">重命名笔记</h2>
                <button
                  type="submit"
                  disabled={savingRename}
                  aria-label="保存标题"
                  className="w-10 h-10 rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-40 flex items-center justify-center active:scale-95 transition-transform"
                >
                  <Check className="w-[18px] h-[18px]" strokeWidth={2.2} />
                </button>
              </div>
            )}
          >
            <input
              ref={renameInputRef}
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              placeholder="输入笔记标题"
              className="w-full h-12 px-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--border-strong)]"
            />
          </ViewportSheet>
        )}
      </AnimatePresence>
    </div>
  );
}
