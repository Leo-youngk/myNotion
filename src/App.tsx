import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { animate, AnimatePresence, motion, MotionConfig, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import type {
  AiAvatarId,
  BootstrapPayload,
  ChatThread,
  ClientAction,
  ContextScope,
  Page,
  PageWithBlocks,
  RulePreset,
  ThemePreference,
  WebSearchSettingsSummary,
  WorkspaceProject,
} from './types/workspace';
import { api } from './lib/api';
import { generateUuid } from './lib/uuid';
import { resetAfterCloudRestore } from './lib/workspaceReset';
import { getAiAvatarMeta, normalizeAiAvatarId, setGlobalAiAvatar } from './lib/aiAvatar';
import { offlineStore } from './lib/offlineStore';
import { clearPageSyncSessions, getPageSync, knownPageRevision, PAGE_SYNC_EVENT, persistLocalPageDrafts, replayOfflineQueue, unsyncedDraftKeys } from './lib/offlineSync';
import { hasBootstrapChanged, pageCache, threadCache } from './lib/workspaceCache';
import { blocksToMarkdown } from './lib/workspaceLogic';
import { clearPagePresentations } from './lib/pagePresentation';
import { applyWorkspaceEvents } from './lib/workspaceEvents';
import { BUILT_IN_OUTPUT_STYLES, BUILT_IN_RULE_PRESETS, DEFAULT_STYLE_ID } from './lib/workspaceRules';
import { NOTION_SPRINGS } from './lib/motion';
import { warmWhenIdle } from './lib/idleWarmup';
import { loadAiChatPanel, loadNotionEditor, loadSearchView, loadSettingsView, resolvedAiChatPanel } from './lib/shellWarm';
import { createThrottledWriter } from './lib/shellPersist';
import { CoalescedTask } from './lib/coalescedTask';
import { lazyWithReload, useStableCallback } from './lib/hooks';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { ClaudeSidebar } from './components/ClaudeSidebar';
import { ClaudeBottomTabs, type ClaudePrimaryTab } from './components/ClaudeBottomTabs';
import { ClaudeChatsListView, ClaudeNotesListView } from './components/ClaudeListsView';
import {
  ClaudeProjectsListView,
  ProjectEditorModal,
  ProjectWorkspaceView,
  type ProjectStarterTemplate,
} from './components/ProjectWorkspaceView';
import { PageEditorView } from './components/PageEditorView';
import type { PendingQuickAction } from './components/AiChatPanel';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoginScreen } from './components/LoginScreen';
import {
  COVER_PARALLAX_PERCENT,
  coveredScrimOpacity,
  createLayerMotion,
  dismissLayer,
  MobileOverlayShell,
  type LayerMotion,
  type ModalPullHandlers,
  type Presentation,
  type RectLike,
} from './components/MobileOverlayShell';
import { OPEN_PAGE_EVENT, PAGE_UPDATED_EVENT, requestBlockNavigation, setRegisteredPages } from './editor/pagesRegistry';

// Secondary screens load on demand (and are warmed when the user is quiet or shows intent) to keep cold start light.
// shellWarm caches the resolved AiChatPanel component so a blank chat mounts synchronously inside
// flushSync and tapping "万事问 AI" focuses the textarea on the very first tap (including iOS).
const AiChatPanel = lazyWithReload(loadAiChatPanel);
const SearchView = lazyWithReload(() => loadSearchView().then((m) => ({ default: m.SearchView })));
const SettingsView = lazyWithReload(() => loadSettingsView().then((m) => ({ default: m.SettingsView })));

const screenFallback = <div className="flex-1 bg-[var(--surface-home)]" />;

type MainView = 'chat' | 'chats' | 'projects' | 'project' | 'notes';

type OverlayRoute =
  | { kind: 'page'; pageId: string }
  | { kind: 'search' }
  | { kind: 'settings' };

interface ChatSessionState {
  threadId: string | null;
  scope: ContextScope;
  agentId: string;
  projectId: string | null;
  styleId: string | null;
  presetId: string | null;
  modelRef: string | null;
  focusKey: number;
}

interface ToastAction {
  label: string;
  run: () => void;
}

interface NavEntry {
  key: number;
  route: OverlayRoute;
  presentation: Presentation;
  origin: RectLike | null;
  layer: LayerMotion;
  tracked: boolean;
  animateIn: boolean;
}

const WORKSPACE_SCOPE: ContextScope = { mode: 'workspace', pageIds: [] };

function parseInitialPath(pathname: string): {
  mainView: MainView;
  threadId: string | null;
  projectId: string | null;
  pageId: string | null;
  overlay: OverlayRoute | null;
} {
  if (pathname === '/notes' || pathname === '/chats' || pathname === '/projects' || pathname === '/rules') {
    const mainView = pathname === '/notes' ? 'notes' : pathname === '/chats' ? 'chats' : 'projects';
    return { mainView, threadId: null, projectId: null, pageId: null, overlay: null };
  }
  if (pathname === '/search') {
    return { mainView: 'chat', threadId: null, projectId: null, pageId: null, overlay: { kind: 'search' } };
  }
  if (pathname === '/settings') {
    return { mainView: 'chat', threadId: null, projectId: null, pageId: null, overlay: { kind: 'settings' } };
  }
  if (pathname.startsWith('/project/')) {
    const projectId = decodeURIComponent(pathname.slice(9));
    if (projectId) return { mainView: 'project', threadId: null, projectId, pageId: null, overlay: null };
  }
  if (pathname.startsWith('/page/')) {
    const pageId = decodeURIComponent(pathname.slice(6));
    if (pageId) return { mainView: 'chat', threadId: null, projectId: null, pageId, overlay: { kind: 'page', pageId } };
  }
  if (pathname.startsWith('/chat/')) {
    const rawId = decodeURIComponent(pathname.slice(6));
    return {
      mainView: 'chat',
      threadId: rawId === 'new' ? null : rawId,
      projectId: null,
      pageId: null,
      overlay: null,
    };
  }
  return { mainView: 'chat', threadId: null, projectId: null, pageId: null, overlay: null };
}

function pathForRoute(route: OverlayRoute): string {
  switch (route.kind) {
    case 'page':
      return `/page/${encodeURIComponent(route.pageId)}`;
    case 'search':
      return '/search';
    case 'settings':
      return '/settings';
  }
}

function sameRoute(a: OverlayRoute, b: OverlayRoute): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'page' && b.kind === 'page') return a.pageId === b.pageId;
  return true;
}

function historyDepth(): number | null {
  const d = (window.history.state as { mynotionDepth?: unknown } | null)?.mynotionDepth;
  return typeof d === 'number' ? d : null;
}

