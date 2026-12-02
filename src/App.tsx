import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, MotionConfig, useMotionValue, useTransform } from 'motion/react';
import type {
  BootstrapPayload,
  ChatThread,
  ContextScope,
  Page,
  PageWithBlocks,
  ThemePreference,
} from './types/workspace';
import { api } from './lib/api';
import { offlineStore } from './lib/offlineStore';
import { useVisualViewport } from './lib/viewport';
import { NOTION_SPRINGS } from './lib/motion';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { TopCapsuleNav, type MainTab } from './components/TopCapsuleNav';
import { HomeView } from './components/HomeView';
import { ChatsView } from './components/ChatsView';
import { FloatingDock } from './components/FloatingDock';
import { PageEditorView } from './components/PageEditorView';
import { AiChatPanel } from './components/AiChatPanel';
import { SearchView } from './components/SearchView';
import { SettingsView } from './components/SettingsView';
import { NotionAiAvatar } from './components/NotionIcons';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginScreen } from './components/LoginScreen';
import { MobileOverlayShell, type ModalPullHandlers } from './components/MobileOverlayShell';
import { setRegisteredPages } from './editor/pagesRegistry';

type OverlayRoute =
  | { kind: 'none' }
  | { kind: 'page'; pageId: string }
  | { kind: 'chat'; threadId: string | null; scope: ContextScope; agentId: string }
  | { kind: 'search' }
  | { kind: 'settings' };

function parseLocationToRoute(pathname: string): { tab?: MainTab; overlay: OverlayRoute } {
  if (pathname === '/chats') return { tab: 'chats', overlay: { kind: 'none' } };
  if (pathname === '/search') return { overlay: { kind: 'search' } };
  if (pathname === '/settings') return { overlay: { kind: 'settings' } };
  if (pathname.startsWith('/page/')) {
    const pageId = decodeURIComponent(pathname.slice(6));
    if (pageId) return { overlay: { kind: 'page', pageId } };
  }
  if (pathname.startsWith('/chat/')) {
    const rawId = decodeURIComponent(pathname.slice(6));
    return {
      overlay: {
        kind: 'chat',
        threadId: rawId === 'new' ? null : rawId,
        scope: { mode: 'workspace', pageIds: [] },
        agentId: 'agent-personal',
      },
    };
  }
  return { tab: 'home', overlay: { kind: 'none' } };
}

function applyThemeToDocument(theme: ThemePreference) {
  const isDark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', isDark);
  try {
    localStorage.setItem('notion_pwa_theme', theme);
  } catch {
    // ignore
  }
}

