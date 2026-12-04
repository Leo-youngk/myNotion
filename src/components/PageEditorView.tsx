import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useMotionValue, useTransform } from 'motion/react';
import {
  Check,
  ChevronLeft,
  Copy,
  Download,
  FilePlus,
  FolderInput,
  History,
  Link2,
  Image as ImageIcon,
  Menu,
  MoreHorizontal,
  Redo2,
  RotateCcw,
  Share,
  Smile,
  Sparkles,
  Star,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { Block, Page, PageRevision, PageWithBlocks } from '../types/workspace';
import { api } from '../lib/api';
import { getPageSync } from '../lib/offlineSync';
import { pageCache } from '../lib/workspaceCache';
import { editablePage } from '../lib/pageMerge';
import { blocksToMarkdown, cloneBlocksWithFreshIds, getPageAncestors, wouldCreateCycle } from '../lib/workspaceLogic';
import { NOTION_SPRINGS } from '../lib/motion';
import { lazyWithReload } from '../lib/hooks';
import { generateUuid } from '../lib/uuid';
import { displayTitle, editableTitle } from '../lib/pageTitle';
import { safeIcon } from '../lib/pageIcon';
import { clockTime, friendlyTime } from '../lib/friendlyTime';
import { NotionAiAvatar, NotionComposeIcon } from './NotionIcons';
import { ActionSheet } from './ActionSheet';
import { rectOf } from './FloatingDock';
import type { RectLike } from './MobileOverlayShell';
import { useOverlayPresented } from './MobileOverlayShell';
import { NotionGlassButton } from './liquid-glass';
import type { EditorBlocks, NotionEditorHandle, OutlineHeading } from '../editor/NotionEditor';

// The block editor is the heaviest chunk; load it on demand (and preload when idle, see App).
const NotionEditor = lazyWithReload(() => import('../editor/NotionEditor').then((m) => ({ default: m.NotionEditor })));
import { PAGE_UPDATED_EVENT } from '../editor/pagesRegistry';

const COVER_PRESETS: { key: string; label: string; style: string }[] = [
  { key: 'cover-graphite', label: '石墨暗影', style: 'from-[#2A2A28] via-[#3B3B38] to-[#242422]' },
  { key: 'cover-moss', label: '深林苔藓', style: 'from-[#1F2E27] via-[#2D4238] to-[#1D2823]' },
  { key: 'cover-slate', label: '海雾石板', style: 'from-[#222B36] via-[#313F50] to-[#1E252E]' },
  { key: 'cover-sand', label: '暖砂纸纹', style: 'from-[#3B332A] via-[#4F4438] to-[#2B251F]' },
  { key: 'cover-dusk', label: '暮色陶土', style: 'from-[#36272B] via-[#4A343B] to-[#271E21]' },
];

const EMOJI_CHOICES = [
  '📄', '📝', '📖', '📚', '🌿', '🧘', '📐', '🌱', '🎙️', '📓',
  '🗂️', '🪶', '💡', '✦', '🧭', '📌', '⚡', '🎯', '🔖', '🛠️',
];

function formatEditedDate(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

interface PageEditorViewProps {
  pageId: string;
  allPages: Page[];
  defaultModelRef: string;
  isOnline: boolean;
  onBack: () => void;
  onOpenPage: (pageId: string) => void;
  onOpenPageAi: (page: PageWithBlocks, selection?: { blockId: string; text: string }, origin?: RectLike) => void;
  onCreateSubpage: (parentId: string) => void;
  onPageMutated: (page: PageWithBlocks) => void;
  onTrashPage: (pageId: string) => void;
  onNotify: (msg: string) => void;
  onEditModeChange?: (isEditing: boolean) => void;
  trackRecent?: boolean;
  /** Hide the back button (desktop default pane). */
  hideBack?: boolean;
}

function autoResizeTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(40, el.scrollHeight)}px`;
}

function toPageBlocks(pageId: string, blocks: EditorBlocks): Block[] {
  const now = new Date().toISOString();
  return blocks.map((b, i) => ({ ...b, pageId, orderKey: (i + 1) * 1000, updatedAt: now }));
}

export const PageEditorView: React.FC<PageEditorViewProps> = ({
  pageId,
  allPages,
  isOnline,
  onBack,
  onOpenPage,
  onOpenPageAi,
  onCreateSubpage,
  onPageMutated,
  onTrashPage,
  onNotify,
  onEditModeChange,
  trackRecent = true,
  hideBack = false,
}) => {
  const initialCachedPage = pageCache.getSync(pageId) ?? null;
  const [page, setPage] = useState<PageWithBlocks | null>(() => initialCachedPage);
  const [initialBlocks, setInitialBlocks] = useState<Block[] | null>(() => initialCachedPage?.blocks ?? null);
  const [loading, setLoading] = useState(() => !initialCachedPage);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pageDeletedRemotely, setPageDeletedRemotely] = useState(false);
  const [title, setTitle] = useState(() => initialCachedPage?.title ?? '');
  // '' and the legacy literal '无标题' both show the placeholder instead of real text (B1).
  const titleText = editableTitle(title);
  const titleLabel = displayTitle(title);
  const [titleFocused, setTitleFocused] = useState(false);
  const [editorFocused, setEditorFocused] = useState(false);
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  // Defer the heavy BlockNote mount on mobile until the push slide-in has fully settled, so the
  // JS-driven transition keeps its frames (a fixed delay used to land mid-animation).
  const overlayPresented = useOverlayPresented();
  const editorMounted = overlayPresented || typeof window === 'undefined' || window.innerWidth >= 768;
  const sync = useMemo(() => getPageSync(pageId), [pageId]);
  const [saveState, setSaveState] = useState(sync.status);
  const [conflictPage, setConflictPage] = useState<PageWithBlocks | null>(null);

  const isTrashed = Boolean(page?.deletedAt);
  const isReadOnly = isTrashed || pageDeletedRemotely;
  const isEditing = !isReadOnly && (titleFocused || editorFocused);

  const [showPageActions, setShowPageActions] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [revisions, setRevisions] = useState<PageRevision[]>([]);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showMovePicker, setShowMovePicker] = useState(false);
  const [showOutlineSheet, setShowOutlineSheet] = useState(false);
  const [outlineHeadings, setOutlineHeadings] = useState<OutlineHeading[]>([]);
  const scrollY = useMotionValue(0);
  const headerTitleOpacity = useTransform(scrollY, [24, 72], [0, 1]);
  const headerTitleY = useTransform(scrollY, [24, 72], [10, 0]);
  const headerTitleScale = useTransform(scrollY, [24, 72], [0.94, 1]);
  const headerDividerOpacity = useTransform(scrollY, [30, 72], [0, 1]);

  const editorRef = useRef<NotionEditorHandle | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const pageRef = useRef<PageWithBlocks | null>(initialCachedPage);
  const renderedBaseRef = useRef<PageWithBlocks | null>(null);
  const titleValueRef = useRef(initialCachedPage?.title ?? '');
  const blocksRef = useRef<EditorBlocks>(initialCachedPage ? editablePage(initialCachedPage).blocks : []);
  const scrollRef = useRef<HTMLElement | null>(null);
  const lastScrollTop = useRef(0);
  const restoredScroll = useRef(false);
  const titleComposing = useRef(false);
  const deferredUpdate = useRef<PageWithBlocks | null>(null);
  const processDeferred = useCallback(() => {
    if (titleComposing.current || editorRef.current?.isComposing() || !deferredUpdate.current) return;
    const nextPage = deferredUpdate.current;
    deferredUpdate.current = null;
    sync.absorb(nextPage);
  }, [sync]);
  const stableTitleRef = useCallback((element: HTMLTextAreaElement | null) => {
    titleRef.current = element;
    autoResizeTextarea(element);
  }, []);
  const getPageTitle = useCallback(() => titleValueRef.current, []);

  const handleBack = useCallback(() => {
    editorRef.current?.flush();
    void sync.flush();
    onBack();
  }, [onBack, sync]);

  const handleOpenPage = useCallback((targetId: string) => {
    editorRef.current?.flush();
    void sync.flush();
    onOpenPage(targetId);
  }, [onOpenPage, sync]);

  const ancestors = useMemo(() => getPageAncestors(allPages, pageId), [allPages, pageId]);
  const parentLabel = ancestors.length > 0 ? ancestors[ancestors.length - 1].title || '无标题' : '私人';

  useEffect(() => {
    onEditModeChange?.(isEditing);
  }, [isEditing, onEditModeChange]);
  useEffect(() => () => onEditModeChange?.(false), [onEditModeChange]);

  const scrollKey = 'mynotion-scroll-page:' + pageId;
  const attachEditor = useCallback((editor: NotionEditorHandle | null) => {
    editorRef.current = editor;
    if (!editor || restoredScroll.current) return;
    requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (!element || editorRef.current !== editor || restoredScroll.current) return;
      try {
        const stored = Number(sessionStorage.getItem(scrollKey) ?? 0);
        if (stored > 0 && element.scrollTop === 0) element.scrollTop = stored;
      } catch {
        // Scroll history is optional when browser storage is unavailable.
      }
      lastScrollTop.current = element.scrollTop;
      scrollY.set(element.scrollTop);
      restoredScroll.current = true;
    });
  }, [scrollKey, scrollY]);

  const syncView = useCallback(() => {
    const { snapshot, draft } = sync.record;
    setSaveState(sync.status);
    setConflictPage(sync.status === 'conflict' ? snapshot ?? null : null);
    const base = snapshot || draft?.base;
    if (!base) return;
    const content = draft || editablePage(base);
    const display = draft ? { ...base, title: draft.title, blocks: toPageBlocks(pageId, draft.blocks) } : base;
    if (!pageRef.current) {
      setLoading(false);
    }
    if (!editorRef.current) setInitialBlocks(display.blocks);
    else if (content.blocks !== blocksRef.current && JSON.stringify(content.blocks) !== JSON.stringify(blocksRef.current)) {
      editorRef.current.replaceContent(display.blocks);
    }
    blocksRef.current = content.blocks;
    if (!titleComposing.current && titleValueRef.current !== content.title) {
      titleValueRef.current = content.title;
      setTitle(content.title);
    }
    if (pageRef.current !== display) {
      // The view renders only page metadata (icon, cover, favorite, backlinks, deletedAt), all of
      // which live on `base`. A draft-only change (typing) makes a fresh `display` object every
      // stage, so skip the React state update unless the base itself changed.
      if (!pageRef.current || base !== renderedBaseRef.current) setPage(display);
      pageCache.set(display);
    }
    renderedBaseRef.current = base;
    pageRef.current = display;
  }, [pageId, sync]);

  useEffect(() => {
    const node = titleRef.current;
    if (node) autoResizeTextarea(node);
  }, [title]);

  useEffect(() => {
    let mounted = true;
    const cached = pageCache.getSync(pageId);
    if (cached) sync.seedSnapshotIfEmpty(cached);
    const unsubscribe = sync.subscribe(syncView);
    const refresh = async () => {
      try {
        const latest = await api.getPage(pageId);
        if (!mounted) return;
        setPageDeletedRemotely(false);
        pageCache.set(latest);
        if (titleComposing.current || editorRef.current?.isComposing()) {
          deferredUpdate.current = latest;
          return;
        }
        editorRef.current?.flush();
        sync.absorb(latest);
      } catch (error) {
        if (!mounted) return;
        if (!pageRef.current) {
          setLoading(false);
          setLoadError(error instanceof Error ? error.message : '加载页面失败');
        } else if (error instanceof Error && 'status' in error && error.status === 404) {
          sync.receiveMissing();
          setPageDeletedRemotely(true);
        }
      }
    };
    const updated = (event: Event) => {
      if ((event as CustomEvent<string>).detail === pageId) void refresh();
    };
    const saveOnHide = () => {
      editorRef.current?.flush();
      void sync.flush();
      if (restoredScroll.current) {
        try {
          sessionStorage.setItem(scrollKey, String(scrollRef.current?.scrollTop ?? lastScrollTop.current));
        } catch {
          // Browser storage can be unavailable independently of page sync.
        }
      }
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') saveOnHide();
      else { void refresh(); void sync.flush(); }
    };
    window.addEventListener(PAGE_UPDATED_EVENT, updated);
    window.addEventListener('pagehide', saveOnHide);
    document.addEventListener('visibilitychange', visibility);
    void sync.ready.then(async () => {
      if (!mounted) return;
      syncView();
      await refresh();
      if (mounted && trackRecent) void api.touchRecent('page', pageId).catch(() => {});
      if (mounted) void sync.flush();
    });
    return () => {
      mounted = false;
      unsubscribe();
      saveOnHide();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', saveOnHide);
      window.removeEventListener(PAGE_UPDATED_EVENT, updated);
    };
  }, [pageId, sync, syncView, trackRecent, scrollKey]);

  const handleBlocksChange = useCallback((blocks: EditorBlocks) => {
    blocksRef.current = blocks;
    sync.stage({ title: titleValueRef.current, blocks }, '编辑页面内容');
  }, [sync]);

  const handleTitleChange = (value: string) => {
    if (isReadOnly) return;
    titleValueRef.current = value;
    setTitle(value);
    if (!titleComposing.current) sync.stage({ title: value, blocks: blocksRef.current }, '修改标题');
  };

  const handleMetaUpdate = async (patch: Parameters<typeof api.updatePageMeta>[1]): Promise<boolean> => {
    try {
      editorRef.current?.flush();
      await sync.flush();
      const updated = await api.updatePageMeta(pageId, { ...patch, baseRevision: sync.record.snapshot?.revision });
      sync.absorb(updated);
      onPageMutated(updated);
      return true;
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新失败');
      return false;
    }
  };

  const openRevisionsSheet = async () => {
    setShowPageActions(false);
    setShowRevisions(true);
    try {
      const res = await api.getPageRevisions(pageId);
      setRevisions(res.revisions);
    } catch {
      setRevisions([]);
    }
  };

  const restoreRevision = async (rev: PageRevision) => {
    try {
      editorRef.current?.flush();
      await sync.flush();
      if (sync.record.draft) throw new Error('请先同步或保留当前草稿，再恢复历史版本');
      const restored = await api.restorePageRevision(pageId, rev.newRevision, sync.record.snapshot?.revision);
      sync.absorb(restored);
      onPageMutated(restored);
      setShowRevisions(false);
      onNotify(`已恢复到 ${clockTime(rev.createdAt) || '所选'} 的版本`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '恢复版本失败');
    }
  };

  const exportPageMarkdown = () => {
    const md = blocksToMarkdown(titleLabel, toPageBlocks(pageId, blocksRef.current));
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(titleText || 'page').replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setShowPageActions(false);
    onNotify('已导出 Markdown');
  };

  const loadLatestFromConflict = async () => {
    if (!conflictPage) return;
    try {
      await sync.discardDraft();
    } catch {
      onNotify('本地存储不可用，草稿仍保留在当前页面。');
    }
  };

  const resolveConflictKeepBoth = async () => {
    const draft = sync.record.draft;
    if (!conflictPage || !draft) return;
    try {
      const copyTitle = displayTitle(draft.title) + '（冲突副本）';
      const blocks = cloneBlocksWithFreshIds(draft.blocks, () => 'blk-' + generateUuid());
      const copy = await api.createPage({
        parentId: conflictPage.parentId, title: copyTitle, icon: conflictPage.icon, blocks,
        opId: 'conflict-copy-' + draft.draftId,
      });
      onPageMutated(copy);
      await loadLatestFromConflict();
      onNotify('已保留你的内容为独立副本，并加载最新版本');
    } catch {
      onNotify('创建副本失败，草稿仍在本地');
    }
  };

  const createSubpage = useCallback(() => {
    if (isReadOnly) return;
    editorRef.current?.flush();
    void sync.flush().then(() => onCreateSubpage(pageId));
  }, [isReadOnly, sync, onCreateSubpage, pageId]);

  const askPageAi = (origin?: RectLike) => {
    if (!page) return;
    editorRef.current?.flush();
    onOpenPageAi({ ...page, title, blocks: toPageBlocks(pageId, blocksRef.current) }, undefined, origin);
  };

  const openOutlineSheet = () => {
    const liveHeadings = editorRef.current?.getHeadings() || [];
    setOutlineHeadings(liveHeadings);
    setShowOutlineSheet(true);
  };

  const activeCover = COVER_PRESETS.find((c) => c.key === page?.coverKey);
  const isFreshBlankPage = !isReadOnly && !titleText.trim() && blocksRef.current.length <= 1;

  if (loading && !page) {
    return (
      <div className="flex-1 flex flex-col bg-[#FFFFFF] dark:bg-[#191919]">
        <div
          className="px-2.5 pb-1.5 flex items-center gap-2 min-h-[44px]"
          style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
        >
          {!hideBack && (
            <button
              type="button"
              onClick={handleBack}
              aria-label="返回"
              className="w-10 h-10 flex items-center justify-center rounded-full text-[#191919] dark:text-[#EBEBEB]"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}
        </div>
        {/* Minimalist Notion iOS 3-bar skeleton */}
        <div className="max-w-[760px] w-full mx-auto px-6 sm:px-[54px] pt-4 space-y-3.5 animate-pulse">
          <div className="h-7 w-48 rounded-lg bg-black/[0.06] dark:bg-white/[0.08] mb-5" />
          <div className="h-4 w-44 rounded-full bg-black/[0.055] dark:bg-white/[0.075]" />
          <div className="h-4 w-36 rounded-full bg-black/[0.05] dark:bg-white/[0.07]" />
          <div className="h-4 w-56 rounded-full bg-black/[0.045] dark:bg-white/[0.06]" />
        </div>
      </div>
    );
  }

  if (loadError && !page) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-[#FFFFFF] dark:bg-[#191919]">
        <p className="text-[15px] text-[#787774] dark:text-[#9B9A97] mb-4">{loadError}</p>
        <button
          type="button"
          onClick={handleBack}
          className="h-10 px-5 rounded-xl bg-[#37352F] dark:bg-[#E6E6E4] text-white dark:text-[#191919] text-[14.5px]"
        >
          返回主页
        </button>
      </div>
    );
  }

  return (
    <div
      ref={setPortalContainer}
      data-glass-backdrop=""
      className="relative flex-1 flex flex-col h-full min-h-0 bg-[#FFFFFF] dark:bg-[#191919]"
    >
      {/* Top bar — Native Notion iOS sticky collapsed title + editing undo/redo/done */}
      <header
        data-ui-header
        data-glass-skip=""
        className="relative shrink-0 z-20 px-2.5 sm:px-3.5 pb-1.5 min-h-[44px] flex items-center justify-between gap-2 bg-[#FFFFFF]/[0.97] dark:bg-[#191919]/[0.97]"
        style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
      >
        <motion.div
          aria-hidden="true"
          style={{ opacity: headerDividerOpacity }}
          className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-black/[0.06] dark:bg-white/[0.07]"
        />
        <div className="flex items-center gap-1 min-w-0 flex-1">
          {!hideBack && (
            <button
              type="button"
              data-glass-press="subtle"
              onClick={handleBack}
              aria-label={`返回${parentLabel}`}
              className="md:hidden notion-press shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.045] dark:hover:bg-white/[0.06]"
            >
              <ChevronLeft className="w-[22px] h-[22px]" strokeWidth={1.95} />
            </button>
          )}

          {/* Mode a: continuous scroll-linked large title gliding smoothly into the top bar */}
          <motion.div
            style={{ opacity: headerTitleOpacity, y: headerTitleY, scale: headerTitleScale }}
            className="sm:hidden min-w-0 flex-1 pointer-events-none origin-left will-change-transform"
          >
            <div className="text-[14.5px] font-semibold leading-[1.2] text-[#191919] dark:text-[#EBEBEB] truncate">
              {titleLabel}
            </div>
            <div className="text-[11.5px] leading-[1.2] text-[#8F8E8A] dark:text-[#8E8C87] truncate mt-0.5">
              {parentLabel}
            </div>
          </motion.div>

          {/* Desktop breadcrumb */}
          <nav className="hidden sm:flex items-center gap-1 min-w-0 text-[14px] text-[#191919] dark:text-[#EBEBEB]" aria-label="页面路径">
            {(() => {
              const crumbs: (Page | null)[] =
                ancestors.length > 3 ? [ancestors[0], null, ancestors[ancestors.length - 1]] : ancestors;
              return crumbs.map((a, i) =>
                a ? (
                  <React.Fragment key={a.id}>
                    <button
                      type="button"
                      onClick={() => handleOpenPage(a.id)}
                      className="shrink min-w-0 max-w-[200px] truncate px-1.5 h-6 rounded-md text-[#6F6E6B] dark:text-[#9B9A97] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                    >
                      {safeIcon(a.icon) ? `${safeIcon(a.icon)} ` : ''}
                      {a.title || '无标题'}
                    </button>
                    <span className="text-[#B4B3AF]" aria-hidden="true">/</span>
                  </React.Fragment>
                ) : (
                  <React.Fragment key={`ellipsis-${i}`}>
                    <span className="px-1.5 text-[#8F8E8A]">…</span>
                    <span className="text-[#B4B3AF]" aria-hidden="true">/</span>
                  </React.Fragment>
                ),
              );
            })()}
            <span className="truncate max-w-[320px] px-1.5 text-[#191919] dark:text-[#EBEBEB]">
              {safeIcon(page?.icon) ? `${safeIcon(page?.icon)} ` : ''}
              {titleLabel}
            </span>
          </nav>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <span
            className="w-12 text-right text-[11px] text-[#9B9A97] px-1 tabular-nums"
            aria-live="polite"
            aria-label={saveState === 'synced' ? '已同步到云端' : undefined}
          >
            {saveState === 'saving' ? '同步中' : saveState === 'local' ? '已存本机' : !isOnline || saveState === 'offline' ? '离线' : ''}
          </span>

          {page && (
            <span className="hidden md:inline px-2 text-[13px] text-[#9B9A97] whitespace-nowrap">
              上次编辑 {formatEditedDate(page.updatedAt)}
            </span>
          )}

          {/* Mobile editing controls: Undo / Redo / Done */}
          {isEditing ? (
            <div className="flex items-center gap-0.5 sm:hidden">
              <button
                type="button"
                disabled={titleFocused}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { if (!titleFocused) editorRef.current?.undo(); }}
                aria-label="撤销"
                className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] disabled:opacity-35 disabled:pointer-events-none"
              >
                <Undo2 className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </button>
              <button
                type="button"
                disabled={titleFocused}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { if (!titleFocused) editorRef.current?.redo(); }}
                aria-label="重做"
                className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] disabled:opacity-35 disabled:pointer-events-none"
              >
                <Redo2 className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  (document.activeElement as HTMLElement | null)?.blur();
                  setTitleFocused(false);
                  setEditorFocused(false);
                }}
                aria-label="完成编辑"
                className="notion-press h-8 px-2.5 rounded-full text-[15px] font-semibold text-[#2383E2] hover:bg-[#2383E2]/10"
              >
                完成
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-glass-press="subtle"
              onClick={exportPageMarkdown}
              aria-label="导出或分享页面"
              className="sm:hidden notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <Share className="w-[18px] h-[18px]" strokeWidth={1.8} />
            </button>
          )}

          <button
            type="button"
            data-glass-press="subtle"
            onClick={(e) => askPageAi(rectOf(e.currentTarget))}
            aria-label="向当前页提问 AI"
            title="针对此页问 AI"
            className="hidden sm:flex h-8 px-2.5 rounded-lg items-center gap-1.5 text-[14px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <NotionAiAvatar size={18} />
            <span>问 AI</span>
          </button>

          <button
            type="button"
            onClick={async () => {
              const url = `${window.location.origin}/page/${encodeURIComponent(pageId)}`;
              try {
                if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
                await navigator.clipboard.writeText(url);
                onNotify('已复制页面链接');
              } catch {
                onNotify('复制失败，请手动复制地址栏链接');
              }
            }}
            aria-label="复制页面链接"
            title="复制页面链接"
            className="hidden md:flex notion-press w-8 h-8 rounded-lg items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <Link2 className="w-[17px] h-[17px]" strokeWidth={1.8} />
          </button>

          <button
            type="button"
            disabled={!page}
            onClick={() => {
              if (page) void handleMetaUpdate({ favorite: !page.favorite });
            }}
            aria-label={page?.favorite ? '取消收藏' : '收藏页面'}
            title={page?.favorite ? '取消收藏' : '收藏页面'}
            className="hidden md:flex notion-press w-8 h-8 rounded-lg items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] disabled:opacity-40"
          >
            <Star
              className={`w-[17px] h-[17px] ${page?.favorite ? 'fill-amber-400 text-amber-400' : ''}`}
              strokeWidth={1.8}
            />
          </button>

          {!isEditing && (
            <button
              type="button"
              data-glass-press="subtle"
              onClick={() => setShowPageActions(true)}
              aria-label="页面更多操作"
              className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <MoreHorizontal className="w-[19px] h-[19px]" />
            </button>
          )}
        </div>
      </header>

      {(saveState === 'error' || saveState === 'missing') && (
        <div role="status" className="absolute z-30 right-3 top-[calc(var(--safe-top)+54px)] px-3 py-2 rounded-xl bg-amber-100 dark:bg-amber-900 text-[13px] shadow-md">
          {saveState === 'missing' ? '线上页面已删除，本地草稿可导出' : '本地保存或云端同步失败'}
          <button className="ml-2 underline" type="button" onClick={exportPageMarkdown}>导出</button>
          {saveState === 'error' && <button className="ml-2 underline" type="button" onClick={() => void sync.flush()}>重试</button>}
        </div>
      )}
      {/* Conflict banner */}
      {saveState === 'conflict' && conflictPage && (
        <div className="absolute z-30 inset-x-2 top-[calc(var(--safe-top)+54px)] rounded-xl px-4 py-2.5 bg-amber-100 dark:bg-amber-900 border border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
          <span className="text-amber-700 dark:text-amber-300">
            页面已在别处更新，你的修改暂存在本地。
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={resolveConflictKeepBoth} className="h-8 px-3 rounded-lg bg-amber-600 text-white text-[12.5px] font-medium">
              保留两份内容
            </button>
            <button type="button" onClick={loadLatestFromConflict} className="h-8 px-3 rounded-lg bg-black/10 dark:bg-white/10 text-[12.5px]">
              载入最新
            </button>
          </div>
        </div>
      )}

      {/* Remotely permanently deleted notice (even when no local draft exists) */}
      {pageDeletedRemotely && saveState !== 'missing' && (
        <div
          role="status"
          className="shrink-0 z-20 mx-3 sm:mx-6 mt-1.5 px-3.5 py-2 rounded-xl bg-amber-500/12 border border-amber-500/25 flex items-center justify-between gap-2 text-[13.5px] text-amber-800 dark:text-amber-300"
        >
          <span>此页面已在云端永久删除，当前仅显示本地缓存</span>
          <div className="shrink-0 flex items-center gap-1.5">
            <button
              type="button"
              onClick={exportPageMarkdown}
              className="h-7 px-2.5 rounded-lg bg-black/8 dark:bg-white/10 text-[12.5px] font-medium"
            >
              导出
            </button>
            {!hideBack && (
              <button
                type="button"
                onClick={handleBack}
                className="h-7 px-2.5 rounded-lg bg-amber-600 text-white text-[12.5px] font-medium"
              >
                返回
              </button>
            )}
          </div>
        </div>
      )}

      {/* Trashed page notice with one-tap restore */}
      {page?.deletedAt && (
        <div
          role="status"
          className="shrink-0 z-20 mx-3 sm:mx-6 mt-1.5 px-3.5 py-2 rounded-xl bg-amber-500/12 border border-amber-500/25 flex items-center justify-between gap-2 text-[13.5px] text-amber-800 dark:text-amber-300"
        >
          <span>此页面位于回收站中，恢复后可继续编辑</span>
          <button
            type="button"
            onClick={async () => {
              try {
                await api.restorePage(pageId);
                const fresh = await api.getPage(pageId);
                pageCache.set(fresh);
                sync.absorb(fresh);
                onPageMutated(fresh);
                onNotify('已从回收站恢复页面');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : '恢复失败');
              }
            }}
            className="shrink-0 h-7 px-3 rounded-lg bg-amber-600 text-white text-[12.5px] font-medium hover:bg-amber-700 transition-colors"
          >
            恢复页面
          </button>
        </div>
      )}

      <main
        ref={scrollRef}
        data-ui-page={pageId}
        className="notion-scroll flex-1"
        style={isEditing ? { scrollPaddingBottom: '132px' } : undefined}
        onScroll={(e) => {
          lastScrollTop.current = e.currentTarget.scrollTop;
          scrollY.set(lastScrollTop.current);
        }}
      >
        {activeCover && (
          <div className={`group relative h-[24vh] max-h-[240px] min-h-[120px] w-full bg-gradient-to-r ${activeCover.style}`}>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => setShowCoverPicker(true)}
                className="absolute right-4 bottom-3 h-7 px-2.5 rounded-md bg-white/85 dark:bg-black/55 text-[#191919] dark:text-white/90 text-[12px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
              >
                更换封面
              </button>
            )}
          </div>
        )}

        <div
          className={`notion-page max-w-[760px] lg:max-w-[1096px] mx-auto px-6 sm:px-[54px] sm:pb-24 ${
            isEditing ? 'pb-[calc(var(--dock-bottom)+156px)]' : 'pb-[calc(var(--dock-bottom)+92px)]'
          }`}
        >
          <div className={`group/title ${activeCover ? (safeIcon(page?.icon) ? '-mt-[40px]' : 'pt-5') : 'pt-3 sm:pt-[76px]'}`}>
            {safeIcon(page?.icon) && (
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => { if (!isReadOnly) setShowIconPicker(true); }}
                aria-label="更换页面图标"
                className="relative mb-2 -ml-1 w-[68px] h-[68px] sm:w-[76px] sm:h-[76px] rounded-lg text-[54px] sm:text-[62px] leading-none flex items-center justify-center hover:bg-black/[0.04] dark:hover:bg-white/[0.06] transition-colors disabled:pointer-events-none"
              >
                {safeIcon(page?.icon)}
              </button>
            )}

            {!isReadOnly && (
              <div
                className={`items-center flex-wrap gap-1 min-h-7 -ml-1.5 mb-1.5 text-[13.5px] text-[#9B9A97] transition-opacity ${
                  isFreshBlankPage
                    ? 'flex opacity-100'
                    : 'hidden sm:flex sm:opacity-0 sm:group-hover/title:opacity-100'
                }`}
              >
                {!safeIcon(page?.icon) && (
                  <button type="button" onClick={() => setShowIconPicker(true)} className="h-7 px-2 rounded-md flex items-center gap-1 hover:bg-black/[0.045] dark:hover:bg-white/[0.06]">
                    <Smile className="w-4 h-4" />
                    <span>添加图标</span>
                  </button>
                )}
                {!page?.coverKey && (
                  <button type="button" onClick={() => setShowCoverPicker(true)} className="h-7 px-2 rounded-md flex items-center gap-1 hover:bg-black/[0.045] dark:hover:bg-white/[0.06]">
                    <ImageIcon className="w-4 h-4" />
                    <span>添加封面</span>
                  </button>
                )}
                {isFreshBlankPage && (
                  <button
                    type="button"
                    onClick={() => requestAnimationFrame(() => editorRef.current?.openAi())}
                    className="h-7 px-2 rounded-md flex items-center gap-1 hover:bg-black/[0.045] dark:hover:bg-white/[0.06]"
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>AI 帮我写</span>
                  </button>
                )}
              </div>
            )}

            <textarea
              ref={stableTitleRef}
              readOnly={isReadOnly}
              onCompositionStart={() => { titleComposing.current = true; }}
              onCompositionEnd={(event) => { titleComposing.current = false; handleTitleChange(event.currentTarget.value); processDeferred(); }}
              value={titleText}
              onChange={(e) => {
                handleTitleChange(e.target.value);
                autoResizeTextarea(e.target);
              }}
              onFocus={() => { if (!isReadOnly) setTitleFocused(true); }}
              onBlur={() => setTitleFocused(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (!isReadOnly) editorRef.current?.focus();
                }
              }}
              rows={1}
              placeholder="无标题"
              aria-label="页面标题"
              className="notion-title w-full bg-transparent resize-none overflow-hidden text-[30px] sm:text-[40px] font-bold tracking-[-0.015em] leading-[1.2] text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#191919]/20 dark:placeholder:text-white/15 focus:outline-none"
            />
          </div>

          <div className="-mx-6 sm:-mx-[54px] mt-1.5">
            {initialBlocks && editorMounted ? (
              <Suspense fallback={<div className="h-32" />}>
                <NotionEditor
                  key={pageId}
                  ref={attachEditor}
                  pageId={pageId}
                  getPageTitle={getPageTitle}
                  initialBlocks={initialBlocks}
                  editable={!isReadOnly}
                  portalContainer={portalContainer}
                  onBlocksChange={handleBlocksChange}
                  onCreateSubpage={createSubpage}
                  onNotify={onNotify}
                  onFocusChange={setEditorFocused}
                  onCompositionSettled={processDeferred}
                />
              </Suspense>
            ) : initialBlocks ? (
              <div className="px-6 sm:px-[54px] pt-2 space-y-3" aria-hidden="true">
                <div className="h-4 w-4/5 rounded-full bg-black/[0.04] dark:bg-white/[0.05]" />
                <div className="h-4 w-3/5 rounded-full bg-black/[0.035] dark:bg-white/[0.045]" />
                <div className="h-4 w-2/3 rounded-full bg-black/[0.03] dark:bg-white/[0.04]" />
              </div>
            ) : null}
          </div>

          {page && page.backlinks && page.backlinks.length > 0 && (
            <div className="mt-10 pt-4 border-t border-black/[0.07] dark:border-white/[0.08]">
              <div className="text-[12.5px] font-medium text-[#9B9A97] mb-1.5">{page.backlinks.length} 个反向链接</div>
              <div className="space-y-0.5">
                {page.backlinks.map((bl) => (
                  <button
                    key={bl.pageId}
                    type="button"
                    onClick={() => handleOpenPage(bl.pageId)}
                    className="w-full h-8 px-2 rounded-md flex items-center gap-2 text-left text-[14px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  >
                    <span>{safeIcon(bl.icon) || '📄'}</span>
                    <span className="truncate underline decoration-black/20 dark:decoration-white/20 underline-offset-[3px]">{bl.title}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Native Notion iOS 26 Reading Mode Floating Liquid Glass Dock */}
      <AnimatePresence initial={false}>
        {!isEditing && (
          <motion.div
            key="reading-dock"
            data-glass-skip=""
            initial={{ y: 18, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 18, opacity: 0 }}
            transition={NOTION_SPRINGS.dock}
            className="sm:hidden notion-bottom-fade-home pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-5 px-7 flex items-center gap-3"
            style={{ paddingBottom: 'var(--dock-bottom)' }}
          >
            <NotionGlassButton
              variant="dock"
              onClick={openOutlineSheet}
              aria-label="页面目录大纲"
              className="notion-glass-clear pointer-events-auto shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <Menu className="relative z-10 w-[22px] h-[22px]" strokeWidth={2} />
            </NotionGlassButton>
            <NotionGlassButton
              variant="dock"
              onClick={(e) => askPageAi(rectOf(e.currentTarget))}
              aria-label="万事问 AI"
              className="notion-glass-clear pointer-events-auto flex-1 h-12 rounded-full pl-2 pr-4 flex items-center gap-2.5 text-left min-w-0"
            >
              <NotionAiAvatar size={32} disc="white" className="relative z-10 shrink-0" />
              <span className="relative z-10 text-[17px] text-[#73726E] dark:text-[#9B9A97] truncate select-none">
                万事问 AI
              </span>
            </NotionGlassButton>
            {!isReadOnly && (
              <NotionGlassButton
                variant="dock"
                onClick={createSubpage}
                aria-label="新建子页面"
                className="notion-glass-clear pointer-events-auto shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
              >
                <NotionComposeIcon className="relative z-10 w-[24px] h-[24px]" />
              </NotionGlassButton>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Page Outline / Table of Contents Sheet */}
      <ActionSheet
        open={showOutlineSheet}
        title="页面目录"
        subtitle={titleLabel}
        onClose={() => setShowOutlineSheet(false)}
      >
        <div className="space-y-0.5 px-1 pb-2">
          {outlineHeadings.length === 0 ? (
            <p className="px-3 py-5 text-[14px] text-[#8F8E8A] dark:text-[#8E8C87]">
              当前页面还没有标题（H1/H2/H3）。添加标题后可在此快速跳转目录。
            </p>
          ) : (
            outlineHeadings.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => {
                  setShowOutlineSheet(false);
                  requestAnimationFrame(() => editorRef.current?.scrollToBlock(h.id));
                }}
                style={{ paddingLeft: `${12 + (Math.max(1, h.level) - 1) * 16}px` }}
                className="w-full min-h-[40px] pr-3 py-2 rounded-xl text-left text-[15px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.045] dark:hover:bg-white/[0.06] truncate"
              >
                {h.text}
              </button>
            ))
          )}
        </div>
      </ActionSheet>

      {/* Page Actions (···) */}
      <ActionSheet open={showPageActions} title={titleText.trim() || '页面操作'} onClose={() => setShowPageActions(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          {[
            ...(!isReadOnly
              ? [
                  {
                    key: 'fav',
                    icon: <Star className={`w-[18px] h-[18px] ${page?.favorite ? 'fill-amber-400 text-amber-400' : 'text-[#787774]'}`} />,
                    label: page?.favorite ? '取消收藏' : '收藏页面',
                    run: () => {
                      if (page) void handleMetaUpdate({ favorite: !page.favorite });
                      setShowPageActions(false);
                    },
                  },
                  {
                    key: 'ai',
                    icon: <Sparkles className="w-[18px] h-[18px] text-[#787774]" />,
                    label: '在此页用 AI 写作',
                    run: () => {
                      setShowPageActions(false);
                      requestAnimationFrame(() => editorRef.current?.openAi());
                    },
                  },
                  {
                    key: 'icon',
                    icon: <Smile className="w-[18px] h-[18px] text-[#787774]" />,
                    label: '设置图标',
                    run: () => {
                      setShowPageActions(false);
                      setShowIconPicker(true);
                    },
                  },
                  {
                    key: 'cover',
                    icon: <ImageIcon className="w-[18px] h-[18px] text-[#787774]" />,
                    label: '设置封面',
                    run: () => {
                      setShowPageActions(false);
                      setShowCoverPicker(true);
                    },
                  },
                  {
                    key: 'history',
                    icon: <History className="w-[18px] h-[18px] text-[#787774]" />,
                    label: '版本历史与恢复',
                    run: () => void openRevisionsSheet(),
                  },
                  {
                    key: 'move',
                    icon: <FolderInput className="w-[18px] h-[18px] text-[#787774]" />,
                    label: '移动到…',
                    run: () => {
                      setShowPageActions(false);
                      setShowMovePicker(true);
                    },
                  },
                  {
                    key: 'duplicate',
                    label: '创建页面副本',
                    icon: <Copy className="w-[18px] h-[18px] text-[#787774]" />,
                    run: async () => {
                      setShowPageActions(false);
                      try {
                        editorRef.current?.flush();
                        await sync.flush();
                        const copy = await api.duplicatePage(pageId);
                        onPageMutated(copy);
                        onNotify('已创建副本');
                      } catch (error) {
                        onNotify(error instanceof Error ? error.message : '复制失败');
                      }
                    },
                  },
                ]
              : []),
            { key: 'export', icon: <Download className="w-[18px] h-[18px] text-[#787774]" />, label: '导出 Markdown', run: exportPageMarkdown },
            {
              key: 'link',
              icon: <Copy className="w-[18px] h-[18px] text-[#787774]" />,
              label: '复制页面链接',
              run: async () => {
                setShowPageActions(false);
                const url = `${window.location.origin}/page/${encodeURIComponent(pageId)}`;
                try {
                  if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
                  await navigator.clipboard.writeText(url);
                  onNotify('已复制页面链接');
                } catch {
                  onNotify('复制失败，请手动复制地址栏链接');
                }
              },
            },
          ].map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => void item.run()}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}

          {!isReadOnly && (
            <>
              <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />

              <button
                type="button"
                onClick={() => {
                  setShowPageActions(false);
                  onTrashPage(pageId);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-red-500 hover:bg-red-500/10"
              >
                <Trash2 className="w-[18px] h-[18px]" />
                <span>移入回收站</span>
              </button>
            </>
          )}
        </div>
      </ActionSheet>

      {/* Version History */}
      <ActionSheet open={showRevisions} title="版本历史" subtitle="轻点“恢复”，回到那个时间的内容" onClose={() => setShowRevisions(false)}>
        <div className="space-y-1.5 p-1">
          {revisions.length === 0 ? (
            <p className="p-4 text-[14px] text-[#787774]">还没有历史版本。</p>
          ) : (
            revisions.map((rev) => (
              <div key={rev.id} className="p-3 rounded-xl bg-[#F7F7F5] dark:bg-[#202020] flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[14.5px] font-medium truncate tabular-nums">
                    {friendlyTime(rev.createdAt)} · {rev.actor === 'ai' ? 'AI 编辑' : rev.actor === 'system' ? '系统' : '你编辑'}
                  </div>
                  {rev.summary && (
                    <div className="text-[12.5px] text-[#787774] dark:text-[#9B9A97] mt-0.5 truncate">{rev.summary}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void restoreRevision(rev)}
                  className="shrink-0 h-9 px-3 rounded-lg flex items-center gap-1 text-[13px] bg-black/[0.07] dark:bg-white/[0.10] hover:bg-black/[0.12] dark:hover:bg-white/[0.16]"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>恢复</span>
                </button>
              </div>
            ))
          )}
        </div>
      </ActionSheet>

      {/* Icon Picker */}
      <ActionSheet open={showIconPicker} title="选择页面图标" onClose={() => setShowIconPicker(false)}>
        <div className="p-2">
          <div className="grid grid-cols-5 gap-2">
            {EMOJI_CHOICES.map((em) => (
              <button
                key={em}
                type="button"
                onClick={() => {
                  void handleMetaUpdate({ icon: em });
                  setShowIconPicker(false);
                }}
                className="h-12 rounded-xl text-[24px] flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              >
                {em}
              </button>
            ))}
          </div>
          {page?.icon && (
            <button
              type="button"
              onClick={() => {
                void handleMetaUpdate({ icon: null });
                setShowIconPicker(false);
              }}
              className="mt-3 w-full h-10 rounded-xl text-[14px] text-red-500 hover:bg-red-500/10"
            >
              移除图标
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Cover Picker */}
      <ActionSheet open={showCoverPicker} title="选择封面样式" onClose={() => setShowCoverPicker(false)}>
        <div className="p-2 space-y-2">
          {COVER_PRESETS.map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={() => {
                void handleMetaUpdate({ coverKey: c.key });
                setShowCoverPicker(false);
              }}
              className={`w-full h-14 rounded-xl bg-gradient-to-r ${c.style} px-4 flex items-center justify-between text-white text-[14px] font-medium`}
            >
              <span>{c.label}</span>
              {page?.coverKey === c.key && <Check className="w-4 h-4" />}
            </button>
          ))}
          {page?.coverKey && (
            <button
              type="button"
              onClick={() => {
                void handleMetaUpdate({ coverKey: null });
                setShowCoverPicker(false);
              }}
              className="w-full h-10 rounded-xl text-[14px] text-red-500 hover:bg-red-500/10"
            >
              移除封面
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Move Page Picker */}
      <ActionSheet open={showMovePicker} title="移动页面到" onClose={() => setShowMovePicker(false)}>
        <div className="space-y-0.5 px-1 pb-2">
          <button
            type="button"
            onClick={async () => {
              setShowMovePicker(false);
              if (await handleMetaUpdate({ parentId: null })) {
                onNotify('已移动到私人根目录');
              }
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span>📁</span>
            <span>私人根目录</span>
          </button>
          {showMovePicker &&
            allPages
            .filter((p) => p.id !== pageId && !wouldCreateCycle(allPages, pageId, p.id))
            .map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={async () => {
                  setShowMovePicker(false);
                  if (await handleMetaUpdate({ parentId: p.id })) {
                    onNotify(`已移动到「${p.title}」下`);
                  }
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span>{safeIcon(p.icon) || '📄'}</span>
                <span className="truncate">{p.title}</span>
              </button>
            ))}
        </div>
      </ActionSheet>
    </div>
  );
};