function applyThemeToDocument(theme: ThemePreference) {
  const isDark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', isDark);
  const meta = document.getElementById('mynotion-theme-color');
  if (meta) meta.setAttribute('content', isDark ? '#262624' : '#FAF9F5');
  try {
    localStorage.setItem('notion_pwa_theme', theme);
  } catch {
    // ignore
  }
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

export default function App() {
  const isOnline = useOnlineStatus();
  const isDesktop = useMediaQuery('(min-width: 768px)');
  const isLargeDesktop = useMediaQuery('(min-width: 1024px)');
  const isDesktopRef = useRef(isDesktop);
  isDesktopRef.current = isDesktop;

  const initialParsed = useMemo(() => parseInitialPath(window.location.pathname), []);

  const [data, setData] = useState<BootstrapPayload | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;

  // Primary Claude App Stage State
  const [mainView, setMainView] = useState<MainView>(initialParsed.mainView);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(initialParsed.projectId);
  const [chatSession, setChatSession] = useState<ChatSessionState>({
    threadId: initialParsed.threadId,
    scope: WORKSPACE_SCOPE,
    agentId: 'agent-personal',
    projectId: initialParsed.projectId,
    styleId: DEFAULT_STYLE_ID,
    presetId: null,
    modelRef: null,
    focusKey: 1,
  });
  const [pendingQuickAction, setPendingQuickAction] = useState<PendingQuickAction | null>(null);
  const [pendingInitialPrompt, setPendingInitialPrompt] = useState<{ text: string; requestId: string } | null>(null);
  /** "引用此页问 AI" for the conversation on screen; cleared once the chat panel has applied it. */
  const [pageReference, setPageReference] = useState<{ id: number; scope: ContextScope } | null>(null);
  const handlePageReferenceHandled = useCallback((id: number) => {
    setPageReference((current) => (current?.id === id ? null : current));
  }, []);
  const queuedLaunch = useRef<string | null>(null);
  const consumeLaunch = useCallback((requestId: string) => {
    if (queuedLaunch.current !== requestId) return false;
    queuedLaunch.current = null;
    setPendingInitialPrompt(null);
    setPendingQuickAction(null);
    return true;
  }, []);

  // Sidebar & Split-Screen Canvas State
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [expandedNoteIds, setExpandedNoteIds] = useState<Record<string, boolean>>({});
  const drawerProgress = useMotionValue(0);
  const reduceMotion = useReducedMotion();
  const settleDrawer = useCallback((open: boolean) => {
    const target = open ? 1 : 0;
    if (reduceMotion) drawerProgress.jump(target);
    else void animate(drawerProgress, target, NOTION_SPRINGS.iosSheet);
  }, [drawerProgress, reduceMotion]);
  useEffect(() => settleDrawer(mobileDrawerOpen && !isDesktop), [mobileDrawerOpen, isDesktop, settleDrawer]);
  const drawerSwipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    mode: 'open' | 'close';
    locked: 'h' | 'v' | null;
  } | null>(null);
  const [splitPageId, setSplitPageId] = useState<string | null>(() =>
    typeof window !== 'undefined' && window.innerWidth >= 768 ? initialParsed.pageId : null
  );
  const [splitExpanded, setSplitExpanded] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [creatingProjectStarter, setCreatingProjectStarter] = useState<ProjectStarterTemplate | null>(null);

  // Desktop modal overlays (Search / Settings)
  const [desktopModal, setDesktopModal] = useState<'search' | 'settings' | null>(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      if (initialParsed.overlay?.kind === 'search') return 'search';
      if (initialParsed.overlay?.kind === 'settings') return 'settings';
    }
    return null;
  });

  const searchQuery = useRef('');
  const setSearchQuery = useStableCallback((query: string) => {
    searchQuery.current = query;
  });
  const [toast, setToast] = useState<{ msg: string; action?: ToastAction } | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const needsLoginRef = useRef(false);
  needsLoginRef.current = needsLogin;
  const [sessionOpen, setSessionOpen] = useState(false);
  const [openTrashOnSettings, setOpenTrashOnSettings] = useState(false);
  const toastTimer = useRef<number | null>(null);

  // ---------------------------------------------------------------------------------------------
  // Mobile Navigation Stack (Edge-swipe-back overlays for iPhone PWA)
  // ---------------------------------------------------------------------------------------------
  const navSeq = useRef(0);
  const baseLayerRef = useRef<LayerMotion | null>(null);
  if (!baseLayerRef.current) baseLayerRef.current = createLayerMotion(1);
  const baseLayer = baseLayerRef.current;

  const makeEntry = (
    route: OverlayRoute,
    presentation: Presentation,
    opts: { origin?: RectLike | null; tracked: boolean; open: boolean }
  ): NavEntry => ({
    key: ++navSeq.current,
    route,
    presentation,
    origin: opts.origin ?? null,
    layer: createLayerMotion(opts.open ? 1 : 0),
    tracked: opts.tracked,
    animateIn: !opts.open,
  });

  const [stack, setStack] = useState<NavEntry[]>(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) return [];
    if (!initialParsed.overlay) return [];
    return [makeEntry(initialParsed.overlay, 'push', { tracked: false, open: true })];
  });
  const [exiting, setExiting] = useState<NavEntry[]>([]);
  const stackRef = useRef(stack);
  const skipPopRef = useRef(0);
  const pendingReplaceRef = useRef<string | null>(null);

  const commitStack = (next: NavEntry[]) => {
    stackRef.current = next;
    setStack(next);
  };

  const basePath = () => {
    if (mainView === 'project' && activeProjectId) return `/project/${encodeURIComponent(activeProjectId)}`;
    if (mainView === 'notes' || mainView === 'chats' || mainView === 'projects') return '/' + mainView;
    return chatSession.threadId ? `/chat/${encodeURIComponent(chatSession.threadId)}` : '/';
  };
  const stagePath = basePath();
  const previousStagePath = useRef(stagePath);
  useLayoutEffect(() => {
    if (previousStagePath.current === stagePath) return;
    previousStagePath.current = stagePath;
    if (pendingReplaceRef.current) pendingReplaceRef.current = stagePath;
    else if (stackRef.current.length === 0 && window.location.pathname !== stagePath) {
      window.history.replaceState({ mynotionDepth: 0 }, '', stagePath);
    }
  }, [stagePath]);

  const topPathOf = (entries: NavEntry[]) =>
    entries.length > 0 ? pathForRoute(entries[entries.length - 1].route) : basePath();

  const startExit = (entry: NavEntry) => {
    setExiting((prev) => [...prev, entry]);
    void dismissLayer(entry.layer, entry.presentation).then(() => {
      setExiting((prev) => prev.filter((e) => e.key !== entry.key));
    });
  };

  const pushMobileRoute = (route: OverlayRoute) => {
    const cur = stackRef.current;
    const top = cur[cur.length - 1];
    if (top && sameRoute(top.route, route)) return;
    const entry = makeEntry(route, 'push', { tracked: true, open: false });
    const next = [...cur, entry];
    commitStack(next);
    window.history.pushState({ mynotionDepth: next.length }, '', pathForRoute(route));
  };

  const popTop = (opts: { animate?: boolean; syncHistory?: boolean } = {}) => {
    const { animate = true, syncHistory = true } = opts;
    const cur = stackRef.current;
    const top = cur[cur.length - 1];
    if (!top) return;
    const next = cur.slice(0, -1);
    commitStack(next);
    if (animate && !isDesktopRef.current) startExit(top);
    if (!syncHistory) return;
    if (!isDesktopRef.current && top.tracked && historyDepth() === cur.length) {
      skipPopRef.current += 1;
      window.history.back();
    } else {
      window.history.replaceState({ mynotionDepth: next.length }, '', topPathOf(next));
    }
  };

  const popAllMobile = () => {
    const cur = stackRef.current;
    if (cur.length === 0) return;
    commitStack([]);
    if (!isDesktopRef.current) startExit(cur[cur.length - 1]);
    let tracked = 0;
    for (let i = cur.length - 1; i >= 0 && cur[i].tracked; i--) tracked += 1;
    if (!isDesktopRef.current && tracked > 0 && historyDepth() === cur.length) {
      skipPopRef.current += 1;
      pendingReplaceRef.current = basePath();
      window.history.go(-tracked);
    }
  };

  const handleGestureDismissed = (key: number) => {
    const cur = stackRef.current;
    if (cur[cur.length - 1]?.key === key) popTop({ animate: false });
    else commitStack(cur.filter((e) => e.key !== key));
  };

  // Sync sidebar open state when resizing across large desktop breakpoint
  useEffect(() => {
    if (isLargeDesktop) setSidebarOpen(true);
  }, [isLargeDesktop]);

  // ---------------------------------------------------------------------------------------------
  // Notifications & Bootstrap
  // ---------------------------------------------------------------------------------------------
  const notify = useCallback((msg: string, action?: ToastAction) => {
    setToast({ msg, action });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), action ? 4500 : 2400);
  }, []);

  const cursorRef = useRef<number | null>(null);
  const refreshRef = useRef<Promise<boolean> | null>(null);
  const warmedThreadsRef = useRef(false);
  // The offline copy of the workspace is ~0.8 MB at 2,000 pages: write it at most every 5 s (first write is
  // immediate), always when the app is backgrounded, and never after logout.
  const [bootstrapWriter] = useState(() => createThrottledWriter<BootstrapPayload>({
    write: (value) => offlineStore.setBootstrap(value),
    intervalMs: 5000,
    canWrite: () => !needsLoginRef.current,
  }));
  useEffect(() => {
    const flush = () => { if (document.visibilityState === 'hidden') bootstrapWriter.flush(); };
    const flushNow = () => bootstrapWriter.flush();
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', flushNow);
    return () => {
      document.removeEventListener('visibilitychange', flush);
      window.removeEventListener('pagehide', flushNow);
    };
  }, [bootstrapWriter]);
  const refreshBootstrap = useCallback((): Promise<boolean> => {
    if (refreshRef.current) return refreshRef.current;
    refreshRef.current = api.getBootstrap().then(async (fresh) => {
      if (needsLoginRef.current) return false;
      if (dataRef.current && (dataRef.current.workspaceEpoch ?? '0') !== (fresh.workspaceEpoch ?? '0')) {
        commitStack([]);
        setSplitPageId(null);
        setSplitExpanded(false);
        setActiveProjectId(null);
        setMainView('chat');
        setChatSession((previous) => ({ ...previous, threadId: null, projectId: null, scope: WORKSPACE_SCOPE }));
        await resetAfterCloudRestore();
        if (needsLoginRef.current) return false;
        bootstrapWriter.cancel();
        cursorRef.current = null;
        notify('已载入恢复后的云端工作区。本地未同步编辑保留在草稿恢复中。');
      }
      if (cursorRef.current !== null && (fresh.eventCursor ?? 0) < cursorRef.current) return true;
      cursorRef.current = fresh.eventCursor ?? 0;
      try { localStorage.setItem('mynotion-cache-session', 'active'); } catch { /* storage unavailable */ }
      setSessionOpen(true);
      dataRef.current = fresh;
      setData((previous) => (hasBootstrapChanged(previous, fresh) ? fresh : previous));
      applyThemeToDocument(fresh.theme);
      if (fresh.aiAvatar) setGlobalAiAvatar(normalizeAiAvatarId(fresh.aiAvatar));
      bootstrapWriter.schedule(fresh);
      return true;
    }).catch(() => false).finally(() => { refreshRef.current = null; });
    return refreshRef.current;
  }, [bootstrapWriter]);

  const endSession = useStableCallback(async () => {
    bootstrapWriter.cancel();
    clearPagePresentations();
    needsLoginRef.current = true;
    queuedLaunch.current = null;
    setPendingInitialPrompt(null);
    setPendingQuickAction(null);
    setPageReference(null);
    setNeedsLogin(true);
    setSessionOpen(false);
    dataRef.current = null;
    setData(null);
    cursorRef.current = null;
    warmedThreadsRef.current = false;
    commitStack([]);
    setExiting([]);
    setSplitPageId(null);
    setSplitExpanded(false);
    setDesktopModal(null);
    setMobileDrawerOpen(false);
    setSearchQuery('');
    setOpenTrashOnSettings(false);
    setExpandedNoteIds({});
    // Unsynced edits outlive the session: they are written out, kept through the clean-up and uploaded after sign-in.
    await persistLocalPageDrafts().catch(() => {});
    clearPageSyncSessions();
    threadCache.clear();
    pageCache.clear();
    try {
      try { localStorage.removeItem('mynotion-cache-session'); } catch { /* storage unavailable */ }
      await offlineStore.clearPrivate(await unsyncedDraftKeys());
    } catch {
      notify('未同步草稿已保留。本地存储暂不可用，已暂停清理，请稍后重新登录。');
    }
  });

  useEffect(() => {
    const onAuth = () => {
      void endSession();
    };
    window.addEventListener('mynotion:auth-required', onAuth);
    return () => window.removeEventListener('mynotion:auth-required', onAuth);
  }, [endSession]);

  useEffect(
    () =>
      warmWhenIdle([
        loadAiChatPanel,
        loadSearchView,
        loadSettingsView,
      ]),
    []
  );

  useEffect(() => {
    if (initialParsed.mainView === 'chat') void loadAiChatPanel();
  }, [initialParsed]);

  useEffect(() => {
    if (mainView === 'notes') return warmWhenIdle([loadNotionEditor]);
  }, [mainView]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let attempt = 0;
    const hasActiveCacheSession = () => {
      try {
        return localStorage.getItem('mynotion-cache-session') === 'active';
      } catch {
        return false;
      }
    };
    const loadOffline = async () => {
      if (cancelled || needsLoginRef.current || !hasActiveCacheSession()) return;
      const cached = await offlineStore.getBootstrap();
      if (cancelled || needsLoginRef.current || !cached || dataRef.current) return;
      dataRef.current = cached;
      cursorRef.current = cached.eventCursor ?? 0;
      setSessionOpen(true);
      setData(cached);
      applyThemeToDocument(cached.theme);
      if (cached.aiAvatar) setGlobalAiAvatar(normalizeAiAvatarId(cached.aiAvatar));
    };
    const boot = async () => {
      if (cancelled || needsLoginRef.current) return;
      void loadOffline();
      if (cancelled || needsLoginRef.current || (await refreshBootstrap()) || cancelled || needsLoginRef.current) return;
      await loadOffline();
      if (!cancelled && !needsLoginRef.current) timer = window.setTimeout(boot, Math.min(30_000, 1500 * 2 ** attempt++));
    };
    void boot();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [refreshBootstrap]);

  useEffect(() => {
    if (!sessionOpen || needsLogin || !data || warmedThreadsRef.current) return;
    const topThreads = data.threads.slice(0, 3);
    const recentPageIds = data.recent
      .filter((r) => r.kind === 'page')
      .map((r) => r.targetId)
      .slice(0, 2);
    const fallbackPageIds = recentPageIds.length > 0 ? recentPageIds : data.pages.slice(0, 2).map((p) => p.id);
    if (!topThreads.length && !fallbackPageIds.length) return;
    warmedThreadsRef.current = true;
    const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
    const warmWorkspace = () => {
      for (const t of topThreads) threadCache.prefetch(t.id);
      for (const pid of fallbackPageIds) pageCache.prefetch(pid);
    };
    if (idle) idle(warmWorkspace);
    else window.setTimeout(warmWorkspace, 900);
  }, [sessionOpen, needsLogin, data]);

  useEffect(() => {
    if (!isOnline || needsLogin) return;
    const resume = () => {
      if (document.visibilityState === 'visible') void replayOfflineQueue();
    };
    resume();
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [isOnline, needsLogin]);

  // Browser back / forward
  useEffect(() => {
    const onPopState = () => {
      if (skipPopRef.current > 0) {
        skipPopRef.current -= 1;
        if (pendingReplaceRef.current) {
          window.history.replaceState({ mynotionDepth: 0 }, '', pendingReplaceRef.current);
          pendingReplaceRef.current = null;
        }
        return;
      }
      const parsed = parseInitialPath(window.location.pathname);
      if (parsed.threadId) {
        const thread = dataRef.current?.threads.find((item) => item.id === parsed.threadId);
        setChatSession((prev) => prev.threadId === parsed.threadId ? prev : {
          ...prev, threadId: parsed.threadId, projectId: thread?.projectId ?? null,
          scope: thread?.scope || WORKSPACE_SCOPE, agentId: thread?.agentId || 'agent-personal',
          styleId: thread?.styleId || DEFAULT_STYLE_ID, presetId: thread?.activePresetId ?? null,
        });
      }
      if (isDesktopRef.current) {
        setMainView(parsed.mainView);
        if (parsed.projectId) setActiveProjectId(parsed.projectId);
        if (parsed.pageId) setSplitPageId(parsed.pageId);
        if (parsed.overlay?.kind === 'search') setDesktopModal('search');
        else if (parsed.overlay?.kind === 'settings') setDesktopModal('settings');
        else setDesktopModal(null);
        return;
      }
      const cur = stackRef.current;
      if (!parsed.overlay) {
        if (cur.length > 0) {
          commitStack([]);
          startExit(cur[cur.length - 1]);
        }
        setMainView(parsed.mainView);
        if (parsed.projectId) setActiveProjectId(parsed.projectId);
        return;
      }
      const depth = historyDepth();
      if (depth !== null && depth > 0 && depth < cur.length && sameRoute(cur[depth - 1].route, parsed.overlay)) {
        commitStack(cur.slice(0, depth));
        startExit(cur[cur.length - 1]);
        return;
      }
      if (cur.length > 0 && sameRoute(cur[cur.length - 1].route, parsed.overlay)) return;
      if (cur.length >= 2 && sameRoute(cur[cur.length - 2].route, parsed.overlay)) {
        popTop({ syncHistory: false });
        return;
      }
      const entry = makeEntry(parsed.overlay, 'push', { tracked: true, open: false });
      commitStack([...cur, entry]);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (data?.theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyThemeToDocument('system');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [data?.theme]);

  // Global keyboard shortcuts (Cmd/Ctrl+K Search, Cmd/Ctrl+\ Toggle Sidebar)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        handleOpenSearch();
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        if (isDesktopRef.current) setSidebarOpen((v) => !v);
        else setMobileDrawerOpen((v) => !v);
      } else if (e.key === 'Escape' && desktopModal) {
        setDesktopModal(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopModal]);

  // ---------------------------------------------------------------------------------------------
  // Workspace Event Sync
  // ---------------------------------------------------------------------------------------------
  const removeEntriesWhere = (match: (route: OverlayRoute) => boolean) => {
    const cur = stackRef.current;
    if (cur.length > 0 && match(cur[cur.length - 1].route)) popTop();
    const rest = stackRef.current.filter((e) => !match(e.route));
    if (rest.length !== stackRef.current.length) commitStack(rest);
  };

  const eventFetch = useRef(new CoalescedTask());
  const handleWorkspaceMutated = useStableCallback((): Promise<void> => eventFetch.current.run(async () => {
    const after = cursorRef.current;
    if (after === null || !dataRef.current) return refreshBootstrap().then(() => undefined);
    await api.getWorkspaceEvents(after).then(async ({ cursor, reset, events, workspaceEpoch }) => {
      if (cursorRef.current !== after || !dataRef.current) return;
      if (reset || (workspaceEpoch ?? '0') !== (dataRef.current.workspaceEpoch ?? '0')) {
        cursorRef.current = null;
        await refreshBootstrap();
        return;
      }
      if (!events.length) return;
      const fresh = applyWorkspaceEvents(dataRef.current, events, cursor);
      cursorRef.current = cursor;
      dataRef.current = fresh;
      setData(fresh);
      if (events.some((event) => event.type === 'settings.updated')) {
        applyThemeToDocument(fresh.theme);
        if (fresh.aiAvatar) setGlobalAiAvatar(normalizeAiAvatarId(fresh.aiAvatar));
      }
      bootstrapWriter.schedule(fresh);
      const changedPages = new Set<string>();
      const removedPages = new Set<string>();
      const removedThreads = new Set<string>();
      for (const event of events) {
        if (event.type === 'page.deleted' || event.type === 'page.trashed') removedPages.add(event.entityId);
        else if ('page' in event) {
          removedPages.delete(event.entityId);
          // This device's own save comes back as an event. It already holds that revision (the cache was committed
          // when the save returned), so refetching would only download what it just sent, once per autosave.
          if (event.page.revision > (knownPageRevision(event.entityId) ?? 0)) changedPages.add(event.entityId);
        }
        if ('pageId' in event) changedPages.add(event.pageId);
        if (event.type === 'thread.deleted') removedThreads.add(event.entityId);
        if (event.type === 'thread.updated' && event.source === 'ai') {
          window.dispatchEvent(new CustomEvent('mynotion:thread-updated', { detail: event.thread }));
          setChatSession((previous) => previous.threadId === event.thread.id
            ? { ...previous, projectId: event.thread.projectId ?? null, styleId: event.thread.styleId ?? previous.styleId }
            : previous);
        }
      }
      for (const id of removedPages) {
        pageCache.remove(id);
        getPageSync(id).receiveMissing();
      }
      if (splitPageId && removedPages.has(splitPageId)) {
        setSplitPageId(null);
        setSplitExpanded(false);
      }
      for (const id of removedThreads) threadCache.remove(id);
      removeEntriesWhere((route) => route.kind === 'page' && removedPages.has(route.pageId));
      for (const id of changedPages) if (!removedPages.has(id)) {
        pageCache.invalidate(id);
        window.dispatchEvent(new CustomEvent(PAGE_UPDATED_EVENT, { detail: id }));
      }
      window.dispatchEvent(new Event('mynotion:workspace-index'));
    }).catch(() => {});
  }));

  const workspaceReady = Boolean(data);
  const hasActiveThreads = Boolean(data?.threads.some((thread) => thread.state === 'streaming'));
  useEffect(() => {
    if (!isOnline || needsLogin || !workspaceReady) return;
    let timer: number | undefined;
    let idlePolls = 0;
    let cancelled = false;
    const POLL_DELAYS = [5_000, 8_000, 12_000] as const;

    const schedule = () => {
      window.clearTimeout(timer);
      if (cancelled || document.visibilityState !== 'visible') return;
      const delay = hasActiveThreads ? 2_000 : POLL_DELAYS[Math.min(idlePolls, POLL_DELAYS.length - 1)];
      timer = window.setTimeout(runPoll, delay);
    };

    const runPoll = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      const before = cursorRef.current;
      void handleWorkspaceMutated().finally(() => {
        if (cancelled) return;
        idlePolls = cursorRef.current !== before ? 0 : Math.min(idlePolls + 1, POLL_DELAYS.length - 1);
        schedule();
      });
    };

    const onResume = () => {
      if (document.visibilityState === 'visible') {
        idlePolls = 0;
        runPoll();
      } else {
        window.clearTimeout(timer);
      }
    };

    schedule();
    window.addEventListener('pageshow', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [isOnline, needsLogin, workspaceReady, hasActiveThreads, handleWorkspaceMutated]);

  // ---------------------------------------------------------------------------------------------
  // Navigation & Workspace Actions
  // ---------------------------------------------------------------------------------------------
  const pages = data?.pages || [];
  useEffect(() => {
    setRegisteredPages(data?.pages || []);
  }, [data?.pages]);
  const trashedPages = data?.trashedPages || [];
  const threads = data?.threads || [];
  const recent = data?.recent || [];
  const agents = data?.agents || [];
  const providers = data?.providers || [];
  const projects = data?.projects || [];
  const rulePresets = useMemo(
    () => (data?.rulePresets?.length ? data.rulePresets : [...BUILT_IN_RULE_PRESETS]),
    [data?.rulePresets]
  );
  const outputStyles = useMemo(
    () => (data?.outputStyles?.length ? data.outputStyles : [...BUILT_IN_OUTPUT_STYLES]),
    [data?.outputStyles]
  );
  const globalRules = data?.globalRules || '';
  const defaultModelRef = data?.defaultModelRef || '';

  const quickActionPresets = useMemo(
    () => rulePresets.filter((p) => p.showInQuickActions !== false),
    [rulePresets]
  );

  const handleOpenPage = useStableCallback((pageId: string) => {
    pageCache.prefetch(pageId);
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    if (isDesktopRef.current) {
      setSplitPageId(pageId);
      return;
    }
    pushMobileRoute({ kind: 'page', pageId });
  });

  const handleStartNewChat = useStableCallback(
    (opts?: { projectId?: string | null; presetId?: string | null; scope?: ContextScope; agentId?: string }) => {
      queuedLaunch.current = null;
      setPendingInitialPrompt(null);
      setPendingQuickAction(null);
      setPageReference(null);
      const targetProjectId = opts?.projectId ?? null;
      const proj = targetProjectId ? dataRef.current?.projects?.find((p) => p.id === targetProjectId) : null;
      const nextSession: ChatSessionState = {
        threadId: null,
        scope: opts?.scope || WORKSPACE_SCOPE,
        agentId: opts?.agentId || proj?.defaultAgentId || dataRef.current?.agents[0]?.id || 'agent-personal',
        projectId: targetProjectId,
        styleId: proj?.defaultStyleId || DEFAULT_STYLE_ID,
        presetId: opts?.presetId ?? null,
        modelRef: proj?.defaultModelRef || null,
        focusKey: Date.now(),
      };
      const apply = () => {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setSplitExpanded(false);
        setMainView('chat');
        setActiveProjectId(targetProjectId);
        setChatSession(nextSession);
        if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
        window.history.replaceState({ mynotionDepth: 0 }, '', '/');
      };
      if (resolvedAiChatPanel) {
        try {
          flushSync(apply);
          return;
        } catch {
          // fall through
        }
      }
      apply();
    }
  );

  const handleSelectThread = useStableCallback((thread: ChatThread) => {
    queuedLaunch.current = null;
    setPendingInitialPrompt(null);
    setPendingQuickAction(null);
    setPageReference(null);
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    setSplitExpanded(false);
    setMainView('chat');
    setActiveProjectId(thread.projectId ?? null);
    setChatSession({
      threadId: thread.id,
      scope: thread.scope || WORKSPACE_SCOPE,
      agentId: thread.agentId || dataRef.current?.agents[0]?.id || 'agent-personal',
      projectId: thread.projectId ?? null,
      styleId: thread.styleId || DEFAULT_STYLE_ID,
      presetId: thread.activePresetId ?? null,
      modelRef: thread.modelRef || null,
      focusKey: Date.now(),
    });
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
    window.history.replaceState({ mynotionDepth: 0 }, '', `/chat/${encodeURIComponent(thread.id)}`);
  });

  const handleOpenThreadById = useStableCallback((threadId: string) => {
    const found = dataRef.current?.threads.find((t) => t.id === threadId);
    if (found) {
      handleSelectThread(found);
      return;
    }
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    setSplitExpanded(false);
    setMainView('chat');
    setChatSession((prev) => ({ ...prev, threadId, focusKey: Date.now() }));
    setActiveProjectId(null);
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
  });

  const handleSelectProject = useStableCallback((projectId: string) => {
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    setSplitExpanded(false);
    setActiveProjectId(projectId);
    setMainView('project');
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
    window.history.replaceState({ mynotionDepth: 0 }, '', `/project/${encodeURIComponent(projectId)}`);
  });

  const handleOpenCreateProject = useStableCallback((starter?: ProjectStarterTemplate) => {
    setMobileDrawerOpen(false);
    setCreatingProjectStarter(starter ?? null);
    setCreatingProject(true);
  });

  const handleOpenSearch = useStableCallback(() => {
    setMobileDrawerOpen(false);
    if (isDesktopRef.current) {
      setDesktopModal('search');
      return;
    }
    pushMobileRoute({ kind: 'search' });
  });

  const handleOpenSettings = useStableCallback(() => {
    setMobileDrawerOpen(false);
    if (isDesktopRef.current) {
      setDesktopModal('settings');
      return;
    }
    pushMobileRoute({ kind: 'settings' });
  });

  const handleCloseOverlay = useStableCallback(() => {
    if (isDesktopRef.current) {
      setDesktopModal(null);
      return;
    }
    popTop();
  });

  const handleToggleSplitNote = useStableCallback(() => {
    if (splitPageId) {
      setSplitPageId(null);
      setSplitExpanded(false);
      return;
    }
    const candidate =
      chatSession.scope.pageIds[0] ||
      recent.find((r) => r.kind === 'page')?.targetId ||
      pages[0]?.id ||
      null;
    if (candidate) {
      pageCache.prefetch(candidate);
      setSplitPageId(candidate);
    } else {
      void handleCreatePage(null);
    }
  });

  const handleCreatePage = useStableCallback(async (parentId: string | null = null) => {
    try {
      const created = await api.createPage({ parentId, title: '' });
      pageCache.commit(created);
      getPageSync(created.id).seedSnapshotIfEmpty(created);
      void refreshBootstrap();
      handleOpenPage(created.id);
    } catch (err) {
      notify(err instanceof Error ? err.message : '新建页面失败');
    }
  });

  const handleTrashPage = useStableCallback(async (pageId: string) => {
    try {
      await api.trashPage(pageId);
      if (splitPageId === pageId) {
        setSplitPageId(null);
        setSplitExpanded(false);
      }
      removeEntriesWhere((r) => r.kind === 'page' && r.pageId === pageId);
      await handleWorkspaceMutated();
      notify('已移入回收站', { label: '撤销', run: () => void handleRestorePage(pageId) });
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  });

  const handleRestorePage = useStableCallback(async (pageId: string) => {
    try {
      await api.restorePage(pageId);
      await handleWorkspaceMutated();
      notify('已恢复页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '恢复失败');
    }
  });

  const handlePermanentDeletePage = useStableCallback(async (pageId: string) => {
    try {
      await api.permanentlyDeletePage(pageId);
      await handleWorkspaceMutated();
      notify('已彻底删除页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  });

  const handlePageMutated = useStableCallback((updated: PageWithBlocks) => {
    setData((prev) => {
      if (!prev) return prev;
      const existing = prev.pages.find((p) => p.id === updated.id);
      if (
        existing &&
        existing.title === updated.title &&
        existing.icon === updated.icon &&
        existing.coverKey === updated.coverKey &&
        existing.favorite === updated.favorite &&
        existing.parentId === updated.parentId
      ) {
        return prev;
      }
      const nextPages = prev.pages.map((p) =>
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
      const nextRecent = prev.recent.map((r) =>
        r.kind === 'page' && r.targetId === updated.id ? { ...r, title: updated.title || '无标题', icon: updated.icon } : r
      );
      return { ...prev, pages: nextPages, recent: nextRecent };
    });
  });

  useEffect(() => {
    const onSaved = (event: Event) => {
      const saved = (event as CustomEvent<PageWithBlocks>).detail;
      pageCache.commit(saved);
      handlePageMutated(saved);
      void handleWorkspaceMutated();
    };
    window.addEventListener(PAGE_SYNC_EVENT, onSaved);
    return () => window.removeEventListener(PAGE_SYNC_EVENT, onSaved);
  }, [handlePageMutated, handleWorkspaceMutated]);

  const handleTogglePinThread = useStableCallback(async (thread: ChatThread) => {
    try {
      await api.updateThread(thread.id, { pinned: !thread.pinned });
      await handleWorkspaceMutated();
      notify(thread.pinned ? '已取消置顶' : '已置顶对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作失败');
    }
  });

  const handleRenameThread = useStableCallback(async (threadId: string, title: string) => {
    try {
      await api.updateThread(threadId, { title });
      await handleWorkspaceMutated();
      notify('已重命名对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '重命名失败');
      throw err;
    }
  });

  const handleMoveThreadToProject = useStableCallback(async (thread: ChatThread, projectId: string | null) => {
    if ((thread.projectId ?? null) === projectId) return;
    try {
      await api.updateThread(thread.id, { projectId });
      if (chatSession.threadId === thread.id) {
        setChatSession((prev) => ({ ...prev, projectId }));
        setActiveProjectId(projectId);
      }
      await handleWorkspaceMutated();
      const name = projectId ? projects.find((project) => project.id === projectId)?.name : null;
      notify(name ? `已移到「${name}」` : '已移出项目');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动对话失败');
    }
  });

  const handleDeleteThread = useStableCallback(async (threadId: string) => {
    try {
      await api.deleteThread(threadId);
      threadCache.remove(threadId);
      if (chatSession.threadId === threadId) {
        setChatSession((prev) => ({ ...prev, threadId: null, focusKey: Date.now() }));
      }
      await handleWorkspaceMutated();
      notify('已删除对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  });

  const handleToggleFavoritePage = useStableCallback(async (page: Page) => {
    try {
      const updated = await api.updatePageMeta(page.id, { favorite: !page.favorite });
      pageCache.commit(updated);
      handlePageMutated(updated);
      await handleWorkspaceMutated();
      notify(updated.favorite ? '已加入收藏' : '已取消收藏');
    } catch (err) {
      notify(err instanceof Error ? err.message : '更新收藏失败');
    }
  });

  const handleRenamePage = useStableCallback(async (pageId: string, title: string) => {
    try {
      const updated = await api.updatePageMeta(pageId, { title });
      pageCache.commit(updated);
      handlePageMutated(updated);
      await handleWorkspaceMutated();
      notify('已重命名笔记');
    } catch (err) {
      notify(err instanceof Error ? err.message : '重命名失败');
      throw err;
    }
  });

  const handleMovePage = useStableCallback(async (pageId: string, parentId: string | null) => {
    try {
      const updated = await api.updatePageMeta(pageId, { parentId });
      pageCache.commit(updated);
      handlePageMutated(updated);
      await handleWorkspaceMutated();
      notify(parentId ? '已移动笔记' : '已移至根目录');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动失败');
    }
  });

  const handleDuplicatePage = useStableCallback(async (pageId: string) => {
    try {
      const created = await api.duplicatePage(pageId);
      pageCache.commit(created);
      getPageSync(created.id).seedSnapshotIfEmpty(created);
      await handleWorkspaceMutated();
      notify(`已复制《${created.title || '无标题'}》`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '复制失败');
    }
  });

  // Rules, Projects, Presets & Styles CRUD
  const handleSaveGlobalRules = useStableCallback(async (rules: string) => {
    try {
      await api.updateSettings({ globalRules: rules });
      setData((prev) => (prev ? { ...prev, globalRules: rules } : prev));
      await handleWorkspaceMutated();
      notify('已保存个人偏好');
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存个人偏好失败');
      throw err;
    }
  });

  const handleSaveProject = useStableCallback(async (project: Parameters<typeof api.saveProject>[0]) => {
    try {
      const res = await api.saveProject(project);
      setData((prev) => (prev ? { ...prev, projects: res.projects } : prev));
      await handleWorkspaceMutated();
      notify(project.id ? '已更新项目' : '已创建项目');
      if (!project.id && res.project?.id) {
        setActiveProjectId(res.project.id);
        setMainView('project');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存项目失败');
      throw err;
    }
  });

  const handleDeleteProject = useStableCallback(async (projectId: string) => {
    try {
      const res = await api.deleteProject(projectId);
      setData((prev) => (prev ? { ...prev, projects: res.projects } : prev));
      if (activeProjectId === projectId) {
        setActiveProjectId(null);
        setMainView('projects');
      }
      if (chatSession.projectId === projectId) {
        setChatSession((prev) => ({ ...prev, projectId: null }));
      }
      await handleWorkspaceMutated();
      notify('已删除项目');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除项目失败');
      throw err;
    }
  });

  const handleSetProjectKnowledgePage = useStableCallback(async (projectId: string, pageId: string, selected: boolean) => {
    await api.setProjectKnowledgePage(projectId, pageId, selected);
    await handleWorkspaceMutated();
  });

  const handleCreateKnowledgePage = useStableCallback(async (project: WorkspaceProject) => {
    try {
      const created = await api.createProjectKnowledgePage(project.id, generateUuid());
      pageCache.commit(created);
      getPageSync(created.id).seedSnapshotIfEmpty(created);
      void handleWorkspaceMutated();
      handleOpenPage(created.id);
      notify(`已新建并挂载到「${project.name}」`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '新建参考笔记失败');
    }
  });

  // Page -> AI handoffs
  const openPageAi = useStableCallback(
    (pageObj: PageWithBlocks, selection?: { blockId: string; text: string }) => {
      const scope: ContextScope = {
        mode: 'page',
        pageIds: [pageObj.id],
        selection: selection ? { pageId: pageObj.id, blockId: selection.blockId, text: selection.text } : undefined,
      };
      setSplitExpanded(false);
      setMainView('chat');
      setPageReference({ id: Date.now(), scope });
      setChatSession((prev) => ({
        ...prev,
        scope,
        focusKey: Date.now(),
      }));
      if (!isDesktopRef.current && stackRef.current.length > 0) {
        popAllMobile();
      }
      notify(`已将《${pageObj.title || '无标题'}》引用到对话`);
    }
  );

  const handleRunQuickAction = useStableCallback((preset: RulePreset, pageObj: PageWithBlocks) => {
    setSplitExpanded(false);
    setMainView('chat');
    if (!isDesktopRef.current && stackRef.current.length > 0) {
      popAllMobile();
    }
    const requestId = generateUuid();
    queuedLaunch.current = requestId;
    setPendingInitialPrompt(null);
    setPendingQuickAction({
      presetId: preset.id,
      pageId: pageObj.id,
      pageTitle: pageObj.title || '无标题',
      requestId,
    });
  });

  const handleChangeTheme = useStableCallback(async (theme: ThemePreference) => {
    applyThemeToDocument(theme);
    setData((prev) => (prev ? { ...prev, theme } : prev));
    try {
      await api.updateSettings({ theme });
    } catch {
      // local preference already applied
    }
  });

  const handleChangeAiAvatar = useStableCallback(async (aiAvatar: AiAvatarId) => {
    setGlobalAiAvatar(aiAvatar);
    setData((prev) => (prev ? { ...prev, aiAvatar } : prev));
    notify(`已切换头像为「${getAiAvatarMeta(aiAvatar).name}」`);
    try {
      await api.updateSettings({ aiAvatar });
    } catch {
      // local preference already applied
    }
  });

  const handleChangeDefaultModel = useStableCallback(async (nextDefault: string) => {
    setData((prev) => (prev ? { ...prev, defaultModelRef: nextDefault } : prev));
    try {
      await api.updateSettings({ defaultModelRef: nextDefault });
      notify('已更新默认模型');
    } catch {
      notify('更新默认模型失败');
    }
  });

  const handleChangeFastModel = useStableCallback((m: string) => {
    setData((prev) => (prev ? { ...prev, fastModelRef: m } : prev));
    api
      .updateSettings({ fastModelRef: m })
      .then(() => notify('已更新编辑器 AI 模型'))
      .catch(() => notify('更新失败'));
  });

  // External custom events (open page / client actions from AI tools)
  useEffect(() => {
    const open = (event: Event) => handleOpenPage((event as CustomEvent<string>).detail);
    window.addEventListener(OPEN_PAGE_EVENT, open);
    return () => window.removeEventListener(OPEN_PAGE_EVENT, open);
  }, [handleOpenPage]);

  useEffect(() => {
    const runAction = async (event: Event) => {
      const action = (event as CustomEvent<ClientAction>).detail;
      if (action.type === 'open_page') {
        handleOpenPage(action.pageId);
        if (action.blockId) requestBlockNavigation(action.pageId, action.blockId);
      } else if (action.type === 'open_thread') {
        handleOpenThreadById(action.threadId);
      } else if (action.type === 'open_project') {
        handleSelectProject(action.projectId);
      } else if (action.type === 'open_projects') {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setSplitExpanded(false);
        setMainView('projects');
        if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
      } else if (action.type === 'open_notes') {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setSplitExpanded(false);
        setMainView('notes');
        if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
      } else if (action.type === 'open_chats') {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setSplitExpanded(false);
        setMainView('chats');
        if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
      } else if (action.type === 'search') {
        setSearchQuery(action.query);
        handleOpenSearch();
      } else if (action.type === 'open_settings' || action.type === 'open_trash') {
        handleOpenSettings();
        if (action.type === 'open_trash') setOpenTrashOnSettings(true);
      } else if (action.type === 'export_workspace') {
        const download = document.createElement('a');
        download.href = '/api/export';
        download.download = 'mynotion-workspace.json';
        download.click();
      } else if (action.type === 'export_page') {
        try {
          const page = await api.getPage(action.pageId);
          const blob = new Blob([blocksToMarkdown(page.title, page.blocks)], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const download = document.createElement('a');
          download.href = url;
          download.download = page.title.replace(/[\/:*?"<>|]/g, '_') + '.md';
          download.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch {
          notify('无法导出指定页面。');
        }
      }
    };
    const dispatch = (event: Event) => void runAction(event);
    window.addEventListener('mynotion:client-action', dispatch);
    return () => window.removeEventListener('mynotion:client-action', dispatch);
  }, [handleOpenPage, handleOpenThreadById, handleSelectProject, handleOpenSearch, handleOpenSettings, popAllMobile, notify, setSearchQuery]);

  // ---------------------------------------------------------------------------------------------
  // Mobile Overlay Layer Motion
  // ---------------------------------------------------------------------------------------------
  const topEntry = stack[stack.length - 1] || null;
  const renderEntries = useMemo(() => {
    const visible = stack.slice(-2);
    const extra = exiting.filter((e) => !visible.some((v) => v.key === e.key));
    return [...visible, ...extra].sort((a, b) => a.key - b.key);
  }, [stack, exiting]);

  useLayoutEffect(() => {
    if (isDesktop) {
      baseLayer.coveredByPush.set(0);
      baseLayer.coveredByModal.set(0);
      return;
    }
    const chain = [baseLayer, ...renderEntries.map((e) => e.layer)];
    const unsubs: (() => void)[] = [];
    chain.forEach((below, i) => {
      const above = renderEntries[i];
      if (!above) {
        below.coveredByPush.set(0);
        below.coveredByModal.set(0);
        return;
      }
      const target = above.presentation === 'push' ? below.coveredByPush : below.coveredByModal;
      const other = above.presentation === 'push' ? below.coveredByModal : below.coveredByPush;
      other.set(0);
      target.set(above.layer.coverage.get());
      unsubs.push(above.layer.coverage.on('change', (v) => target.set(v)));
    });
    return () => unsubs.forEach((u) => u());
  }, [renderEntries, baseLayer, isDesktop]);

  const baseX = useTransform(baseLayer.coveredByPush, (value) => (value ? -COVER_PARALLAX_PERCENT * value + '%' : 0));
  const baseScale = useTransform(baseLayer.coveredByModal, (value) => 1 - value * 0.05);
  const baseScrimOpacity = useTransform([baseLayer.coveredByPush, baseLayer.coveredByModal], coveredScrimOpacity);
  const drawerX = useTransform(() => {
    const progress = drawerProgress.get();
    return progress > 0 ? progress * Math.min(window.innerWidth * 0.86, 340) : baseX.get();
  });
  const drawerRadius = useTransform(drawerProgress, (value) => value * 28);
  const drawerOpacity = useTransform(drawerProgress, (value) => Math.min(1, value * 2));
  const drawerUnderlayX = useTransform(drawerProgress, (value) => -12 * (1 - value));

  // ---------------------------------------------------------------------------------------------
  // Render Helpers
  // ---------------------------------------------------------------------------------------------
  const activeProject = useMemo(
    () => (activeProjectId ? projects.find((p) => p.id === activeProjectId) || null : null),
    [projects, activeProjectId]
  );

  const activePageIdForSidebar = isDesktop
    ? splitPageId
    : topEntry?.route.kind === 'page'
    ? topEntry.route.pageId
    : null;

  const activePrimaryTab: ClaudePrimaryTab =
    mainView === 'projects' || mainView === 'project'
      ? 'projects'
      : mainView === 'notes'
      ? 'notes'
      : 'chats';

  const handleSelectPrimaryTab = useStableCallback((tab: ClaudePrimaryTab) => {
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    if (tab === 'chats') {
      if (mainView === 'chat') {
        setMainView('chats');
      } else {
        setMainView('chat');
      }
      return;
    }
    if (tab === 'projects') {
      setMainView('projects');
      return;
    }
    setMainView('notes');
  });

  const handleStartNewChatWithPrompt = useStableCallback((promptText?: string) => {
    handleStartNewChat({ projectId: null });
    if (promptText && promptText.trim()) {
      const requestId = generateUuid();
      queuedLaunch.current = requestId;
      setPendingQuickAction(null);
      setPendingInitialPrompt({ text: promptText.trim(), requestId });
    }
  });

  const sidebarElement = (mobile: boolean) => (
    <ClaudeSidebar
      threads={threads}
      projects={projects}
      pages={pages}
      activeTab={activePrimaryTab}
      activeThreadId={mainView === 'chat' ? chatSession.threadId : null}
      activeProjectId={mainView === 'project' ? activeProjectId : null}
      isMobileDrawer={mobile}
      onCloseMobile={() => setMobileDrawerOpen(false)}
      onCollapseDesktop={() => setSidebarOpen(false)}
      onNewChat={() => handleStartNewChat({ projectId: null })}
      onSelectThread={handleSelectThread}
      onViewAllChats={() => {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setMainView('chats');
      }}
      onSelectTab={(tab) => {
        if (tab === 'chats') {
          setMobileDrawerOpen(false);
          setDesktopModal(null);
          setMainView('chats');
        } else {
          handleSelectPrimaryTab(tab);
        }
      }}
      onSelectProject={handleSelectProject}
      onCreateProject={() => handleOpenCreateProject()}
      onOpenSettings={handleOpenSettings}
    />
  );

  const renderOverlayContent = (route: OverlayRoute) => {
    if (route.kind === 'page') {
      return (
        <PageEditorView
          key={route.pageId}
          pageId={route.pageId}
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
          quickActionPresets={quickActionPresets}
          onRunQuickAction={handleRunQuickAction}
        />
      );
    }
    if (route.kind === 'search') {
      return (
        <SearchView
          initialQuery={searchQuery.current}
          recent={recent}
          pages={pages}
          threads={threads}
          onQueryChange={setSearchQuery}
          onClose={handleCloseOverlay}
          onOpenPage={handleOpenPage}
          onOpenThread={handleOpenThreadById}
        />
      );
    }
    return (
      <SettingsView
        theme={data?.theme || 'dark'}
        aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
        defaultModelRef={defaultModelRef}
        fastModelRef={data?.fastModelRef || ''}
        onChangeFastModel={handleChangeFastModel}
        providers={providers}
        trashedPages={trashedPages}
        onClose={() => {
          setOpenTrashOnSettings(false);
          handleCloseOverlay();
        }}
        openTrash={openTrashOnSettings}
        onTrashHandled={() => setOpenTrashOnSettings(false)}
        onLogout={async () => {
          await Promise.race([replayOfflineQueue().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 4000))]);
          await api.logout();
          await endSession();
        }}
        onProvidersChanged={(nextProviders) => setData((previous) => previous && { ...previous, providers: nextProviders })}
        onChangeTheme={(t) => void handleChangeTheme(t)}
        onChangeAiAvatar={(avatar) => void handleChangeAiAvatar(avatar)}
        onChangeDefaultModel={(m) => void handleChangeDefaultModel(m)}
        onRestorePage={(pid) => void handleRestorePage(pid)}
        onPermanentDeletePage={(pid) => void handlePermanentDeletePage(pid)}
        onImportCommitted={handleWorkspaceMutated}
        onNotify={notify}
        globalRules={globalRules}
        onSaveGlobalRules={handleSaveGlobalRules}
        webSearch={data?.webSearch}
        onWebSearchChanged={(next: WebSearchSettingsSummary) =>
          setData((previous) => (previous ? { ...previous, webSearch: next } : previous))
        }
      />
    );
  };

  const showSidebarToggle = !isDesktop || !sidebarOpen;
  // A project link that no longer resolves falls back to the chat, as before.
  const chatStageActive = mainView === 'chat' || (mainView === 'project' && !activeProject);
  const [chatStageVisited, setChatStageVisited] = useState(chatStageActive);
  if (chatStageActive && !chatStageVisited) setChatStageVisited(true);
  const openSidebarHandler = () => {
    if (isDesktop) setSidebarOpen(true);
    else setMobileDrawerOpen(true);
  };

  const renderMainStage = () => {
    if (mainView === 'chats') {
      return (
        <ClaudeChatsListView
          threads={threads}
          showSidebarToggle={showSidebarToggle}
          onOpenSidebar={openSidebarHandler}
          onSelectThread={handleSelectThread}
          onRenameThread={handleRenameThread}
          onTogglePinThread={handleTogglePinThread}
          onDeleteThread={handleDeleteThread}
          onMoveThreadToProject={handleMoveThreadToProject}
          projects={projects}
          onStartNewChat={handleStartNewChatWithPrompt}
          onOpenSearch={handleOpenSearch}
        />
      );
    }

    if (mainView === 'projects') {
      return (
        <ClaudeProjectsListView
          projects={projects}
          threads={threads}
          showSidebarToggle={showSidebarToggle}
          onOpenSidebar={openSidebarHandler}
          onSelectProject={handleSelectProject}
          onCreateProject={(starter) => handleOpenCreateProject(starter)}
          onSaveProject={handleSaveProject}
          onDeleteProject={handleDeleteProject}
          onOpenSearch={handleOpenSearch}
        />
      );
    }

    if (mainView === 'project' && activeProject) {
      return (
        <ProjectWorkspaceView
          project={activeProject}
          pages={pages}
          threads={threads}
          agents={agents}
          styles={outputStyles}
          presets={rulePresets}
          showSidebarToggle={showSidebarToggle}
          onOpenSidebar={openSidebarHandler}
          onBack={() => setMainView('projects')}
          onStartChat={(pid, presetId) => handleStartNewChat({ projectId: pid, presetId: presetId ?? null })}
          onSelectThread={handleSelectThread}
          onOpenPage={handleOpenPage}
          onCreateKnowledgePage={handleCreateKnowledgePage}
          onSetKnowledgePage={handleSetProjectKnowledgePage}
          onSaveProject={handleSaveProject}
          onDeleteProject={handleDeleteProject}
          onNotify={notify}
        />
      );
    }

    if (mainView === 'notes') {
      return (
        <ClaudeNotesListView
          pages={pages}
          activePageId={activePageIdForSidebar}
          expandedIds={expandedNoteIds}
          onToggleExpanded={(id) => setExpandedNoteIds((previous) => ({ ...previous, [id]: !previous[id] }))}
          showSidebarToggle={showSidebarToggle}
          onOpenSidebar={openSidebarHandler}
          onOpenPage={handleOpenPage}
          onCreatePage={(pid) => void handleCreatePage(pid ?? null)}
          onToggleFavoritePage={handleToggleFavoritePage}
          onRenamePage={handleRenamePage}
          onMovePage={handleMovePage}
          onDuplicatePage={handleDuplicatePage}
          onTrashPage={handleTrashPage}
          onOpenSearch={handleOpenSearch}
        />
      );
    }

    return null;
  };

  const renderChatStage = () => {
    const ActiveAiChatPanel = resolvedAiChatPanel ?? AiChatPanel;
    return (
      <Suspense fallback={screenFallback}>
        <ActiveAiChatPanel
          key="claude-primary-chat"
          threadId={chatSession.threadId}
          initialScope={chatSession.scope}
          initialAgentId={chatSession.agentId}
          initialModelRef={chatSession.modelRef}
          defaultModelRef={defaultModelRef}
          pages={pages}
          agents={agents}
          providers={providers}
          projects={projects}
          activeProjectId={chatSession.projectId}
          onChangeProject={(pid) => {
            const prevPid = chatSession.projectId;
            setActiveProjectId(pid);
            setChatSession((prev) => ({ ...prev, projectId: pid }));
            if (chatSession.threadId) {
              void api.updateThread(chatSession.threadId, { projectId: pid }).catch((err) => {
                setActiveProjectId(prevPid);
                setChatSession((prev) => ({ ...prev, projectId: prevPid }));
                notify(err instanceof Error ? err.message : '切换项目失败');
              });
            }
          }}
          onOpenProject={handleSelectProject}
          rulePresets={rulePresets}
          initialPresetId={chatSession.presetId}
          outputStyles={outputStyles}
          initialStyleId={chatSession.styleId}
          onOpenSidebar={openSidebarHandler}
          showSidebarToggle={showSidebarToggle}
          onToggleSplitNote={isDesktop ? handleToggleSplitNote : undefined}
          hasSplitNoteOpen={Boolean(splitPageId)}
          pendingQuickAction={pendingQuickAction}
          pendingInitialPrompt={pendingInitialPrompt}
          consumeLaunch={consumeLaunch}
          pageReference={pageReference}
          onPageReferenceHandled={handlePageReferenceHandled}
          canPersistDraft={() => !needsLoginRef.current}
          focusRequestKey={chatSession.focusKey}
          onClose={() => handleStartNewChat({ projectId: chatSession.projectId })}
          onOpenHistory={() => setMainView('chats')}
          onOpenPage={handleOpenPage}
          onNewChat={() => handleStartNewChat({ projectId: chatSession.projectId })}
          onThreadChanged={(newTid) => {
            setChatSession((prev) => (prev.threadId === newTid ? prev : { ...prev, threadId: newTid }));
            window.history.replaceState({ mynotionDepth: 0 }, '', `/chat/${encodeURIComponent(newTid)}`);
          }}
          onWorkspaceMutated={handleWorkspaceMutated}
          onOpenSettings={handleOpenSettings}
          aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
          onChangeAiAvatar={(avatar) => void handleChangeAiAvatar(avatar)}
          onNotify={notify}
        />
      </Suspense>
    );
  };

  const toastOverlay = (
    <AnimatePresence>
      {toast && (
        <motion.div
          initial={{ opacity: 0, y: 14, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.97 }}
          transition={NOTION_SPRINGS.dock}
          role="status"
          aria-live="polite"
          style={{ bottom: 'calc(var(--dock-bottom) + 64px)' }}
          className="absolute left-1/2 -translate-x-1/2 z-[1100] max-w-[calc(100%_-_28px)] px-4 py-2 rounded-2xl bg-[#262624] dark:bg-[#3A3A37] text-[#FAF9F5] text-[14px] shadow-lg border border-white/10 break-words flex items-center gap-3"
        >
          <span>{toast.msg}</span>
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                const action = toast.action;
                setToast(null);
                action?.run();
              }}
              className="-my-1 -mr-1.5 px-2 py-1 rounded-full font-medium text-[#E58A68] active:bg-white/10"
            >
              {toast.action.label}
            </button>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (needsLogin) {
    return (
      <div className="relative w-full h-full overflow-hidden">
        <LoginScreen
          onSuccess={() => {
            try {
              localStorage.setItem('mynotion-cache-session', 'active');
            } catch {
              /* storage unavailable */
            }
            needsLoginRef.current = false;
            setNeedsLogin(false);
            setSessionOpen(true);
            void refreshBootstrap();
          }}
        />
        {toastOverlay}
      </div>
    );
  }

  if (!sessionOpen) return screenFallback;

  const baseCovered = !isDesktop && stack.length > 0;

  const handleDrawerTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDesktop || stack.length > 0 || creatingProject || e.touches.length !== 1) {
      drawerSwipeRef.current = null;
      return;
    }
    const t = e.touches[0];
    if (!mobileDrawerOpen) {
      if (t.clientX <= 32) {
        drawerSwipeRef.current = {
          startX: t.clientX,
          startY: t.clientY,
          startTime: Date.now(),
          mode: 'open',
          locked: null,
        };
      } else {
        drawerSwipeRef.current = null;
      }
    } else {
      drawerSwipeRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: Date.now(),
        mode: 'close',
        locked: null,
      };
    }
  };

  const handleDrawerTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const s = drawerSwipeRef.current;
    if (!s || s.locked === 'v' || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - s.startX;
    const dy = t.clientY - s.startY;
    if (s.locked === null && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
      s.locked = Math.abs(dy) > Math.abs(dx) * 1.15 ? 'v' : 'h';
      if (s.locked === 'h') drawerProgress.stop();
    }
    if (s.locked === 'h' && !reduceMotion) {
      const width = Math.min(window.innerWidth * 0.86, 340);
      const offset = s.mode === 'open' ? dx / width : 1 + dx / width;
      drawerProgress.set(Math.max(0, Math.min(1, offset)));
    }
  };

  const handleDrawerTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const s = drawerSwipeRef.current;
    drawerSwipeRef.current = null;
    if (!s || s.locked !== 'h' || e.changedTouches.length !== 1) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - s.startX;
    const dt = Math.max(1, Date.now() - s.startTime);
    const vx = dx / dt;
    const width = Math.min(window.innerWidth * 0.86, 340);
    const open = s.mode === 'open'
      ? dx >= width * 0.35 || (dx > 24 && vx > 0.35)
      : !(dx <= -width * 0.35 || (dx < -24 && vx < -0.35));
    if (open === mobileDrawerOpen) settleDrawer(open);
    else setMobileDrawerOpen(open);
  };

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary fallbackTitle="工作区暂时遇到异常" onReset={() => void refreshBootstrap()}>
        <div
          className="relative w-full flex overflow-hidden bg-[var(--surface-canvas)] text-[var(--text-primary)]"
          style={{ height: '100%' }}
          onTouchStart={handleDrawerTouchStart}
          onTouchMove={handleDrawerTouchMove}
          onTouchEnd={handleDrawerTouchEnd}
          onTouchCancel={() => {
            if (drawerSwipeRef.current?.locked === 'h') settleDrawer(mobileDrawerOpen);
            drawerSwipeRef.current = null;
          }}
        >
          {/* Desktop Collapsible Left Claude Sidebar */}
          {isDesktop && sidebarOpen && (
            <div className="w-[264px] shrink-0 h-full overflow-hidden border-r border-[var(--border-hairline)]">
              {sidebarElement(false)}
            </div>
          )}

          {/* Mobile Drawer Underlay (Exact Screenshot 2: drawer sits at left while main stage slides right) */}
          {!isDesktop && (
            <motion.div
              data-layout-fixed="mobile drawer under the sliding stage; spans the frame height"
              aria-hidden={!mobileDrawerOpen}
              inert={!mobileDrawerOpen}
              style={{ opacity: drawerOpacity, x: drawerUnderlayX }}
              className="fixed inset-y-0 left-0 z-10 w-[86vw] max-w-[340px] bg-[var(--surface-sidebar)]"
            >
              {sidebarElement(true)}
            </motion.div>
          )}

          {/* Main Claude Stage (Mobile slides right smoothly with rounded corners when drawer opens — Screenshot 2!) */}
          <motion.div
            inert={baseCovered}
            style={!isDesktop ? { x: drawerX, scale: baseScale, borderRadius: drawerRadius } : undefined}
            className={`relative z-20 flex-1 min-w-0 h-full flex overflow-hidden origin-top bg-[var(--surface-canvas)] ${
              !isDesktop && mobileDrawerOpen
                ? 'shadow-[-12px_0_32px_rgba(0,0,0,0.12)] border-l border-[var(--border-hairline)]'
                : ''
            } ${!isDesktop && (stack.length > 0 || exiting.length > 0 || mobileDrawerOpen) ? 'will-change-transform' : ''}`}
          >
            {/* Tap peeking right edge to dismiss drawer cleanly */}
            {!isDesktop && mobileDrawerOpen && (
              <button
                type="button"
                aria-label="关闭侧边栏"
                onClick={() => setMobileDrawerOpen(false)}
                className="absolute inset-0 z-50 bg-transparent cursor-pointer"
              />
            )}

            {/* Primary Center Pane: Active View + Mobile Bottom Tab Bar */}
            {!(isDesktop && splitPageId && splitExpanded) && (
              <div className="relative flex-1 min-w-0 h-full flex flex-col overflow-hidden">
                <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
                  {!chatStageActive && (
                    <ErrorBoundary
                      key={`stage-${mainView}-${activeProjectId || ''}`}
                      fallbackTitle="主视图出现异常"
                      onReset={() => setMainView('chat')}
                    >
                      <motion.div
                        key={mainView === 'project' ? `project:${activeProjectId || ''}` : mainView}
                        initial={mainView === 'project' ? { opacity: 0, x: 16 } : { opacity: 0, y: 4 }}
                        animate={{ opacity: 1, x: 0, y: 0 }}
                        transition={NOTION_SPRINGS.tabSwitch}
                        className="flex-1 min-h-0 flex flex-col overflow-hidden"
                      >
                        {renderMainStage()}
                      </motion.div>
                    </ErrorBoundary>
                  )}
                  {/* The chat stays mounted once opened: hidden (not unmounted) while another tab is shown, so a reply
                      that is still streaming, the reading position and the draft are all there when you come back. */}
                  {(chatStageActive || chatStageVisited) && (
                    <div
                      className="claude-stage-pane"
                      data-pane="chat"
                      data-active={chatStageActive ? '' : undefined}
                      inert={!chatStageActive}
                      aria-hidden={chatStageActive ? undefined : true}
                    >
                      <ErrorBoundary key="stage-chat" fallbackTitle="主视图出现异常" onReset={() => setMainView('chat')}>
                        {renderChatStage()}
                      </ErrorBoundary>
                    </div>
                  )}
                </div>

                {/* Mobile tab bar. The keyboard hides it in CSS (:root[data-keyboard-open]) in the same frame as the
                    viewport resize; unmounting it re-rendered the whole shell on every keyboard open and close. */}
                {!isDesktop && (
                  <ClaudeBottomTabs
                    activeTab={activePrimaryTab}
                    onSelectTab={handleSelectPrimaryTab}
                  />
                )}
              </div>
            )}

            {/* Desktop Right-Hand Split-Screen Note / Artifact Canvas */}
            <AnimatePresence initial={false}>
              {isDesktop && splitPageId && (
                <motion.div
                  key="desktop-split-pane"
                  initial={{ opacity: 0, x: 24 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 24 }}
                  transition={NOTION_SPRINGS.iosSheet}
                  className={
                    splitExpanded
                      ? 'flex-1 min-w-0 h-full flex flex-col overflow-hidden'
                      : 'w-[46%] min-w-[380px] max-w-[660px] shrink-0 h-full flex flex-col overflow-hidden border-l border-[var(--border-hairline)]'
                  }
                >
                  <ErrorBoundary
                    key={`split-${splitPageId}`}
                    fallbackTitle="笔记分屏出现异常"
                    onReset={() => {
                      setSplitPageId(null);
                      setSplitExpanded(false);
                    }}
                  >
                    <PageEditorView
                      key={`split-editor-${splitPageId}`}
                      pageId={splitPageId}
                      allPages={pages}
                      defaultModelRef={defaultModelRef}
                      isOnline={isOnline}
                      onBack={() => {
                        setSplitPageId(null);
                        setSplitExpanded(false);
                      }}
                      onOpenPage={handleOpenPage}
                      onOpenPageAi={openPageAi}
                      onCreateSubpage={(pid) => void handleCreatePage(pid)}
                      onPageMutated={handlePageMutated}
                      onTrashPage={(pid) => void handleTrashPage(pid)}
                      onNotify={notify}
                      hideBack
                      splitMode
                      splitExpanded={splitExpanded}
                      onToggleSplitExpand={() => setSplitExpanded((v) => !v)}
                      onCloseSplit={() => {
                        setSplitPageId(null);
                        setSplitExpanded(false);
                      }}
                      quickActionPresets={quickActionPresets}
                      onRunQuickAction={handleRunQuickAction}
                    />
                  </ErrorBoundary>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Desktop Search / Settings Modal Overlay */}
            <AnimatePresence>
              {isDesktop && desktopModal && (
                <motion.div
                  key={`desktop-modal-${desktopModal}`}
                  initial={{ opacity: 0, scale: 0.985, y: 6 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.985, y: 6 }}
                  transition={NOTION_SPRINGS.actionSheet}
                  className="absolute inset-0 z-40 bg-[var(--surface-canvas)] flex flex-col overflow-hidden"
                >
                  <ErrorBoundary fallbackTitle="页面出现异常" onReset={() => setDesktopModal(null)}>
                    <Suspense fallback={screenFallback}>
                      {renderOverlayContent({ kind: desktopModal })}
                    </Suspense>
                  </ErrorBoundary>
                </motion.div>
              )}
            </AnimatePresence>

            {!isDesktop && (
              <motion.div
                aria-hidden="true"
                style={{ opacity: baseScrimOpacity }}
                className="pointer-events-none absolute inset-0 z-35 bg-black"
              />
            )}
          </motion.div>

          {/* iPhone PWA Navigation Stack: Notes / Search / Settings with native edge-swipe-back */}
          {!isDesktop &&
            renderEntries.map((entry, index) => {
              const isTop = topEntry?.key === entry.key;
              return (
                <MobileOverlayShell
                  key={entry.key}
                  presentation={entry.presentation}
                  layer={entry.layer}
                  origin={entry.origin}
                  isTop={isTop}
                  animateIn={entry.animateIn}
                  zIndex={40 + index}
                  onGestureDismissed={() => handleGestureDismissed(entry.key)}
                >
                  {(_modalPullHandlers: ModalPullHandlers) => (
                    <ErrorBoundary fallbackTitle="页面视图出现异常" onReset={handleCloseOverlay}>
                      <Suspense fallback={screenFallback}>{renderOverlayContent(entry.route)}</Suspense>
                    </ErrorBoundary>
                  )}
                </MobileOverlayShell>
              );
            })}

          {/* Create New Project Modal */}
          <AnimatePresence>
            {creatingProject && (
              <ProjectEditorModal
                starter={creatingProjectStarter}
                pages={pages}
                agents={agents}
                styles={outputStyles}
                onClose={() => {
                  setCreatingProject(false);
                  setCreatingProjectStarter(null);
                }}
                onSave={async (payload) => {
                  await handleSaveProject(payload);
                  setCreatingProject(false);
                  setCreatingProjectStarter(null);
                }}
              />
            )}
          </AnimatePresence>

          {/* Offline Status Banner */}
          <AnimatePresence>
            {!isOnline && (
              <motion.div
                initial={{ opacity: 0, y: -12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={NOTION_SPRINGS.dock}
                role="status"
                className="absolute left-1/2 -translate-x-1/2 z-[1100] px-3.5 py-1.5 rounded-full bg-amber-600 text-white text-[12.5px] font-medium shadow-lg"
                style={{ top: 'calc(var(--safe-top) + 8px)' }}
              >
                离线模式 · 已启用本地缓存，联网后自动同步
              </motion.div>
            )}
          </AnimatePresence>

          {toastOverlay}
        </div>
      </ErrorBoundary>
    </MotionConfig>
  );
}
