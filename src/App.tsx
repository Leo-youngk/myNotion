import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AnimatePresence, motion, MotionConfig, useTransform } from 'motion/react';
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
  WorkspaceProject,
} from './types/workspace';
import { api } from './lib/api';
import { getAiAvatarMeta, normalizeAiAvatarId, setGlobalAiAvatar } from './lib/aiAvatar';
import { offlineStore } from './lib/offlineStore';
import { clearPageSyncSessions, getPageSync, hasUnsyncedPageDrafts, knownPageRevision, PAGE_SYNC_EVENT, replayOfflineQueue } from './lib/offlineSync';
import { hasBootstrapChanged, pageCache, threadCache } from './lib/workspaceCache';
import { blocksToMarkdown } from './lib/workspaceLogic';
import { clearPagePresentations } from './lib/pagePresentation';
import { applyWorkspaceEvents } from './lib/workspaceEvents';
import { BUILT_IN_OUTPUT_STYLES, BUILT_IN_RULE_PRESETS } from './lib/workspaceRules';
import { NOTION_SPRINGS } from './lib/motion';
import { warmWhenIdle } from './lib/idleWarmup';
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
import type { ChatCommand, ChatCommandInput } from './components/AiChatPanel';
import { ThreadActionsSheet, type AgentDraft } from './components/ChatManagementSheets';
import { PageActionsSheet } from './components/PageActionsSheet';
import { generateUuid } from './lib/uuid';
import { basePathFor, parseInitialPath, pathForRoute, sameRoute, type MainView, type OverlayRoute } from './lib/routes';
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

type AiChatPanelComponent = typeof import('./components/AiChatPanel').AiChatPanel;
let resolvedAiChatPanel: AiChatPanelComponent | null = null;
let aiChatPanelImport: Promise<{ default: AiChatPanelComponent }> | null = null;
const loadAiChatPanel = () => {
  if (!aiChatPanelImport) {
    aiChatPanelImport = import('./components/AiChatPanel').then((m) => {
      resolvedAiChatPanel = m.AiChatPanel;
      return { default: m.AiChatPanel };
    });
  }
  return aiChatPanelImport;
};
const loadSearchView = () => import('./components/SearchView');
const loadSettingsView = () => import('./components/SettingsView');
const AiChatPanel = lazyWithReload(loadAiChatPanel);
const SearchView = lazyWithReload(() => loadSearchView().then((m) => ({ default: m.SearchView })));
const SettingsView = lazyWithReload(() => loadSettingsView().then((m) => ({ default: m.SettingsView })));

const screenFallback = <div className="flex-1 bg-[var(--surface-home)]" />;

/** A kept-alive primary view: hidden (not unmounted) while another tab is shown. */
function StagePane({ name, active, children }: { name: string; active: boolean; children: React.ReactNode }) {
  return (
    <div className="claude-stage-pane" data-pane={name} data-active={active ? '' : undefined} inert={!active} aria-hidden={active ? undefined : true}>
      {children}
    </div>
  );
}

