import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronLeft,
  Copy,
  Download,
  FilePlus,
  FolderInput,
  History,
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
import { api, ApiConflictError } from '../lib/api';
import { liveEditors, offlineStore, queueIdForPage } from '../lib/offlineStore';
import { blocksToMarkdown, cloneBlocksWithFreshIds, getPageAncestors, wouldCreateCycle } from '../lib/workspaceLogic';
import { NOTION_SPRINGS } from '../lib/motion';
import { lazyWithReload } from '../lib/hooks';
import { NotionAiAvatar, NotionComposeIcon } from './NotionIcons';
import { ActionSheet } from './ActionSheet';
import type { EditorBlocks, NotionEditorHandle, OutlineHeading } from '../editor/NotionEditor';

// The block editor is the heaviest chunk; load it on demand (and preload when idle, see App).
const NotionEditor = lazyWithReload(() => import('../editor/NotionEditor').then((m) => ({ default: m.NotionEditor })));
import { OPEN_PAGE_EVENT, PAGE_UPDATED_EVENT } from '../editor/pagesRegistry';

const SAVE_DEBOUNCE_MS = 450;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30_000;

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

interface PageEditorViewProps {
  pageId: string;
  allPages: Page[];
  defaultModelRef: string;
  isOnline: boolean;
  onBack: () => void;
  onOpenPage: (pageId: string) => void;
  onOpenPageAi: (page: PageWithBlocks, selection?: { blockId: string; text: string }) => void;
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
  const [page, setPage] = useState<PageWithBlocks | null>(null);
  const [initialBlocks, setInitialBlocks] = useState<Block[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'offline' | 'conflict' | 'error'>('idle');
  const [conflictPage, setConflictPage] = useState<PageWithBlocks | null>(null);

  const [showPageActions, setShowPageActions] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [revisions, setRevisions] = useState<PageRevision[]>([]);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showMovePicker, setShowMovePicker] = useState(false);
  const [showOutlineSheet, setShowOutlineSheet] = useState(false);
  const [outlineHeadings, setOutlineHeadings] = useState<OutlineHeading[]>([]);
  const [scrolledPastTitle, setScrolledPastTitle] = useState(false);