export default function App() {
  const viewport = useVisualViewport();
  const isOnline = useOnlineStatus();
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 768px)').matches : false
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [isWide, setIsWide] = useState<boolean>(() => window.matchMedia('(min-width: 1180px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1180px)');
    const onChange = (e: MediaQueryListEvent) => setIsWide(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [sideAi, setSideAi] = useState<{
    scope: ContextScope;
    agentId: string;
    threadId: string | null;
    key: number;
  } | null>(null);

  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [activeTab, setActiveTab] = useState<MainTab>(() => {
    const parsed = parseLocationToRoute(window.location.pathname);
    if (parsed.tab) return parsed.tab;
    try {
      const saved = localStorage.getItem('notion_last_tab');
      if (saved === 'chats') return 'chats';
    } catch {
      // ignore
    }
    return 'home';
  });
  const [overlay, setOverlay] = useState<OverlayRoute>(() => parseLocationToRoute(window.location.pathname).overlay);
  const [overlayPresentation, setOverlayPresentation] = useState<'push' | 'modal'>('push');
  const [previousOverlay, setPreviousOverlay] = useState<OverlayRoute>({ kind: 'none' });
  const [searchQuery, setSearchQuery] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [tabSwipeProgress, setTabSwipeProgress] = useState<number>(() => (activeTab === 'chats' ? 1 : 0));
  const toastTimer = useRef<number | null>(null);
  const pagerRef = useRef<HTMLDivElement | null>(null);
  const pagerRafRef = useRef<number | null>(null);
  const pagerSettleTimerRef = useRef<number | null>(null);

  // Drives real-time underlying shell parallax (-24% -> 0%) and dimming scrim on mobile overlays
  const overlayProgress = useMotionValue(0);
  const baseParallaxX = useTransform(overlayProgress, [0, 1], ['0%', '-24%']);
  const baseScrimOpacity = useTransform(overlayProgress, [0, 1], [0, 0.14]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const refreshBootstrap = useCallback(async () => {
    try {
      const fresh = await api.getBootstrap();
      setData(fresh);
      applyThemeToDocument(fresh.theme);
      await offlineStore.setBootstrap(fresh);
    } catch {
      // keep cached bootstrap when offline
    }
  }, []);

  // Load cached bootstrap immediately (≤200ms target), then sync fresh server state
  useEffect(() => {
    const onAuth = () => setNeedsLogin(true);
    window.addEventListener('mynotion:auth-required', onAuth);
    api
      .authStatus()
      .then((s) => {
        if (s.required && !s.authenticated) setNeedsLogin(true);
      })
      .catch(() => {});
    return () => window.removeEventListener('mynotion:auth-required', onAuth);
  }, []);

  useEffect(() => {
    // Warm the editor chunk while the user is still on the home screen.
    const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
    const warm = () => void import('./editor/NotionEditor');
    if (idle) idle(warm);
    else window.setTimeout(warm, 1200);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      const cached = await offlineStore.getBootstrap();
      if (!cancelled && cached) {
        setData(cached);
        applyThemeToDocument(cached.theme);
      }
      await refreshBootstrap();
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [refreshBootstrap]);

  // Replay queued offline page operations when connectivity returns
  useEffect(() => {
    if (!isOnline) return;
    const replayQueue = async () => {
      const queued = await offlineStore.listQueuedOps();
      if (queued.length === 0) return;
      let synced = 0;
      for (const item of queued) {
        try {
          await api.applyPageOps(item.pageId, {
            baseRevision: item.baseRevision,
            title: item.title,
            operations: item.operations,
            opId: item.opId,
            summary: '离线草稿自动同步',
          });
          await offlineStore.removeQueuedOp(item.id);
          synced += 1;
        } catch {
          // Stop on conflict/error so user can inspect cleanly
          break;
        }
      }
      if (synced > 0) {
        notify(`已同步 ${synced} 条离线草稿`);
        await refreshBootstrap();
      }
    };
    void replayQueue();
  }, [isOnline, notify, refreshBootstrap]);

  // Listen to browser back / forward
  useEffect(() => {
    const onPopState = () => {
      const parsed = parseLocationToRoute(window.location.pathname);
      if (parsed.tab) setActiveTab(parsed.tab);
      setOverlay(parsed.overlay);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Listen to OS color scheme changes when theme === 'system'
  useEffect(() => {
    if (data?.theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyThemeToDocument('system');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [data?.theme]);

  const pushPath = (path: string) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
  };

  // Sync horizontal pager position on initial mount when starting on 'chats'
  useEffect(() => {
    const pager = pagerRef.current;
    if (!pager) return;
    if (activeTab === 'chats' && pager.clientWidth > 0) {
      pager.scrollTo({ left: pager.clientWidth, behavior: 'instant' });
      setTabSwipeProgress(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen to native scrollsnapchange (with scroll-settle fallback for Safari) to sync Home <-> Chats swipe
  useEffect(() => {
    const pager = pagerRef.current;
    if (!pager) return;

    const commitTab = (idx: number) => {
      const nextTab: MainTab = idx >= 1 ? 'chats' : 'home';
      setActiveTab((prev) => {
        if (prev === nextTab) return prev;
        try {
          localStorage.setItem('notion_last_tab', nextTab);
        } catch {
          // ignore
        }
        if (overlay.kind === 'none') {
          window.history.replaceState({}, '', nextTab === 'home' ? '/' : '/chats');
        }
        return nextTab;
      });
      setTabSwipeProgress(idx >= 1 ? 1 : 0);
    };

    const onScroll = () => {
      if (pagerRafRef.current === null) {
        pagerRafRef.current = window.requestAnimationFrame(() => {
          pagerRafRef.current = null;
          const w = pager.clientWidth;
          if (w > 0) {
            setTabSwipeProgress(Math.max(0, Math.min(1, pager.scrollLeft / w)));
          }
        });
      }
      if (!('onscrollsnapchange' in HTMLElement.prototype)) {
        if (pagerSettleTimerRef.current !== null) window.clearTimeout(pagerSettleTimerRef.current);
        pagerSettleTimerRef.current = window.setTimeout(() => {
          const w = pager.clientWidth;
          if (w > 0) commitTab(Math.round(pager.scrollLeft / w));
        }, 120);
      }
    };

    const onSnapChange = () => {
      const w = pager.clientWidth;
      if (w > 0) commitTab(Math.round(pager.scrollLeft / w));
    };

    pager.addEventListener('scroll', onScroll, { passive: true });
    pager.addEventListener('scrollsnapchange', onSnapChange as EventListener);
    return () => {
      pager.removeEventListener('scroll', onScroll);
      pager.removeEventListener('scrollsnapchange', onSnapChange as EventListener);
      if (pagerRafRef.current !== null) window.cancelAnimationFrame(pagerRafRef.current);
      if (pagerSettleTimerRef.current !== null) window.clearTimeout(pagerSettleTimerRef.current);
    };
  }, [overlay.kind]);

  const handleSelectTab = (tab: MainTab) => {
    setActiveTab(tab);
    try {
      localStorage.setItem('notion_last_tab', tab);
    } catch {
      // ignore
    }
    const pager = pagerRef.current;
    if (pager && pager.clientWidth > 0) {
      // behavior: 'auto' defers to CSS @media (prefers-reduced-motion: no-preference) smooth scroll
      pager.scrollTo({ left: tab === 'chats' ? pager.clientWidth : 0, behavior: 'auto' });
    } else {
      setTabSwipeProgress(tab === 'chats' ? 1 : 0);
    }
    if (window.innerWidth < 768) {
      setOverlay({ kind: 'none' });
    }
    pushPath(tab === 'home' ? '/' : '/chats');
  };

  const handleOpenPage = (pageId: string) => {
    setPreviousOverlay(overlay);
    setOverlayPresentation('push');
    setOverlay({ kind: 'page', pageId });
    pushPath(`/page/${encodeURIComponent(pageId)}`);
  };

  const handleOpenThread = (threadId: string) => {
    setPreviousOverlay(overlay);
    setOverlayPresentation('push');
    const defaultAgentId = data?.agents[0]?.id || 'agent-personal';
    setOverlay({
      kind: 'chat',
      threadId,
      scope: { mode: 'workspace', pageIds: [] },
      agentId: defaultAgentId,
    });
    pushPath(`/chat/${encodeURIComponent(threadId)}`);
  };

  const handleOpenBlankAi = (options?: {
    scope?: ContextScope;
    agentId?: string;
    presentation?: 'push' | 'modal';
  }) => {
    setPreviousOverlay(overlay);
    setOverlayPresentation(options?.presentation ?? 'modal');
    const defaultAgentId = options?.agentId || data?.agents[0]?.id || 'agent-personal';
    setOverlay({
      kind: 'chat',
      threadId: null,
      scope: options?.scope || { mode: 'workspace', pageIds: [] },
      agentId: defaultAgentId,
    });
    pushPath('/chat/new');
  };

  const handleOpenSearch = () => {
    setPreviousOverlay(overlay);
    setOverlayPresentation('push');
    setOverlay({ kind: 'search' });
    pushPath('/search');
  };

  const handleOpenSettings = () => {
    setPreviousOverlay(overlay);
    setOverlayPresentation('push');
    setOverlay({ kind: 'settings' });
    pushPath('/settings');
  };

  const handleCloseOverlay = () => {
    if (overlay.kind === 'chat' && previousOverlay.kind === 'page') {
      setOverlay(previousOverlay);
      pushPath(`/page/${encodeURIComponent(previousOverlay.pageId)}`);
      return;
    }
    setOverlay({ kind: 'none' });
    pushPath(activeTab === 'home' ? '/' : '/chats');
  };

  const handleCreatePage = async (parentId: string | null) => {
    try {
      const created = await api.createPage({ parentId, title: '' });
      await refreshBootstrap();
      handleOpenPage(created.id);
    } catch (err) {
      notify(err instanceof Error ? err.message : '新建页面失败');
    }
  };

  const handleToggleFavorite = async (page: Page) => {
    try {
      await api.updatePageMeta(page.id, { favorite: !page.favorite });
      await refreshBootstrap();
      notify(page.favorite ? '已取消收藏' : '已加入收藏');
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleMovePage = async (pageId: string, newParentId: string | null) => {
    try {
      await api.updatePageMeta(pageId, { parentId: newParentId });
      await refreshBootstrap();
      notify('已移动页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动失败');
    }
  };

  const handleTrashPage = async (pageId: string) => {
    try {
      await api.trashPage(pageId);
      if (overlay.kind === 'page' && overlay.pageId === pageId) {
        setOverlay({ kind: 'none' });
        pushPath('/');
      }
      await refreshBootstrap();
      notify('已移入回收站，可在设置中恢复');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleRestorePage = async (pageId: string) => {
    try {
      await api.restorePage(pageId);
      await refreshBootstrap();
      notify('已恢复页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '恢复失败');
    }
  };

  const handlePermanentDeletePage = async (pageId: string) => {
    try {
      await api.permanentlyDeletePage(pageId);
      await refreshBootstrap();
      notify('已彻底删除页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handlePageMutated = (updated: PageWithBlocks) => {
    setData((prev) => {
      if (!prev) return prev;
      const pages = prev.pages.map((p) =>
        p.id === updated.id
          ? {
              ...p,
              title: updated.title,
              icon: updated.icon,
              coverKey: updated.coverKey,
              favorite: updated.favorite,
              parentId: updated.parentId,
              revision: updated.revision,
              updatedAt: updated.updatedAt,
            }
          : p
      );
      const recent = prev.recent.map((r) =>
        r.kind === 'page' && r.targetId === updated.id
          ? { ...r, title: updated.title || '无标题', icon: updated.icon }
          : r
      );
      return { ...prev, pages, recent };
    });
  };

  const handleRenameThread = async (threadId: string, title: string) => {
    try {
      await api.updateThread(threadId, { title });
      await refreshBootstrap();
    } catch (err) {
      notify(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleTogglePinThread = async (thread: ChatThread) => {
    try {
      await api.updateThread(thread.id, { pinned: !thread.pinned });
      await refreshBootstrap();
      notify(thread.pinned ? '已取消置顶' : '已置顶对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleDeleteThread = async (threadId: string) => {
    try {
      await api.deleteThread(threadId);
      if (overlay.kind === 'chat' && overlay.threadId === threadId) {
        setOverlay({ kind: 'none' });
        pushPath('/chats');
      }
      await refreshBootstrap();
      notify('已删除对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleChangeTheme = async (theme: ThemePreference) => {
    applyThemeToDocument(theme);
    setData((prev) => (prev ? { ...prev, theme } : prev));
    try {
      await api.updateSettings({ theme });
    } catch {
      // local preference already applied
    }
  };

  const handleChangeDefaultModel = async (defaultModelRef: string) => {
    setData((prev) => (prev ? { ...prev, defaultModelRef } : prev));
    try {
      await api.updateSettings({ defaultModelRef });
      notify('已更新默认模型');
    } catch {
      notify('更新默认模型失败');
    }
  };

  const pages = data?.pages || [];

  useEffect(() => {
    setRegisteredPages(data?.pages || []);
  }, [data?.pages]);
  const trashedPages = data?.trashedPages || [];
  const threads = data?.threads || [];
  const recent = data?.recent || [];
  const agents = data?.agents || [];
  const providers = data?.providers || [];
  const defaultModelRef = data?.defaultModelRef || 'gemini:gemini-4-hydrogen';

  const activePageId = overlay.kind === 'page' ? overlay.pageId : null;
  const activeThreadId = overlay.kind === 'chat' ? overlay.threadId : null;

  // Wide desktop: page AI opens as a side panel next to the page (like Notion), so edits are visible live.
  const openPageAi = (pageObj: PageWithBlocks, selection?: { blockId: string; text: string }) => {
    const scope: ContextScope = {
      mode: 'page',
      pageIds: [pageObj.id],
      selection: selection ? { pageId: pageObj.id, blockId: selection.blockId, text: selection.text } : undefined,
    };
    if (isDesktop && isWide) {
      setSideAi({ scope, agentId: data?.agents[0]?.id || 'agent-personal', threadId: null, key: Date.now() });
      return;
    }
    handleOpenBlankAi({ scope });
  };

  const renderSideAi = () => {
    if (!sideAi) return null;
    return (
      <aside className="w-[420px] shrink-0 h-full flex flex-col border-l border-black/[0.07] dark:border-white/[0.07]">
        <AiChatPanel
          key={`side-${sideAi.key}`}
          threadId={sideAi.threadId}
          initialScope={sideAi.scope}
          initialAgentId={sideAi.agentId}
          defaultModelRef={defaultModelRef}
          pages={pages}
          agents={agents}
          providers={providers}
          compact
          onClose={() => setSideAi(null)}
          onOpenHistory={() => {
            setActiveTab('chats');
            pushPath('/chats');
          }}
          onOpenPage={handleOpenPage}
          onNewChat={() => setSideAi((prev) => (prev ? { ...prev, threadId: null, key: Date.now() } : prev))}
          onThreadChanged={(newTid) => setSideAi((prev) => (prev ? { ...prev, threadId: newTid } : prev))}
          onWorkspaceMutated={() => void refreshBootstrap()}
          onNotify={notify}
        />
      </aside>
    );
  };

  const renderDetailPane = (modalPullHandlers?: ModalPullHandlers) => {
    if (overlay.kind === 'page') {
      return (
        <PageEditorView
          key={overlay.pageId}
          pageId={overlay.pageId}
          allPages={pages}
          defaultModelRef={defaultModelRef}
          isOnline={isOnline}
          onBack={handleCloseOverlay}
          onOpenPage={handleOpenPage}
          onOpenPageAi={openPageAi}

          onCreateSubpage={(pid) => void handleCreatePage(pid)}
          onPageMutated={handlePageMutated}
          onTrashPage={(pid) => void handleTrashPage(pid)}
          onNotify={notify}
        />
      );
    }

    if (overlay.kind === 'chat') {
      return (
        <AiChatPanel
          key="ai-chat-panel"
          threadId={overlay.threadId}
          initialScope={overlay.scope}
          initialAgentId={overlay.agentId}
          defaultModelRef={defaultModelRef}
          pages={pages}
          agents={agents}
          providers={providers}
          isModal={!isDesktop && overlayPresentation === 'modal'}
          modalPullHandlers={!isDesktop && overlayPresentation === 'modal' ? modalPullHandlers : undefined}
          onClose={handleCloseOverlay}
          onOpenHistory={() => {
            setActiveTab('chats');
            setOverlay({ kind: 'none' });
            pushPath('/chats');
          }}
          onOpenPage={handleOpenPage}
          onNewChat={() => handleOpenBlankAi({ agentId: overlay.agentId, presentation: overlayPresentation })}
          onThreadChanged={(newTid) => {
            setOverlay((prev) =>
              prev.kind === 'chat' ? { ...prev, threadId: newTid } : prev
            );
            pushPath(`/chat/${encodeURIComponent(newTid)}`);
          }}
          onWorkspaceMutated={() => void refreshBootstrap()}
          onNotify={notify}
        />
      );
    }

    if (overlay.kind === 'search') {
      return (
        <SearchView
          initialQuery={searchQuery}
          recent={recent}
          onQueryChange={setSearchQuery}
          onClose={handleCloseOverlay}
          onOpenPage={handleOpenPage}
          onOpenThread={handleOpenThread}
        />
      );
    }

    if (overlay.kind === 'settings') {
      return (
        <SettingsView
          theme={data?.theme || 'dark'}
          defaultModelRef={defaultModelRef}
          fastModelRef={data?.fastModelRef || ''}
          onChangeFastModel={(m) => {
            setData((prev) => (prev ? { ...prev, fastModelRef: m } : prev));
            api
              .updateSettings({ fastModelRef: m })
              .then(() => notify('已更新编辑器 AI 模型'))
              .catch(() => notify('更新失败'));
          }}
          providers={providers}
          trashedPages={trashedPages}
          onClose={handleCloseOverlay}
          onChangeTheme={(t) => void handleChangeTheme(t)}
          onChangeDefaultModel={(m) => void handleChangeDefaultModel(m)}
          onRestorePage={(pid) => void handleRestorePage(pid)}
          onPermanentDeletePage={(pid) => void handlePermanentDeletePage(pid)}
          onImportCommitted={() => void refreshBootstrap()}
          onNotify={notify}
        />
      );
    }

    // Desktop default right workspace pane when no page/chat is selected:
    // Directly show the most recently opened page so desktop 1440px is immediately productive!
    const fallbackPage =
      pages.find((p) => p.id === 'page-4000-weeks') || pages[0] || null;
    if (fallbackPage) {
      return (
        <PageEditorView
          key={`desktop-${fallbackPage.id}`}
          pageId={fallbackPage.id}
          allPages={pages}
          defaultModelRef={defaultModelRef}
          isOnline={isOnline}
          onBack={() => {}}
          onOpenPage={handleOpenPage}
          onOpenPageAi={openPageAi}

          onCreateSubpage={(pid) => void handleCreatePage(pid)}
          onPageMutated={handlePageMutated}
          onTrashPage={(pid) => void handleTrashPage(pid)}
          onNotify={notify}
          trackRecent={false}
          hideBack
        />
      );
    }

    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-[#777773] dark:text-[#8E8C87]">
        <NotionAiAvatar size={44} className="mb-3 opacity-85" />
        <p className="text-[15px]">从左侧选择一篇文档或对话，或点击“万事问 AI”开始创作。</p>
      </div>
    );
  };

  if (needsLogin) {
    return (
      <LoginScreen
        onSuccess={() => {
          setNeedsLogin(false);
          void refreshBootstrap();
        }}
      />
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary fallbackTitle="工作区暂时遇到异常" onReset={() => void refreshBootstrap()}>
        <div
          className="relative w-full flex overflow-hidden bg-[#FFFFFF] dark:bg-[#191919] text-[#191919] dark:text-[#EBEBEB]"
          style={{ height: 'var(--app-height, 100dvh)' }}
        >
          {/* Left Column (Full-screen primary shell on iPhone/mobile with live parallax under pushed views; 390px rail on desktop >= md) */}
          <motion.div
            style={!isDesktop && overlayPresentation === 'push' ? { x: baseParallaxX } : undefined}
            className="relative w-full md:w-[390px] lg:w-[410px] shrink-0 h-full flex flex-col bg-[#FFFFFF] dark:bg-[#191919] md:border-r md:border-black/[0.07] dark:md:border-white/[0.07] will-change-transform"
          >
            <TopCapsuleNav
              activeTab={activeTab}
              swipeProgress={tabSwipeProgress}
              userInitial={data?.user.initial || 'L'}
              onSelectTab={handleSelectTab}
              onOpenSettings={handleOpenSettings}
            />

            {/* Native horizontal scroll-snap pager: swipe left/right between Home & Chats (Video 00:03-00:05, 01:53-01:54) */}
            <div ref={pagerRef} className="notion-tab-pager relative flex-1 min-h-0">
              <div
                className="notion-tab-pane"
                aria-hidden={activeTab !== 'home'}
                inert={activeTab !== 'home'}
              >
                <HomeView
                  pages={pages}
                  recent={recent}
                  activePageId={activePageId}
                  isBootstrapping={!data}
                  onOpenPage={handleOpenPage}
                  onOpenThread={handleOpenThread}
                  onCreatePage={(pid) => void handleCreatePage(pid)}
                  onToggleFavorite={(p) => void handleToggleFavorite(p)}
                  onMovePage={(pid, newParent) => void handleMovePage(pid, newParent)}
                  onTrashPage={(pid) => void handleTrashPage(pid)}
                  onNotify={notify}
                />
              </div>

              <div
                className="notion-tab-pane"
                aria-hidden={activeTab !== 'chats'}
                inert={activeTab !== 'chats'}
              >
                <ChatsView
                  threads={threads}
                  agents={agents}
                  activeThreadId={activeThreadId}
                  onOpenThread={handleOpenThread}
                  onStartNewChat={(agentId) => handleOpenBlankAi({ agentId, presentation: 'modal' })}
                  onOpenLinkedPage={handleOpenPage}
                  onRenameThread={(tid, title) => void handleRenameThread(tid, title)}
                  onTogglePinThread={(t) => void handleTogglePinThread(t)}
                  onDeleteThread={(tid) => void handleDeleteThread(tid)}
                  onSaveAgent={async (agent) => {
                    await api.saveAgent(agent);
                    await refreshBootstrap();
                    notify('已保存个人代理');
                  }}
                  onDeleteAgent={async (agentId) => {
                    await api.deleteAgent(agentId);
                    await refreshBootstrap();
                    notify('已删除代理');
                  }}
                />
              </div>
            </div>

            {/* Floating 3-piece Liquid Glass Dock */}
            <FloatingDock
              visible={!viewport.isKeyboardOpen}
              composeLabel={activeTab === 'home' ? '新建页面' : '新建对话'}
              onSearch={handleOpenSearch}
              onAskAi={() => handleOpenBlankAi({ presentation: 'modal' })}
              onCompose={() => {
                if (activeTab === 'home') {
                  void handleCreatePage(null);
                } else {
                  handleOpenBlankAi({ presentation: 'modal' });
                }
              }}
            />

            {/* Real-time dimming scrim behind pushed/modal mobile overlays */}
            {!isDesktop && overlay.kind !== 'none' && (
              <motion.div
                aria-hidden="true"
                style={{ opacity: baseScrimOpacity }}
                className="pointer-events-none absolute inset-0 z-35 bg-black"
              />
            )}
          </motion.div>

          {/* Desktop Right Workspace Pane (>= md) */}
          {isDesktop && (
            <div className="flex flex-1 min-w-0 h-full bg-[#FFFFFF] dark:bg-[#191919]">
              <div className="flex flex-1 min-w-0 h-full flex-col">
                <ErrorBoundary fallbackTitle="详情视图出现异常" onReset={handleCloseOverlay}>
                  {renderDetailPane()}
                </ErrorBoundary>
              </div>
              {isWide && overlay.kind !== 'chat' && renderSideAi()}
            </div>
          )}

          {/* Mobile Full-Screen Overlays (< md): Interactive edge swipe-back push OR pull-down card shrink modal */}
          <AnimatePresence>
            {!isDesktop && overlay.kind !== 'none' && (
              <MobileOverlayShell
                key={`mobile-overlay-${overlay.kind}-${overlay.kind === 'page' ? overlay.pageId : overlay.kind === 'chat' ? (overlay.threadId || 'new') : 'view'}`}
                presentation={overlayPresentation}
                overlayProgress={overlayProgress}
                onDismiss={handleCloseOverlay}
              >
                {(modalPullHandlers) => (
                  <ErrorBoundary fallbackTitle="页面视图出现异常" onReset={handleCloseOverlay}>
                    {renderDetailPane(modalPullHandlers)}
                  </ErrorBoundary>
                )}
              </MobileOverlayShell>
            )}
          </AnimatePresence>

          {/* Subtle Offline Banner (Only when actually offline) */}
          <AnimatePresence>
            {!isOnline && (
              <motion.div
                initial={{ opacity: 0, y: -12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={NOTION_SPRINGS.dock}
                role="status"
                className="fixed top-3 left-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-full bg-amber-600 text-white text-[12.5px] font-medium shadow-lg"
              >
                离线模式 · 已启用本地缓存，联网后自动同步
              </motion.div>
            )}
          </AnimatePresence>

          {/* Subtle Toast Feedback */}
          <AnimatePresence>
            {toast && (
              <motion.div
                initial={{ opacity: 0, y: 14, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.97 }}
                transition={NOTION_SPRINGS.dock}
                role="status"
                aria-live="polite"
                className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-[#272725] dark:bg-[#373735] text-white dark:text-[#EBEBEB] text-[13.5px] shadow-xl border border-white/10 whitespace-nowrap"
              >
                {toast}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </ErrorBoundary>
    </MotionConfig>
  );
}