interface ChatSessionState {
  threadId: string | null;
  scope: ContextScope;
  agentId: string;
  projectId: string | null;
  /** The thread's own style; null inherits the project's default (resolved on the server per run). */
  styleId: string | null;
  presetId: string | null;
  focusKey: number;
  /** Bumped for every explicit "new chat", so a blank composer resets even when threadId stays null. */
  sessionKey: number;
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
  if (meta) meta.setAttribute('content', isDark ? '#161615' : '#FFFFFF');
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
    styleId: null,
    presetId: null,
    focusKey: 1,
    sessionKey: 1,
  });
  const chatSessionRef = useRef(chatSession);
  chatSessionRef.current = chatSession;
  // One-shot instruction for the chat panel, cleared when the panel acknowledges it (see ChatCommand).
  const [chatCommand, setChatCommand] = useState<ChatCommand | null>(null);
  const issueChatCommand = useStableCallback((command: ChatCommandInput) => {
    setChatCommand({ ...command, id: generateUuid(), issuedAt: Date.now() } as ChatCommand);
  });
  const handleCommandHandled = useStableCallback((id: string) => {
    setChatCommand((current) => (current?.id === id ? null : current));
  });
  // Views mounted at least once stay mounted (hidden) so switching tabs keeps their state and live streams.
  const [visitedViews, setVisitedViews] = useState<ReadonlySet<MainView>>(() => new Set([initialParsed.mainView, 'chat']));
  const [threadActionsId, setThreadActionsId] = useState<string | null>(null);
  const [pageActionsId, setPageActionsId] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  // Sidebar & Split-Screen Canvas State
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  );
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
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
  /**
   * Depth changes of history.back()/go() calls whose popstate hasn't arrived yet. history.state updates
   * asynchronously, so a second back tapped within a frame used to read a stale depth and corrupt history.
   */
  const pendingTraversals = useRef<number[]>([]);
  const effectiveDepth = () => (historyDepth() ?? 0) + pendingTraversals.current.reduce((sum, delta) => sum + delta, 0);
  // The base entry's URL is derived from committed state and written by one effect (below). Callbacks
  // used to write URLs from stale closures, so a reload reopened the previous thread or tab.
  const basePathRef = useRef('/');
  basePathRef.current = basePathFor(mainView, activeProjectId, chatSession.threadId);

  const commitStack = (next: NavEntry[]) => {
    stackRef.current = next;
    setStack(next);
  };

  const topPathOf = (entries: NavEntry[]) =>
    entries.length > 0 ? pathForRoute(entries[entries.length - 1].route) : basePathRef.current;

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
    if (!isDesktopRef.current && top.tracked && effectiveDepth() === cur.length) {
      pendingTraversals.current.push(-1);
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
    if (!isDesktopRef.current && tracked > 0 && effectiveDepth() === cur.length) {
      // The base URL is written when this traversal settles, from the state committed by then.
      pendingTraversals.current.push(-tracked);
      window.history.go(-tracked);
    }
    // Untracked (restored deep link) or out-of-sync entries: the base-URL effect rewrites the current entry.
  };

  const handleGestureDismissed = (key: number) => {
    const cur = stackRef.current;
    if (cur[cur.length - 1]?.key === key) popTop({ animate: false });
    else commitStack(cur.filter((e) => e.key !== key));
  };

  // Single writer of the base entry URL. Overlays own the URL while open; traversals write it on settle.
  useLayoutEffect(() => {
    if (stack.length > 0 || pendingTraversals.current.length > 0) return;
    const path = basePathRef.current;
    if (window.location.pathname !== path || historyDepth() !== 0) window.history.replaceState({ mynotionDepth: 0 }, '', path);
  }, [stack.length, mainView, activeProjectId, chatSession.threadId]);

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
  const refreshBootstrap = useCallback((): Promise<boolean> => {
    if (refreshRef.current) return refreshRef.current;
    refreshRef.current = api
      .getBootstrap()
      .then((fresh) => {
        if (needsLoginRef.current) return false;
        if (cursorRef.current !== null && (fresh.eventCursor ?? 0) < cursorRef.current) return true;
        cursorRef.current = fresh.eventCursor ?? 0;
        try {
          localStorage.setItem('mynotion-cache-session', 'active');
        } catch {
          /* storage unavailable */
        }
        setSessionOpen(true);
        dataRef.current = fresh;
        setData((previous) => (hasBootstrapChanged(previous, fresh) ? fresh : previous));
        applyThemeToDocument(fresh.theme);
        if (fresh.aiAvatar) setGlobalAiAvatar(normalizeAiAvatarId(fresh.aiAvatar));
        void offlineStore.setBootstrap(fresh);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        refreshRef.current = null;
      });
    return refreshRef.current;
  }, []);

  /**
   * 'logout' wipes this device. 'expired' (any 401, a rotated access code, a server restart without the
   * session) only asks for the code again: unsynced page edits, queued saves and composer drafts stay and
   * are replayed after signing in. Both used to wipe IndexedDB, silently deleting offline work.
   */
  const endSession = useStableCallback(async (reason: 'logout' | 'expired' = 'logout') => {
    if (reason === 'expired' && needsLoginRef.current) return;
    clearPagePresentations();
    needsLoginRef.current = true;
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
    setChatCommand(null);
    setThreadActionsId(null);
    setPageActionsId(null);
    threadCache.clear();
    pageCache.clear();
    if (reason === 'expired') return;
    // Late writes from views that unmount after this point must not land in the wiped store.
    offlineStore.close();
    clearPageSyncSessions();
    setMainView('chat');
    setActiveProjectId(null);
    setChatSession((prev) => ({ ...prev, threadId: null, projectId: null, scope: WORKSPACE_SCOPE, presetId: null, styleId: null, sessionKey: prev.sessionKey + 1 }));
    try {
      try {
        localStorage.removeItem('mynotion-cache-session');
      } catch {
        /* storage unavailable */
      }
      await offlineStore.clearPrivate();
    } catch {
      notify('本地缓存未能清理，请在 Safari 网站设置中删除本应用数据。');
    }
  });

  useEffect(() => {
    const onAuth = () => {
      void endSession('expired');
    };
    window.addEventListener('mynotion:auth-required', onAuth);
    return () => window.removeEventListener('mynotion:auth-required', onAuth);
  }, [endSession]);

  useEffect(
    () =>
      warmWhenIdle([
        loadAiChatPanel,
        () => import('./editor/NotionEditor'),
        loadSearchView,
        loadSettingsView,
      ]),
    []
  );

  // Immediately kick off AiChatPanel load since it's the primary landing stage
  useEffect(() => {
    void loadAiChatPanel();
  }, []);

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

  // Browser back / forward (including the iOS edge swipe in Safari)
  const handlePopState = useStableCallback(() => {
    if (pendingTraversals.current.length > 0) {
      // Our own back()/go(): the stack already reflects it. Once settled, the base entry gets its URL.
      pendingTraversals.current.shift();
      if (pendingTraversals.current.length === 0 && stackRef.current.length === 0) {
        window.history.replaceState({ mynotionDepth: 0 }, '', basePathRef.current);
      }
      return;
    }
    const parsed = parseInitialPath(window.location.pathname);
    const applyBase = () => {
      setMainView(parsed.mainView);
      if (parsed.projectId) setActiveProjectId(parsed.projectId);
      if (parsed.mainView === 'chat' && parsed.threadId) {
        setChatSession((prev) => (prev.threadId === parsed.threadId ? prev : { ...prev, threadId: parsed.threadId, focusKey: Date.now() }));
      }
    };
    if (isDesktopRef.current) {
      applyBase();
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
      applyBase();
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
    // A history entry of a page that has since been trashed or deleted must not reopen it.
    if (parsed.overlay.kind === 'page' && dataRef.current && !dataRef.current.pages.some((page) => page.id === parsed.pageId)) {
      window.history.replaceState({ mynotionDepth: cur.length }, '', topPathOf(cur));
      return;
    }
    const entry = makeEntry(parsed.overlay, 'push', { tracked: true, open: false });
    commitStack([...cur, entry]);
  });
  useEffect(() => {
    const onPopState = () => handlePopState();
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [handlePopState]);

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
  const handleWorkspaceMutated = useStableCallback((): Promise<void> =>
    eventFetch.current.run(async () => {
      const after = cursorRef.current;
      if (after === null || !dataRef.current) return refreshBootstrap().then(() => undefined);
      await api
        .getWorkspaceEvents(after)
        .then(async ({ cursor, reset, events }) => {
          if (cursorRef.current !== after || !dataRef.current) return;
          if (reset) {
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
          void offlineStore.setBootstrap(fresh);
          const changedPages = new Set<string>();
          const pageRevisions = new Map<string, number>();
          const removedPages = new Set<string>();
          const removedThreads = new Set<string>();
          for (const event of events) {
            if (event.type === 'page.deleted' || event.type === 'page.trashed') removedPages.add(event.entityId);
            else if ('page' in event) {
              changedPages.add(event.entityId);
              removedPages.delete(event.entityId);
              if (typeof event.revision === 'number') pageRevisions.set(event.entityId, Math.max(pageRevisions.get(event.entityId) ?? 0, event.revision));
            }
            if ('pageId' in event) changedPages.add(event.pageId);
            if (event.type === 'thread.deleted') removedThreads.add(event.entityId);
            if (event.type === 'thread.updated' && event.source === 'ai') {
              window.dispatchEvent(new CustomEvent('mynotion:thread-updated', { detail: event.thread }));
              setChatSession((prev) => {
                if (prev.threadId !== event.thread.id) return prev;
                const projectId = event.thread.projectId ?? null;
                const styleId = event.thread.styleId ?? null;
                // Unchanged values keep the same object: a new one re-rendered the whole shell every poll.
                return prev.projectId === projectId && prev.styleId === styleId ? prev : { ...prev, projectId, styleId };
              });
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
          // The conversation on screen was deleted elsewhere: continue with a new chat instead of a ghost.
          if (chatSessionRef.current.threadId && removedThreads.has(chatSessionRef.current.threadId)) {
            setChatSession((prev) => ({ ...prev, threadId: null, scope: WORKSPACE_SCOPE, sessionKey: prev.sessionKey + 1, focusKey: Date.now() }));
          }
          removeEntriesWhere((route) => route.kind === 'page' && removedPages.has(route.pageId));
          for (const id of changedPages) {
            if (removedPages.has(id)) continue;
            // Our own save comes back as an event too. When this device already holds that revision there
            // is nothing new: refetching it cost a full page GET after every autosave.
            const revision = pageRevisions.get(id);
            if (revision !== undefined && (knownPageRevision(id) ?? -1) >= revision) continue;
            pageCache.invalidate(id);
            window.dispatchEvent(new CustomEvent(PAGE_UPDATED_EVENT, { detail: id }));
          }
          window.dispatchEvent(new Event('mynotion:workspace-index'));
        })
        .catch(() => {});
    })
  );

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
      const targetProjectId = opts?.projectId ?? null;
      const proj = targetProjectId ? dataRef.current?.projects?.find((p) => p.id === targetProjectId) : null;
      const apply = () => {
        setMobileDrawerOpen(false);
        setDesktopModal(null);
        setSplitExpanded(false);
        setMainView('chat');
        setActiveProjectId(targetProjectId);
        setChatSession((prev) => ({
          threadId: null,
          scope: opts?.scope || WORKSPACE_SCOPE,
          agentId: opts?.agentId || proj?.defaultAgentId || dataRef.current?.agents[0]?.id || 'agent-personal',
          projectId: targetProjectId,
          // Inherit the project's permission/style dynamically instead of copying it into the new thread.
          styleId: null,
          presetId: opts?.presetId ?? null,
          focusKey: Date.now(),
          sessionKey: prev.sessionKey + 1,
        }));
        if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
      };
      // Synchronous so the composer can take focus inside the tap (iOS only opens the keyboard then).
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
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    setSplitExpanded(false);
    setMainView('chat');
    setActiveProjectId(thread.projectId ?? null);
    setChatSession((prev) => ({
      threadId: thread.id,
      scope: thread.scope || WORKSPACE_SCOPE,
      agentId: thread.agentId || dataRef.current?.agents[0]?.id || 'agent-personal',
      projectId: thread.projectId ?? null,
      styleId: thread.styleId ?? null,
      presetId: thread.activePresetId ?? null,
      focusKey: Date.now(),
      sessionKey: prev.sessionKey,
    }));
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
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
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
  });

  const handleSelectProject = useStableCallback((projectId: string) => {
    setMobileDrawerOpen(false);
    setDesktopModal(null);
    setSplitExpanded(false);
    setActiveProjectId(projectId);
    setMainView('project');
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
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
      handlePageMutated((event as CustomEvent<PageWithBlocks>).detail);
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

  const handleDeleteThread = useStableCallback(async (threadId: string) => {
    try {
      await api.deleteThread(threadId);
      threadCache.remove(threadId);
      if (chatSessionRef.current.threadId === threadId) {
        setChatSession((prev) => ({ ...prev, threadId: null, scope: WORKSPACE_SCOPE, focusKey: Date.now(), sessionKey: prev.sessionKey + 1 }));
      }
      await handleWorkspaceMutated();
      notify('已删除对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  });

  const handleRenameThread = useStableCallback(async (thread: ChatThread, title: string) => {
    try {
      await api.updateThread(thread.id, { title });
      await handleWorkspaceMutated();
      notify('已重命名对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '重命名失败');
    }
  });

  const handleMoveThreadToProject = useStableCallback(async (thread: ChatThread, projectId: string | null) => {
    try {
      await api.updateThread(thread.id, { projectId });
      if (chatSessionRef.current.threadId === thread.id) {
        setChatSession((prev) => ({ ...prev, projectId }));
        setActiveProjectId(projectId);
      }
      await handleWorkspaceMutated();
      const name = projectId ? dataRef.current?.projects?.find((p) => p.id === projectId)?.name : null;
      notify(name ? `已移到「${name}」` : '已移出项目');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动失败');
    }
  });

  const handleToggleFavorite = useStableCallback(async (page: Page) => {
    try {
      const updated = await api.updatePageMeta(page.id, { favorite: !page.favorite });
      pageCache.commit(updated);
      getPageSync(page.id).absorb(updated);
      handlePageMutated(updated);
      notify(updated.favorite ? '已收藏' : '已取消收藏');
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作失败');
    }
  });

  const handleMovePage = useStableCallback(async (page: Page, parentId: string | null) => {
    try {
      const updated = await api.updatePageMeta(page.id, { parentId });
      pageCache.commit(updated);
      getPageSync(page.id).absorb(updated);
      await handleWorkspaceMutated();
      const parent = parentId ? dataRef.current?.pages.find((p) => p.id === parentId) : null;
      notify(parent ? `已移动到「${parent.title || '无标题'}」下` : '已移动到私人根目录');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动失败');
    }
  });

  const handleSaveAgent = useStableCallback(async (agent: AgentDraft) => {
    try {
      const res = await api.saveAgent(agent);
      setData((prev) => (prev ? { ...prev, agents: res.agents } : prev));
      await handleWorkspaceMutated();
      notify(agent.id ? '已更新 AI 助手' : '已新建 AI 助手');
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存 AI 助手失败');
      throw err;
    }
  });

  const handleDeleteAgent = useStableCallback(async (agent: { id: string; name: string }) => {
    try {
      const res = await api.deleteAgent(agent.id);
      setData((prev) => (prev ? { ...prev, agents: res.agents } : prev));
      await handleWorkspaceMutated();
      notify(`已删除「${agent.name}」`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除 AI 助手失败');
      throw err;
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

  const handleCreateKnowledgePage = useStableCallback(async (project: WorkspaceProject) => {
    try {
      const created = await api.createPage({
        parentId: project.defaultParentPageId ?? null,
        title: '',
      });
      pageCache.commit(created);
      getPageSync(created.id).seedSnapshotIfEmpty(created);
      const nextKnowledgeIds = Array.from(new Set([...project.knowledgePageIds, created.id]));
      const res = await api.saveProject({
        id: project.id,
        name: project.name,
        knowledgePageIds: nextKnowledgeIds,
      });
      setData((prev) => (prev ? { ...prev, projects: res.projects } : prev));
      void refreshBootstrap();
      handleOpenPage(created.id);
      notify(`已新建并挂载到「${project.name}」`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '新建参考笔记失败');
    }
  });

  // Page -> AI handoffs. These are commands, not state: the chat panel may be mounted or not, may be showing a
  // thread, and must apply each handoff exactly once (the page reference used to be dropped silently).
  const openPageAi = useStableCallback(
    (pageObj: PageWithBlocks, selection?: { blockId: string; text: string }) => {
      setSplitExpanded(false);
      setMainView('chat');
      if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
      issueChatCommand({ kind: 'attach_page', threadId: chatSessionRef.current.threadId, pageId: pageObj.id, selection });
      notify(`已将《${pageObj.title || '无标题'}》引用到对话`);
    }
  );

  const handleRunQuickAction = useStableCallback((preset: RulePreset, pageObj: PageWithBlocks) => {
    setSplitExpanded(false);
    setMainView('chat');
    if (!isDesktopRef.current && stackRef.current.length > 0) popAllMobile();
    issueChatCommand({ kind: 'quick_action', threadId: chatSessionRef.current.threadId, presetId: preset.id, pageId: pageObj.id, pageTitle: pageObj.title || '无标题' });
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

  useEffect(() => {
    setVisitedViews((prev) => (prev.has(mainView) ? prev : new Set([...prev, mainView])));
  }, [mainView]);

  const handleChangeChatProject = useStableCallback((pid: string | null) => {
    setActiveProjectId(pid);
    setChatSession((prev) => (prev.projectId === pid ? prev : { ...prev, projectId: pid }));
  });
  const handleOpenChatsList = useStableCallback(() => setMainView('chats'));
  const handleNewChatInProject = useStableCallback(() => handleStartNewChat({ projectId: chatSessionRef.current.projectId }));
  const handleThreadChanged = useStableCallback((newTid: string) => {
    // The URL follows from state (base-URL effect); no direct history write here.
    setChatSession((prev) => (prev.threadId === newTid ? prev : { ...prev, threadId: newTid }));
  });
  // Chrome stacked above the composer (toast) reads these; set on the shell element, no React render.
  const shellRef = useRef<HTMLDivElement | null>(null);
  const handleDockHeight = useStableCallback((px: number) => {
    shellRef.current?.style.setProperty('--chat-dock-h', px + 'px');
  });
  const tabBarRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const bar = tabBarRef.current;
    const shell = shellRef.current;
    if (!bar || !shell || typeof ResizeObserver === 'undefined') return;
    const update = () => shell.style.setProperty('--tabbar-h', bar.offsetHeight + 'px');
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [isDesktop, sessionOpen, needsLogin]);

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
    if (promptText && promptText.trim()) issueChatCommand({ kind: 'send', threadId: null, text: promptText.trim() });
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
      onThreadActions={(thread) => setThreadActionsId(thread.id)}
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
          const logout = async () => {
            await api.logout();
            await endSession('logout');
          };
          // Logging out wipes this device; unsynced page edits would be lost with it.
          if (await hasUnsyncedPageDrafts()) {
            notify('还有未同步的笔记修改，退出会丢失它们', { label: '仍要退出', run: () => void logout() });
            return;
          }
          await logout();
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
      />
    );
  };

  const showSidebarToggle = !isDesktop || !sidebarOpen;
  const openSidebarHandler = () => {
    if (isDesktop) setSidebarOpen(true);
    else setMobileDrawerOpen(true);
  };

  // Every primary view stays mounted after its first visit and is hidden while inactive. Switching tabs used
  // to unmount the chat: its live stream view, scroll position, draft and timers were thrown away, and the
  // remount re-ran start-up work (and re-sent queued prompts).
  const chatActive = mainView === 'chat' && !(isDesktop && splitPageId && splitExpanded);
  const paneMounted = (view: MainView) => view === mainView || visitedViews.has(view);
  const renderStagePanes = () => {
    const ActiveAiChatPanel = resolvedAiChatPanel ?? AiChatPanel;
    return (
      <>
        <StagePane name="chat" active={mainView === 'chat'}>
          <ErrorBoundary fallbackTitle="对话出现异常" onReset={() => handleStartNewChat({ projectId: null })}>
            <Suspense fallback={screenFallback}>
              <ActiveAiChatPanel
                threadId={chatSession.threadId}
                initialScope={chatSession.scope}
                initialAgentId={chatSession.agentId}
                defaultModelRef={defaultModelRef}
                pages={pages}
                agents={agents}
                providers={providers}
                projects={projects}
                activeProjectId={chatSession.projectId}
                onChangeProject={handleChangeChatProject}
                onOpenProject={handleSelectProject}
                rulePresets={rulePresets}
                initialPresetId={chatSession.presetId}
                outputStyles={outputStyles}
                initialStyleId={chatSession.styleId}
                onOpenSidebar={openSidebarHandler}
                showSidebarToggle={showSidebarToggle}
                onToggleSplitNote={isDesktop ? handleToggleSplitNote : undefined}
                hasSplitNoteOpen={Boolean(splitPageId)}
                command={chatCommand}
                onCommandHandled={handleCommandHandled}
                focusRequestKey={chatSession.focusKey}
                sessionKey={chatSession.sessionKey}
                active={chatActive}
                onOpenHistory={handleOpenChatsList}
                onOpenSearch={handleOpenSearch}
                onOpenPage={handleOpenPage}
                onNewChat={handleNewChatInProject}
                onThreadChanged={handleThreadChanged}
                onThreadActions={setThreadActionsId}
                onSaveAgent={handleSaveAgent}
                onDeleteAgent={handleDeleteAgent}
                onWorkspaceMutated={handleWorkspaceMutated}
                onOpenSettings={handleOpenSettings}
                aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
                onChangeAiAvatar={handleChangeAiAvatar}
                onNotify={notify}
                onDockHeightChange={handleDockHeight}
              />
            </Suspense>
          </ErrorBoundary>
        </StagePane>

        {paneMounted('chats') && (
          <StagePane name="chats" active={mainView === 'chats'}>
            <ErrorBoundary fallbackTitle="对话列表出现异常" onReset={() => setMainView('chat')}>
              <ClaudeChatsListView
                threads={threads}
                showSidebarToggle={showSidebarToggle}
                onOpenSidebar={openSidebarHandler}
                onSelectThread={handleSelectThread}
                onStartNewChat={handleStartNewChatWithPrompt}
                onOpenSearch={handleOpenSearch}
                onThreadActions={(thread) => setThreadActionsId(thread.id)}
              />
            </ErrorBoundary>
          </StagePane>
        )}

        {paneMounted('projects') && (
          <StagePane name="projects" active={mainView === 'projects'}>
            <ErrorBoundary fallbackTitle="项目列表出现异常" onReset={() => setMainView('chat')}>
              <ClaudeProjectsListView
                projects={projects}
                threads={threads}
                showSidebarToggle={showSidebarToggle}
                onOpenSidebar={openSidebarHandler}
                onSelectProject={handleSelectProject}
                onCreateProject={(starter) => handleOpenCreateProject(starter)}
                onOpenSearch={handleOpenSearch}
              />
            </ErrorBoundary>
          </StagePane>
        )}

        {mainView === 'project' && activeProject && (
          <StagePane name="project" active>
            <ErrorBoundary key={activeProject.id} fallbackTitle="项目出现异常" onReset={() => setMainView('projects')}>
              <ProjectWorkspaceView
                key={activeProject.id}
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
                onSaveProject={handleSaveProject}
                onDeleteProject={handleDeleteProject}
                onNotify={notify}
                onThreadActions={(thread) => setThreadActionsId(thread.id)}
              />
            </ErrorBoundary>
          </StagePane>
        )}
        {mainView === 'project' && !activeProject && (
          <StagePane name="project" active>
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-[14.5px] text-[var(--text-tertiary)]">
              <span>{data ? '这个项目已不存在' : '正在载入项目…'}</span>
              {data && <button type="button" className="h-9 px-4 rounded-full bg-[var(--surface-tile)] text-[var(--text-primary)]" onClick={() => setMainView('projects')}>查看全部项目</button>}
            </div>
          </StagePane>
        )}

        {paneMounted('notes') && (
          <StagePane name="notes" active={mainView === 'notes'}>
            <ErrorBoundary fallbackTitle="笔记列表出现异常" onReset={() => setMainView('chat')}>
              <ClaudeNotesListView
                pages={pages}
                activePageId={activePageIdForSidebar}
                showSidebarToggle={showSidebarToggle}
                onOpenSidebar={openSidebarHandler}
                onOpenPage={handleOpenPage}
                onCreatePage={(pid) => void handleCreatePage(pid ?? null)}
                onOpenSearch={handleOpenSearch}
                onPageActions={(page) => setPageActionsId(page.id)}
              />
            </ErrorBoundary>
          </StagePane>
        )}
      </>
    );
  };

  // The toast sits above whatever is at the bottom of the visible layer: an overlay's dock, the composer or
  // the tab bar. It used to be anchored to the old 48pt dock and covered the chat composer.
  const toastBottom = !isDesktop && stack.length > 0
    ? 'calc(var(--dock-bottom) + 64px)'
    : mainView === 'chat'
    ? 'calc(var(--tabbar-h, 0px) + var(--chat-dock-h, 72px) + 8px)'
    : 'calc(var(--tabbar-h, 0px) + var(--chrome-safe-bottom, 0px) + 88px)';

  const threadForActions = threadActionsId ? threads.find((thread) => thread.id === threadActionsId) ?? null : null;
  const pageForActions = pageActionsId ? pages.find((page) => page.id === pageActionsId) ?? null : null;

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
          style={{ bottom: toastBottom }}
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
            offlineStore.reopen();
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
    if (!s || s.locked !== null || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - s.startX;
    const dy = t.clientY - s.startY;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      s.locked = Math.abs(dy) > Math.abs(dx) * 1.15 ? 'v' : 'h';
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
    if (s.mode === 'open' && (dx > 52 || (dx > 24 && vx > 0.35))) {
      setMobileDrawerOpen(true);
    } else if (s.mode === 'close' && (dx < -48 || (dx < -22 && vx < -0.35))) {
      setMobileDrawerOpen(false);
    }
  };

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary fallbackTitle="工作区暂时遇到异常" onReset={() => void refreshBootstrap()}>
        <div
          ref={shellRef}
          className="relative w-full flex overflow-hidden bg-[var(--surface-canvas)] text-[var(--text-primary)]"
          style={{ height: '100%' }}
          onTouchStart={handleDrawerTouchStart}
          onTouchMove={handleDrawerTouchMove}
          onTouchEnd={handleDrawerTouchEnd}
          onTouchCancel={() => {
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
            <div
              aria-hidden={!mobileDrawerOpen}
              className={`absolute inset-y-0 left-0 z-10 w-[86vw] max-w-[340px] bg-[var(--surface-sidebar)] transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${
                mobileDrawerOpen
                  ? 'opacity-100 translate-x-0 pointer-events-auto'
                  : 'opacity-0 -translate-x-3 pointer-events-none'
              }`}
            >
              {sidebarElement(true)}
            </div>
          )}

          {/* Main Claude Stage (Mobile slides right smoothly with rounded corners when drawer opens — Screenshot 2!) */}
          <motion.div
            inert={baseCovered}
            animate={
              !isDesktop && mobileDrawerOpen
                ? { x: 'min(86vw, 340px)', borderRadius: 28 }
                : { x: 0, borderRadius: 0 }
            }
            transition={{ type: 'spring', stiffness: 420, damping: 38, mass: 0.9 }}
            style={!isDesktop && !mobileDrawerOpen ? { x: baseX, scale: baseScale } : undefined}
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

            {/* Primary Center Pane: kept-alive views + mobile tab bar. Hidden (not unmounted) while the desktop
                split note is expanded, so the chat keeps its stream and scroll position. */}
            <div
              className={`relative flex-1 min-w-0 h-full flex flex-col overflow-hidden ${isDesktop && splitPageId && splitExpanded ? 'hidden' : ''}`}
              data-tabbar={!isDesktop ? '' : undefined}
            >
              <div className="claude-stage relative flex-1 min-h-0 overflow-hidden">{renderStagePanes()}</div>

              {/* Mobile tab bar. Hidden by CSS while the keyboard is open (same style pass as the frame
                  resize); unmounting it through React state relaid out the screen twice per keyboard toggle. */}
              {!isDesktop && (
                <div ref={tabBarRef} className="claude-tabbar shrink-0">
                  <ClaudeBottomTabs activeTab={activePrimaryTab} onSelectTab={handleSelectPrimaryTab} />
                </div>
              )}
            </div>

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

          {/* Shared conversation / page actions (long press in lists, ··· in chat) */}
          <ThreadActionsSheet
            thread={threadForActions}
            projects={projects}
            onClose={() => setThreadActionsId(null)}
            onRename={handleRenameThread}
            onTogglePin={handleTogglePinThread}
            onDelete={(thread) => handleDeleteThread(thread.id)}
            onMoveToProject={handleMoveThreadToProject}
            onOpenLinkedPage={handleOpenPage}
          />
          <PageActionsSheet
            page={pageForActions}
            pages={pages}
            onClose={() => setPageActionsId(null)}
            onToggleFavorite={(page) => void handleToggleFavorite(page)}
            onCreateSubpage={(page) => void handleCreatePage(page.id)}
            onMove={(page, parentId) => void handleMovePage(page, parentId)}
            onTrash={(page) => void handleTrashPage(page.id)}
          />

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