  const editorRef = useRef<NotionEditorHandle | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const pageRef = useRef<PageWithBlocks | null>(null);
  const titleValueRef = useRef('');
  const blocksRef = useRef<EditorBlocks>([]);
  const saveTimerRef = useRef<number | null>(null);
  const latestRevisionRef = useRef<number>(1);
  const inFlightSaveRef = useRef(false);
  const localEditsRef = useRef(false);
  const pendingSaveRef = useRef<{ pageId: string; title: string; blocks: EditorBlocks; summary: string } | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryDelayRef = useRef(RETRY_MIN_MS);
  const conflictRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
    };
  }, []);
  const onPageMutatedRef = useRef(onPageMutated);
  onPageMutatedRef.current = onPageMutated;

  pageRef.current = page;
  titleValueRef.current = title;
  const getPageTitle = useCallback(() => titleValueRef.current, []);

  const ancestors = useMemo(() => getPageAncestors(allPages, pageId), [allPages, pageId]);
  const parentLabel = ancestors.length > 0 ? ancestors[ancestors.length - 1].title || '无标题' : '私人';

  useEffect(() => {
    onEditModeChange?.(isEditing);
  }, [isEditing, onEditModeChange]);
  useEffect(() => () => onEditModeChange?.(false), [onEditModeChange]);

  // Mentions / sub-page rows inside the editor navigate through a DOM event.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id) onOpenPage(id);
    };
    window.addEventListener(OPEN_PAGE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PAGE_EVENT, onOpen);
  }, [onOpenPage]);

  const applyServerPage = useCallback((fresh: PageWithBlocks, replaceEditor: boolean) => {
    setPage(fresh);
    setTitle(fresh.title);
    latestRevisionRef.current = fresh.revision;
    blocksRef.current = fresh.blocks.map(({ id, parentBlockId, type, content, props }) => ({ id, parentBlockId, type, content, props }));
    if (replaceEditor) editorRef.current?.replaceContent(fresh.blocks);
    requestAnimationFrame(() => autoResizeTextarea(titleRef.current));
  }, []);

  const flushSaveQueue = useCallback(async (): Promise<void> => {
    if (inFlightSaveRef.current) return;
    const job = pendingSaveRef.current;
    if (!job) return;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    pendingSaveRef.current = null;
    inFlightSaveRef.current = true;
    let failed = false;

    const opId = `uop-${job.pageId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const operations = [
      {
        type: 'replace_all' as const,
        blocks: job.blocks.map((b) => ({ id: b.id, parentBlockId: b.parentBlockId, type: b.type, content: b.content, props: b.props })),
      },
    ];
    const enqueueOffline = () =>
      offlineStore.enqueueOp({
        id: queueIdForPage(job.pageId),
        pageId: job.pageId,
        baseRevision: latestRevisionRef.current,
        title: job.title,
        operations,
        opId,
        createdAt: new Date().toISOString(),
      });

    try {
      if (!navigator.onLine) throw new Error('offline');
      setSaveState('saving');
      const res = await api.applyPageOps(job.pageId, {
        baseRevision: latestRevisionRef.current,
        title: job.title,
        operations,
        opId,
        summary: job.summary,
      });
      latestRevisionRef.current = res.page.revision;
      conflictRef.current = false;
      retryDelayRef.current = RETRY_MIN_MS;
      setPage(res.page);
      onPageMutatedRef.current(res.page);
      void offlineStore.setPage(res.page);
      // This save supersedes anything queued for the page while it was offline.
      void offlineStore.removeQueuedOp(queueIdForPage(job.pageId));
      setSaveState((s) => (s === 'conflict' ? s : 'idle'));
    } catch (err) {
      failed = true;
      if (err instanceof ApiConflictError) {
        conflictRef.current = true;
        setConflictPage(err.currentPage);
        setSaveState('conflict');
      } else {
        // Offline or a transient server/network failure: keep the snapshot locally and retry with backoff.
        setSaveState('offline');
        await enqueueOffline();
        if (!pendingSaveRef.current) pendingSaveRef.current = job;
        // After unmount the queued copy is replayed by the app-level sync instead.
        if (mountedRef.current) {
          const delay = retryDelayRef.current;
          retryDelayRef.current = Math.min(RETRY_MAX_MS, delay * 2);
          if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            void flushSaveQueueRef.current();
          }, delay);
        }
      }
    } finally {
      inFlightSaveRef.current = false;
      // A newer snapshot arrived while this one was in flight.
      if (!failed && pendingSaveRef.current) void flushSaveQueueRef.current();
    }
  }, []);
  const flushSaveQueueRef = useRef(flushSaveQueue);
  flushSaveQueueRef.current = flushSaveQueue;

  // Back online: push our latest snapshot right away instead of waiting for the backoff timer.
  useEffect(() => {
    const onOnline = () => {
      if (pendingSaveRef.current && !conflictRef.current) void flushSaveQueueRef.current();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  // While this editor is open it owns the page's offline queue entry (see offlineSync).
  useEffect(() => liveEditors.register(pageId), [pageId]);

  const schedulePersist = useCallback(
    (nextTitle: string, nextBlocks: EditorBlocks, summary = '编辑页面内容') => {
      localEditsRef.current = true;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      const current = pageRef.current;
      if (current) {
        offlineStore.cachePageDraft({
          ...current,
          title: nextTitle,
          blocks: toPageBlocks(pageId, nextBlocks),
          updatedAt: new Date().toISOString(),
        });
      }
      pendingSaveRef.current = { pageId, title: nextTitle, blocks: nextBlocks, summary };
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void flushSaveQueue();
      }, SAVE_DEBOUNCE_MS);
    },
    [pageId, flushSaveQueue]
  );

  // Load from IndexedDB cache first (instant), then refresh from server.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setConflictPage(null);
    setSaveState('idle');
    setIsEditing(false);
    setPage(null);
    setInitialBlocks(null);
    localEditsRef.current = false;

    const loadPage = async () => {
      const cached = await offlineStore.getPage(pageId);
      let shownRevision: number | null = null;
      if (!cancelled && cached) {
        applyServerPage(cached, false);
        setInitialBlocks(cached.blocks);
        shownRevision = cached.revision;
        setLoading(false);
      }
      try {
        const fresh = await api.getPage(pageId);
        if (cancelled) return;
        if (shownRevision === null) {
          applyServerPage(fresh, false);
          setInitialBlocks(fresh.blocks);
        } else if (!localEditsRef.current && fresh.revision !== shownRevision) {
          applyServerPage(fresh, true);
        } else {
          setPage(fresh);
          latestRevisionRef.current = fresh.revision;
        }
        setLoading(false);
        void offlineStore.setPage(fresh);
        if (trackRecent) api.touchRecent('page', pageId).catch(() => {});
      } catch (err) {
        if (cancelled) return;
        if (!cached) {
          setLoadError(err instanceof Error ? err.message : '加载页面失败');
          setLoading(false);
        }
      }
    };

    void loadPage();
    return () => {
      cancelled = true;
      editorRef.current?.flush();
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (pendingSaveRef.current) void flushSaveQueue();
    };
  }, [pageId, trackRecent, applyServerPage, flushSaveQueue]);

  // Reload when the AI agent changed this page on the server.
  useEffect(() => {
    const onUpdated = async (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id !== pageId) return;
      editorRef.current?.flush();
      if (pendingSaveRef.current || inFlightSaveRef.current) {
        // Our own save will hit a revision conflict and surface the banner.
        void flushSaveQueue();
        return;
      }
      try {
        const fresh = await api.getPage(pageId);
        if (fresh.revision !== latestRevisionRef.current) {
          applyServerPage(fresh, true);
          void offlineStore.setPage(fresh);
          onNotify('页面已根据 AI 的修改更新');
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener(PAGE_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(PAGE_UPDATED_EVENT, onUpdated);
  }, [pageId, applyServerPage, flushSaveQueue, onNotify]);

  // Flush pending saves when the tab is hidden / closed.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') {
        editorRef.current?.flush();
        if (saveTimerRef.current) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        void flushSaveQueue();
      }
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [flushSaveQueue]);

  const handleBlocksChange = useCallback(
    (blocks: EditorBlocks) => {
      blocksRef.current = blocks;
      schedulePersist(titleValueRef.current, blocks);
    },
    [schedulePersist]
  );

  const handleTitleChange = (val: string) => {
    setTitle(val);
    schedulePersist(val, blocksRef.current, '修改标题');
  };

  const handleMetaUpdate = async (patch: Parameters<typeof api.updatePageMeta>[1]) => {
    try {
      const updated = await api.updatePageMeta(pageId, patch);
      latestRevisionRef.current = updated.revision;
      setPage(updated);
      onPageMutated(updated);
      void offlineStore.setPage(updated);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新失败');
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

  const restoreRevision = async (revNum: number) => {
    try {
      editorRef.current?.flush();
      const restored = await api.restorePageRevision(pageId, revNum);
      pendingSaveRef.current = null;
      localEditsRef.current = false;
      applyServerPage(restored, true);
      onPageMutated(restored);
      void offlineStore.setPage(restored);
      setShowRevisions(false);
      onNotify(`已恢复至版本 r${revNum}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '恢复版本失败');
    }
  };

  const exportPageMarkdown = () => {
    const md = blocksToMarkdown(title || '无标题', toPageBlocks(pageId, blocksRef.current));
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title || 'page').replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
    setShowPageActions(false);
    onNotify('已导出 Markdown');
  };

  const loadLatestFromConflict = () => {
    if (!conflictPage) return;
    pendingSaveRef.current = null;
    localEditsRef.current = false;
    conflictRef.current = false;
    applyServerPage(conflictPage, true);
    setConflictPage(null);
    setSaveState('idle');
  };

  const resolveConflictKeepBoth = async () => {
    if (!conflictPage) return;
    try {
      const copyTitle = `${title || '无标题'} (冲突副本)`;
      const copy = await api.createPage({ parentId: conflictPage.parentId, title: copyTitle, icon: conflictPage.icon });
      // Fresh ids keep nested blocks attached to their parents inside the copy.
      const copiedBlocks = cloneBlocksWithFreshIds(
        blocksRef.current.map((b) => ({ id: b.id, parentBlockId: b.parentBlockId, type: b.type, content: b.content, props: b.props })),
        () => `blk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      );
      await api.applyPageOps(copy.id, {
        title: copyTitle,
        operations: [{ type: 'replace_all', blocks: copiedBlocks }],
      });
      loadLatestFromConflict();
      onNotify('已保留你的内容为独立副本，并加载最新版本');
    } catch {
      onNotify('创建副本失败');
    }
  };

  const createSubpage = useCallback(() => {
    editorRef.current?.flush();
    void flushSaveQueue().then(() => onCreateSubpage(pageId));
  }, [flushSaveQueue, onCreateSubpage, pageId]);

  const askPageAi = () => {
    if (!page) return;
    editorRef.current?.flush();
    onOpenPageAi({ ...page, title, blocks: toPageBlocks(pageId, blocksRef.current) });
  };

  const openOutlineSheet = () => {
    const liveHeadings = editorRef.current?.getHeadings() || [];
    setOutlineHeadings(liveHeadings);
    setShowOutlineSheet(true);
  };

  const activeCover = COVER_PRESETS.find((c) => c.key === page?.coverKey);
  const isFreshBlankPage = !title.trim() && blocksRef.current.length <= 1;

  if (loading && !page) {
    return (
      <div className="flex-1 flex flex-col bg-[#FFFFFF] dark:bg-[#191919]">
        <div className="h-14 px-3 flex items-center gap-2" style={{ paddingTop: 'var(--safe-top)' }}>
          {!hideBack && (
            <button type="button" onClick={onBack} aria-label="返回" className="w-10 h-10 flex items-center justify-center rounded-full text-[#191919] dark:text-[#EBEBEB]">
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}
        </div>
        {/* Minimalist Notion iOS 3-bar skeleton (Video 01:16) */}
        <div className="max-w-[760px] w-full mx-auto px-6 sm:px-[54px] pt-4 space-y-3.5 animate-pulse">
          <div className="h-4 w-44 rounded-full bg-black/[0.06] dark:bg-white/[0.08]" />
          <div className="h-4 w-36 rounded-full bg-black/[0.055] dark:bg-white/[0.07]" />
          <div className="h-4 w-56 rounded-full bg-black/[0.05] dark:bg-white/[0.06]" />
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
          onClick={onBack}
          className="h-10 px-5 rounded-xl bg-[#37352F] dark:bg-[#E6E6E4] text-white dark:text-[#191919] text-[14.5px]"
        >
          返回主页
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex-1 flex flex-col h-full min-h-0 bg-[#FFFFFF] dark:bg-[#191919]">
      {/* Top bar — Native Notion iOS sticky collapsed title + editing undo/redo/done (Video 01:04, 01:17-01:39, 01:44-01:51) */}
      <header
        className={`shrink-0 z-20 px-2 sm:px-3 pb-1.5 flex items-center justify-between gap-2 bg-[#FFFFFF]/90 dark:bg-[#191919]/90 backdrop-blur-xl transition-[border-color] duration-150 border-b ${
          scrolledPastTitle ? 'border-black/[0.06] dark:border-white/[0.07]' : 'border-transparent'
        }`}
        style={{ paddingTop: 'calc(var(--safe-top) + 6px)' }}
      >
        <div className="flex items-center gap-1 min-w-0 flex-1">
          {!hideBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={`返回${parentLabel}`}
              className="notion-press shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.045] dark:hover:bg-white/[0.06]"
            >
              <ChevronLeft className="w-[21px] h-[21px]" strokeWidth={1.9} />
            </button>
          )}

          {/* Mobile sticky scrolled title stack (Video 01:18, 01:45-01:51) */}
          <div
            className={`sm:hidden min-w-0 flex-1 transition-all duration-200 ${
              scrolledPastTitle ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-1 pointer-events-none'
            }`}
          >
            <div className="text-[14.5px] font-semibold leading-[1.2] text-[#191919] dark:text-[#EBEBEB] truncate">
              {title || '无标题'}
            </div>
            <div className="text-[11.5px] leading-[1.2] text-[#8F8E8A] dark:text-[#8E8C87] truncate mt-0.5">
              {parentLabel}
            </div>
          </div>

          {/* Desktop breadcrumb */}
          <nav className="hidden sm:flex items-center gap-1 min-w-0 text-[14px] text-[#191919] dark:text-[#EBEBEB]" aria-label="页面路径">
            {!hideBack && <span className="text-[#8F8E8A]">{parentLabel} /</span>}
            <span className="truncate max-w-[280px] px-1 py-0.5 font-medium">
              {page?.icon ? `${page.icon} ` : ''}
              {title || '无标题'}
            </span>
          </nav>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {saveState !== 'idle' && (
            <span className="text-[11.5px] text-[#9B9A97] px-1.5 tabular-nums" aria-live="polite">
              {saveState === 'saving' ? '保存中' : !isOnline || saveState === 'offline' ? '离线' : ''}
            </span>
          )}

          {/* Mobile editing controls: Undo / Redo / Done (Video 01:19-01:39) */}
          {isEditing ? (
            <div className="flex items-center gap-0.5 sm:hidden">
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => editorRef.current?.undo()}
                aria-label="撤销"
                className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <Undo2 className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => editorRef.current?.redo()}
                aria-label="重做"
                className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <Redo2 className="w-[18px] h-[18px]" strokeWidth={1.85} />
              </button>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  (document.activeElement as HTMLElement | null)?.blur();
                  setIsEditing(false);
                }}
                aria-label="完成编辑"
                className="notion-press h-8 px-2.5 rounded-full text-[15px] font-medium text-[#2383E2] hover:bg-[#2383E2]/10"
              >
                完成
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={exportPageMarkdown}
              aria-label="导出或分享页面"
              className="sm:hidden notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <Share className="w-[18px] h-[18px]" strokeWidth={1.8} />
            </button>
          )}

          <button
            type="button"
            onClick={askPageAi}
            aria-label="向当前页提问 AI"
            title="针对此页问 AI"
            className="hidden sm:flex h-8 px-2 rounded-lg items-center gap-1.5 text-[14px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <NotionAiAvatar size={18} />
            <span>问 AI</span>
          </button>

          {!isEditing && (
            <button
              type="button"
              onClick={() => setShowPageActions(true)}
              aria-label="页面更多操作"
              className="notion-press w-9 h-9 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <MoreHorizontal className="w-[19px] h-[19px]" />
            </button>
          )}
        </div>
      </header>

      {/* Conflict banner — never silently overwrites */}
      {saveState === 'conflict' && conflictPage && (
        <div className="shrink-0 px-4 py-2.5 bg-amber-500/15 border-b border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
          <span className="text-amber-700 dark:text-amber-300">
            页面已在别处更新（r{conflictPage.revision}），你的修改暂存在本地。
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

      <main
        className="notion-scroll flex-1"
        onScroll={(e) => {
          const past = e.currentTarget.scrollTop > 56;
          if (past !== scrolledPastTitle) setScrolledPastTitle(past);
        }}
      >
        {activeCover && (
          <div className={`group relative h-[28vh] max-h-[260px] min-h-[120px] w-full bg-gradient-to-r ${activeCover.style}`}>
            <button
              type="button"
              onClick={() => setShowCoverPicker(true)}
              className="absolute right-4 bottom-3 h-7 px-2.5 rounded-md bg-white/80 dark:bg-black/50 text-[#191919] dark:text-white/90 text-[12px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
            >
              更换封面
            </button>
          </div>
        )}

        <div className="notion-page max-w-[760px] mx-auto px-6 sm:px-[54px] pb-[42vh]">
          <div className={`group/title ${activeCover ? (page?.icon ? '-mt-[40px]' : 'pt-5') : 'pt-3 sm:pt-[84px]'}`}>
            {page?.icon && (
              <button
                type="button"
                onClick={() => setShowIconPicker(true)}
                aria-label="更换页面图标"
                className="relative mb-2 -ml-1 w-[68px] h-[68px] sm:w-[76px] sm:h-[76px] rounded-lg text-[54px] sm:text-[62px] leading-none flex items-center justify-center hover:bg-black/[0.04] dark:hover:bg-white/[0.06] transition-colors"
              >
                {page.icon}
              </button>
            )}

            {/* Keep mobile reading header 100% pure like Video 01:04/01:17/01:44; show add icon/cover only on blank new page or desktop hover */}
            <div
              className={`items-center gap-1 h-7 -ml-1.5 mb-1 text-[13.5px] text-[#9B9A97] transition-opacity ${
                isFreshBlankPage
                  ? 'flex opacity-100'
                  : 'hidden sm:flex sm:opacity-0 sm:group-hover/title:opacity-100'
              }`}
            >
              {!page?.icon && (
                <button type="button" onClick={() => setShowIconPicker(true)} className="h-7 px-1.5 rounded-md flex items-center gap-1 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">
                  <Smile className="w-4 h-4" />
                  <span>添加图标</span>
                </button>
              )}
              {!page?.coverKey && (
                <button type="button" onClick={() => setShowCoverPicker(true)} className="h-7 px-1.5 rounded-md flex items-center gap-1 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">
                  <ImageIcon className="w-4 h-4" />
                  <span>添加封面</span>
                </button>
              )}
            </div>

            <textarea
              ref={(el) => {
                titleRef.current = el;
                autoResizeTextarea(el);
              }}
              value={title}
              onChange={(e) => {
                handleTitleChange(e.target.value);
                autoResizeTextarea(e.target);
              }}
              onFocus={() => setIsEditing(true)}
              onBlur={() => setIsEditing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  editorRef.current?.focus();
                }
              }}
              rows={1}
              placeholder="无标题"
              aria-label="页面标题"
              className="notion-title w-full bg-transparent resize-none overflow-hidden text-[30px] sm:text-[40px] font-bold leading-[1.2] text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#191919]/20 dark:placeholder:text-white/15 focus:outline-none"
            />
          </div>

          <div className="-mx-6 sm:-mx-[54px] mt-1.5">
            {initialBlocks && (
              <Suspense fallback={<div className="h-32" />}>
              <NotionEditor
                key={pageId}
                ref={editorRef}
                pageId={pageId}
                getPageTitle={getPageTitle}
                initialBlocks={initialBlocks}
                onBlocksChange={handleBlocksChange}
                onCreateSubpage={createSubpage}
                onNotify={onNotify}
                onFocusChange={setIsEditing}
              />
              </Suspense>
            )}
          </div>

          {page && page.backlinks && page.backlinks.length > 0 && (
            <div className="mt-10 pt-4 border-t border-black/[0.07] dark:border-white/[0.08]">
              <div className="text-[12.5px] font-medium text-[#9B9A97] mb-1.5">{page.backlinks.length} 个反向链接</div>
              <div className="space-y-0.5">
                {page.backlinks.map((bl) => (
                  <button
                    key={bl.pageId}
                    type="button"
                    onClick={() => onOpenPage(bl.pageId)}
                    className="w-full h-8 px-2 rounded-md flex items-center gap-2 text-left text-[14px] text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  >
                    <span>{bl.icon || '📄'}</span>
                    <span className="truncate underline decoration-black/20 dark:decoration-white/20 underline-offset-[3px]">{bl.title}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Native Notion iOS Reading Mode Floating Dock (Video 01:04, 01:17, 01:44-01:51): [ ≡ Outline ] [ (Nosy) 万事问 AI ] [ 📝 Compose ] */}
      <AnimatePresence initial={false}>
        {!isEditing && (
          <motion.div
            key="reading-dock"
            initial={{ y: 18, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 18, opacity: 0 }}
            transition={NOTION_SPRINGS.dock}
            className="sm:hidden notion-bottom-fade pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-6 px-4 flex items-center gap-2.5"
            style={{ paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
          >
            <button
              type="button"
              onClick={openOutlineSheet}
              aria-label="页面目录大纲"
              className="pointer-events-auto notion-glass notion-press shrink-0 w-[46px] h-[46px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <Menu className="w-[19px] h-[19px]" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={askPageAi}
              aria-label="万事问 AI"
              className="pointer-events-auto notion-glass notion-press flex-1 h-[46px] rounded-full px-3 flex items-center gap-2 text-left min-w-0"
            >
              <NotionAiAvatar size={26} className="shrink-0" />
              <span className="text-[15.5px] text-[#8E8D89] dark:text-[#9B9A97] truncate">万事问 AI</span>
            </button>
            <button
              type="button"
              onClick={createSubpage}
              aria-label="新建子页面"
              className="pointer-events-auto notion-glass notion-press shrink-0 w-[46px] h-[46px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <NotionComposeIcon className="w-[19px] h-[19px]" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Page Outline / Table of Contents Sheet (triggered by bottom-left ≡ button) */}
      <ActionSheet
        open={showOutlineSheet}
        title="页面目录"
        subtitle={title || '无标题'}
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
                  setTimeout(() => editorRef.current?.scrollToBlock(h.id), 120);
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
      <ActionSheet open={showPageActions} title={title || '页面操作'} onClose={() => setShowPageActions(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          {[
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
                setTimeout(() => editorRef.current?.openAi(), 120);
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
              extra: page ? <span className="ml-auto text-[12.5px] text-[#9B9A97] tabular-nums">r{page.revision}</span> : null,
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
            { key: 'export', icon: <Download className="w-[18px] h-[18px] text-[#787774]" />, label: '导出 Markdown', run: exportPageMarkdown },
            {
              key: 'link',
              icon: <Copy className="w-[18px] h-[18px] text-[#787774]" />,
              label: '复制页面链接',
              run: () => {
                navigator.clipboard?.writeText(`${window.location.origin}/page/${pageId}`).catch(() => {});
                setShowPageActions(false);
                onNotify('已复制页面链接');
              },
            },
          ].map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={item.run}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              {item.icon}
              <span>{item.label}</span>
              {'extra' in item ? item.extra : null}
            </button>
          ))}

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
        </div>
      </ActionSheet>

      {/* Version History */}
      <ActionSheet open={showRevisions} title="版本历史" subtitle="选择任意历史快照一键回滚" onClose={() => setShowRevisions(false)}>
        <div className="space-y-1.5 p-1">
          {revisions.length === 0 ? (
            <p className="p-4 text-[14px] text-[#787774]">暂无历史版本记录。</p>
          ) : (
            revisions.map((rev) => (
              <div key={rev.id} className="p-3 rounded-xl bg-[#F7F7F5] dark:bg-[#202020] flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[14.5px] font-medium truncate">
                    r{rev.newRevision} · {rev.summary}
                  </div>
                  <div className="text-[12px] text-[#787774] dark:text-[#9B9A97] mt-0.5 tabular-nums">
                    {rev.actor === 'ai' ? 'AI' : '手动编辑'} · {new Date(rev.createdAt).toLocaleString('zh-CN')} · {rev.blocksSnapshot.length} 个块
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => restoreRevision(rev.newRevision)}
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
            onClick={() => {
              void handleMetaUpdate({ parentId: null });
              setShowMovePicker(false);
              onNotify('已移动到私人根目录');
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
                onClick={() => {
                  void handleMetaUpdate({ parentId: p.id });
                  setShowMovePicker(false);
                  onNotify(`已移动到「${p.title}」下`);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span>{p.icon || '📄'}</span>
                <span className="truncate">{p.title}</span>
              </button>
            ))}
        </div>
      </ActionSheet>
    </div>
  );
};
