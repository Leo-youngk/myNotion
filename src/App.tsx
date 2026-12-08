import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { animate, AnimatePresence, motion, MotionConfig, useMotionValue, useTransform } from 'motion/react';
import type {
  AiAvatarId,
  BootstrapPayload,
  ChatThread,
  ClientAction,
  ContextScope,
  Page,
  PageWithBlocks,
  ThemePreference,
} from './types/workspace';
import { api } from './lib/api';
import { resetAfterCloudRestore } from './lib/workspaceReset';
import { getAiAvatarMeta, normalizeAiAvatarId, setGlobalAiAvatar } from './lib/aiAvatar';
import { offlineStore } from './lib/offlineStore';
import { clearPageSyncSessions, getPageSync, PAGE_SYNC_EVENT, persistLocalPageDrafts, replayOfflineQueue, unsyncedDraftKeys } from './lib/offlineSync';
import { hasBootstrapChanged, pageCache, threadCache } from './lib/workspaceCache';
import { blocksToMarkdown } from './lib/workspaceLogic';
import { clearPagePresentations } from './lib/pagePresentation';
import { applyWorkspaceEvents } from './lib/workspaceEvents';
import { NOTION_SPRINGS } from './lib/motion';
import { warmWhenIdle } from './lib/idleWarmup';
import { loadAiChatPanel, loadNotionEditor, loadSearchView, loadSettingsView, resolvedAiChatPanel, warmChatPanel } from './lib/shellWarm';
import { createThrottledWriter, joinIds, splitIds } from './lib/shellPersist';
import { CoalescedTask } from './lib/coalescedTask';
import { lazyWithReload, useStableCallback } from './lib/hooks';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { TopCapsuleNav, type MainTab } from './components/TopCapsuleNav';
import { HomeView } from './components/HomeView';
import { ChatsView } from './components/ChatsView';
import { FloatingDock } from './components/FloatingDock';
import { PageEditorView } from './components/PageEditorView';
import { NotionAiAvatar } from './components/NotionIcons';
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

type OverlayRoute =
  | { kind: 'page'; pageId: string }
  | { kind: 'chat'; threadId: string | null; scope: ContextScope; agentId: string }
  | { kind: 'search' }
  | { kind: 'settings' };

type LocationRoute = OverlayRoute | { kind: 'none' };

interface ToastAction {
  label: string;
  run: () => void;
}

/** One screen in the mobile navigation stack. Layers below the top stay mounted (page under the AI card). */
interface NavEntry {
  key: number;
  route: OverlayRoute;
  presentation: Presentation;
  origin: RectLike | null;
  layer: LayerMotion;
  /** We pushed a browser history entry for it, so closing it should `history.back()`. */
  tracked: boolean;
  animateIn: boolean;
}

const WORKSPACE_SCOPE: ContextScope = { mode: 'workspace', pageIds: [] };

function parseLocationToRoute(pathname: string): { tab?: MainTab; overlay: LocationRoute } {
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
        scope: WORKSPACE_SCOPE,
        agentId: 'agent-personal',
      },
    };
  }
  return { tab: 'home', overlay: { kind: 'none' } };
}

function pathForRoute(route: OverlayRoute): string {
  switch (route.kind) {
    case 'page':
      return `/page/${encodeURIComponent(route.pageId)}`;
    case 'chat':
      return route.threadId ? `/chat/${encodeURIComponent(route.threadId)}` : '/chat/new';
    case 'search':
      return '/search';
    case 'settings':
      return '/settings';
  }
}

const tabPath = (tab: MainTab) => (tab === 'home' ? '/' : '/chats');

function sameRoute(a: OverlayRoute, b: OverlayRoute): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'page' && b.kind === 'page') return a.pageId === b.pageId;
  if (a.kind === 'chat' && b.kind === 'chat') {
    return a.threadId === b.threadId && (a.threadId !== null || a.agentId === b.agentId);
  }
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
  if (meta) meta.setAttribute('content', isDark ? '#191919' : '#F9F9F8');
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
  const isWide = useMediaQuery('(min-width: 1180px)');
  const isDesktopRef = useRef(isDesktop);
  isDesktopRef.current = isDesktop;

  const [sideAi, setSideAi] = useState<{
    scope: ContextScope;
    agentId: string;
    threadId: string | null;
    key: number;
  } | null>(null);

  const [data, setData] = useState<BootstrapPayload | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [activeTab, setActiveTab] = useState<MainTab>(() => {
    const parsed = parseLocationToRoute(window.location.pathname);
    if (parsed.tab) return parsed.tab;
    try {
      if (localStorage.getItem('notion_last_tab') === 'chats') return 'chats';
    } catch {
      // ignore
    }
    return 'home';
  });
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  // The search field owns its keystrokes; remembering them must not re-render every overlay.
  const searchQuery = useRef('');
  const setSearchQuery = useStableCallback((query: string) => { searchQuery.current = query; });
  const [toast, setToast] = useState<{ msg: string; action?: ToastAction } | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const needsLoginRef = useRef(false);
  needsLoginRef.current = needsLogin;
  const [sessionOpen, setSessionOpen] = useState(false);
  const [openTrashOnSettings, setOpenTrashOnSettings] = useState(false);
  const toastTimer = useRef<number | null>(null);
  const pagerRef = useRef<HTMLDivElement | null>(null);
  const pagerAnimRef = useRef<{ stop: () => void } | null>(null);
  const pagerScrubbingRef = useRef(false);

  // Pager position drives the top capsules directly — no React render per scroll frame.
  const tabProgress = useMotionValue(activeTab === 'chats' ? 1 : 0);

  // ---------------------------------------------------------------------------------------------
  // Navigation stack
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
    const parsed = parseLocationToRoute(window.location.pathname).overlay;
    if (parsed.kind === 'none') return [];
    const presentation: Presentation = parsed.kind === 'chat' && parsed.threadId === null ? 'modal' : 'push';
    return [makeEntry(parsed, presentation, { tracked: false, open: true })];
  });
  const [exiting, setExiting] = useState<NavEntry[]>([]);
  const stackRef = useRef(stack);
  const skipPopRef = useRef(0);
  const pendingReplaceRef = useRef<string | null>(null);
  const lastPressRef = useRef<{ rect: RectLike; at: number } | null>(null);

  const commitStack = (next: NavEntry[]) => {
    stackRef.current = next;
    setStack(next);
  };

  const topPathOf = (entries: NavEntry[]) =>
    entries.length > 0 ? pathForRoute(entries[entries.length - 1].route) : tabPath(activeTabRef.current);

  const startExit = (entry: NavEntry) => {
    setExiting((prev) => [...prev, entry]);
    void dismissLayer(entry.layer, entry.presentation).then(() => {
      setExiting((prev) => prev.filter((e) => e.key !== entry.key));
    });
  };

  const pushRoute = (route: OverlayRoute, presentation: Presentation, origin?: RectLike | null) => {
    const cur = stackRef.current;
    const top = cur[cur.length - 1];
    if (top && sameRoute(top.route, route)) return;
    const desktop = isDesktopRef.current;
    const entry = makeEntry(route, presentation, { origin, tracked: true, open: desktop });
    // Desktop shows a single detail pane, so it replaces instead of stacking.
    const next = desktop ? [entry] : [...cur, entry];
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

  /** Close the top card and push a new screen in the same history slot (AI card → "查看" page). */
  const replaceTop = (route: OverlayRoute, presentation: Presentation) => {
    const cur = stackRef.current;
    const top = cur[cur.length - 1];
    if (!top || isDesktopRef.current) {
      pushRoute(route, presentation);
      return;
    }
    const below = cur[cur.length - 2];
    if (below && sameRoute(below.route, route)) {
      popTop();
      return;
    }
    const entry = makeEntry(route, presentation, { tracked: top.tracked, open: false });
    commitStack([...cur.slice(0, -1), entry]);
    startExit(top);
    window.history.replaceState(window.history.state, '', pathForRoute(route));
  };

  const popAll = (targetTab: MainTab) => {
    const cur = stackRef.current;
    if (cur.length === 0) {
      window.history.replaceState({ mynotionDepth: 0 }, '', tabPath(targetTab));
      return;
    }
    commitStack([]);
    if (!isDesktopRef.current) startExit(cur[cur.length - 1]);
    let tracked = 0;
    for (let i = cur.length - 1; i >= 0 && cur[i].tracked; i--) tracked += 1;
    if (!isDesktopRef.current && tracked > 0 && historyDepth() === cur.length) {
      skipPopRef.current += 1;
      pendingReplaceRef.current = tabPath(targetTab);
      window.history.go(-tracked);
    } else {
      window.history.replaceState({ mynotionDepth: 0 }, '', tabPath(targetTab));
    }
  };

  const updateEntryRoute = (key: number, update: (route: OverlayRoute) => OverlayRoute) => {
    const cur = stackRef.current;
    const idx = cur.findIndex((e) => e.key === key);
    if (idx < 0) return;
    const route = update(cur[idx].route);
    if (route === cur[idx].route) return;
    const next = cur.slice();
    next[idx] = { ...cur[idx], route };
    commitStack(next);
    if (idx === next.length - 1) window.history.replaceState(window.history.state, '', pathForRoute(route));
  };

  const handleGestureDismissed = (key: number) => {
    const cur = stackRef.current;
    if (cur[cur.length - 1]?.key === key) popTop({ animate: false });
    else commitStack(cur.filter((e) => e.key !== key));
  };

  // Capture clicked control rect on capture-phase click on mobile only (desktop never runs origin-rect card zooms,
  // so skipping getBoundingClientRect eliminates forced layout reflows on every desktop click).
  useEffect(() => {
    const onClickCapture = (e: MouseEvent) => {
      if (isDesktopRef.current) return;
      const el = (e.target as Element | null)?.closest?.('button, [role="button"], a');
      if (!el) return;
      const r = el.getBoundingClientRect();
      lastPressRef.current = { rect: { x: r.left, y: r.top, width: r.width, height: r.height }, at: performance.now() };
    };
    document.addEventListener('click', onClickCapture, { capture: true, passive: true });
    return () => document.removeEventListener('click', onClickCapture, { capture: true });
  }, []);

  const recentPressRect = (): RectLike | null => {
    const lp = lastPressRef.current;
    return lp && performance.now() - lp.at < 1200 ? lp.rect : null;
  };

  // ---------------------------------------------------------------------------------------------
  // Data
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
        setSideAi(null);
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
    setNeedsLogin(true);
    setSessionOpen(false);
    dataRef.current = null;
    setData(null);
    cursorRef.current = null;
    warmedThreadsRef.current = false;
    commitStack([]);
    setExiting([]);
    setSideAi(null);
    setSearchQuery('');
    setOpenTrashOnSettings(false);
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
    const onAuth = () => { void endSession(); };
    window.addEventListener('mynotion:auth-required', onAuth);
    return () => window.removeEventListener('mynotion:auth-required', onAuth);
  }, [endSession]);

  // Loaders are precached; evaluation waits for a quiet moment. The chat panel goes first because the
  // first-tap focus path needs it resolved; the 1 MB editor goes last (and starts on a finger on a page row).
  useEffect(() => warmWhenIdle([
    loadAiChatPanel,
    loadSearchView,
    loadSettingsView,
    loadNotionEditor,
    // KaTeX and highlight.js: prepared before the first formula or code block, so it never paints as raw source.
    () => import('./components/Markdown').then((module) => module.warmMarkdownPlugins()),
  ]), []);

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
    // Stale-while-revalidate startup: paint cached workspace immediately (sub-50ms on iOS PWA)
    // while refreshing from the server in parallel.
    const boot = async () => {
      if (cancelled || needsLoginRef.current) return;
      void loadOffline();
      if (cancelled || needsLoginRef.current || await refreshBootstrap() || cancelled || needsLoginRef.current) return;
      await loadOffline();
      if (!cancelled && !needsLoginRef.current) timer = window.setTimeout(boot, Math.min(30_000, 1500 * 2 ** attempt++));
    };
    void boot();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [refreshBootstrap]);

  // Warm top recent AI threads and recent pages on idle so opening recent items is instant.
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
      for (const t of topThreads) {
        threadCache.prefetch(t.id);
      }
      for (const pid of fallbackPageIds) {
        pageCache.prefetch(pid);
      }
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

  // Browser back / forward (and our own history.back() calls, which are skipped).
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
      const parsed = parseLocationToRoute(window.location.pathname);
      if (parsed.tab) {
        activeTabRef.current = parsed.tab;
        setActiveTab(parsed.tab);
        scrollPagerTo(parsed.tab);
      }
      const cur = stackRef.current;
      const route = parsed.overlay;
      if (route.kind === 'none') {
        if (cur.length > 0) {
          commitStack([]);
          if (!isDesktopRef.current) startExit(cur[cur.length - 1]);
        }
        return;
      }
      const depth = historyDepth();
      if (depth !== null && depth > 0 && depth < cur.length && sameRoute(cur[depth - 1].route, route)) {
        commitStack(cur.slice(0, depth));
        if (!isDesktopRef.current) startExit(cur[cur.length - 1]);
        return;
      }
      if (cur.length > 0 && sameRoute(cur[cur.length - 1].route, route)) return;
      if (cur.length >= 2 && sameRoute(cur[cur.length - 2].route, route)) {
        popTop({ syncHistory: false });
        return;
      }
      const presentation: Presentation = route.kind === 'chat' && route.threadId === null ? 'modal' : 'push';
      const entry = makeEntry(route, presentation, { tracked: true, open: isDesktopRef.current });
      commitStack(isDesktopRef.current ? [entry] : [...cur, entry]);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
    // Handlers only read refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (data?.theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyThemeToDocument('system');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [data?.theme]);

  // ---------------------------------------------------------------------------------------------
  // Home ⇄ Chats pager (native scroll-snap)
  // ---------------------------------------------------------------------------------------------
  useEffect(() => {
    if (!sessionOpen || needsLogin) return;
    const pager = pagerRef.current;
    if (pager && activeTabRef.current === 'chats' && pager.clientWidth > 0) {
      pager.scrollTo({ left: pager.clientWidth, behavior: 'instant' });
      tabProgress.set(1);
    } else if (pager && activeTabRef.current === 'home') {
      tabProgress.set(0);
    }
  }, [tabProgress, sessionOpen, needsLogin]);

  useEffect(() => {
    if (!sessionOpen || needsLogin) return;
    const pager = pagerRef.current;
    if (!pager) return;
    let settleTimer: number | null = null;

    const commitTab = (idx: number) => {
      const nextTab: MainTab = idx >= 1 ? 'chats' : 'home';
      if (activeTabRef.current === nextTab) return;
      activeTabRef.current = nextTab;
      setActiveTab(nextTab);
      try {
        localStorage.setItem('notion_last_tab', nextTab);
      } catch {
        // ignore
      }
      if (stackRef.current.length === 0) {
        window.history.replaceState(window.history.state, '', tabPath(nextTab));
      }
    };

    const commitFromPosition = () => {
      if (pagerAnimRef.current || pagerScrubbingRef.current) return;
      const w = pager.clientWidth;
      if (w > 0) {
        const idx = Math.round(pager.scrollLeft / w);
        tabProgress.set(Math.max(0, Math.min(1, pager.scrollLeft / w)));
        commitTab(idx);
      }
    };

    // `scrollsnapchange` / `scrollend` aren't fired reliably by every engine (or for every input type),
    // so a settle timer backs them up. Committing is idempotent.
    const onScroll = () => {
      if (pagerAnimRef.current || pagerScrubbingRef.current) return;
      const w = pager.clientWidth;
      if (w > 0) tabProgress.set(Math.max(0, Math.min(1, pager.scrollLeft / w)));
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(commitFromPosition, 140);
    };

    const cancelProgrammaticGlide = () => {
      if (pagerAnimRef.current) {
        pagerAnimRef.current.stop();
        pagerAnimRef.current = null;
        pager.style.scrollSnapType = '';
      }
    };

    pager.addEventListener('scroll', onScroll, { passive: true });
    pager.addEventListener('scrollsnapchange', commitFromPosition);
    pager.addEventListener('scrollend', commitFromPosition);
    pager.addEventListener('touchstart', cancelProgrammaticGlide, { passive: true });
    pager.addEventListener('wheel', cancelProgrammaticGlide, { passive: true });
    return () => {
      cancelProgrammaticGlide();
      pager.removeEventListener('scroll', onScroll);
      pager.removeEventListener('scrollsnapchange', commitFromPosition);
      pager.removeEventListener('scrollend', commitFromPosition);
      pager.removeEventListener('touchstart', cancelProgrammaticGlide);
      pager.removeEventListener('wheel', cancelProgrammaticGlide);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [tabProgress, sessionOpen, needsLogin]);

  // ---------------------------------------------------------------------------------------------
  // Actions (stable identities so memoized Home / Chats / Dock skip unrelated renders)
  // ---------------------------------------------------------------------------------------------
  const scrollPagerTo = (tab: MainTab) => {
    const pager = pagerRef.current;
    const targetProgress = tab === 'chats' ? 1 : 0;
    if (pagerAnimRef.current) {
      pagerAnimRef.current.stop();
      pagerAnimRef.current = null;
      if (pager) pager.style.scrollSnapType = '';
    }
    if (pager && pager.clientWidth > 0) {
      const w = pager.clientWidth;
      const targetLeft = tab === 'chats' ? w : 0;
      const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (prefersReduced || Math.abs(pager.scrollLeft - targetLeft) < 1) {
        pager.scrollLeft = targetLeft;
        pager.style.scrollSnapType = '';
        tabProgress.set(targetProgress);
        return;
      }
      // Temporarily suspend scroll-snap-type during spring glide so iOS Safari never fights programmatic scroll.
      pager.style.scrollSnapType = 'none';
      let finished = false;
      const finalize = (snapToTarget: boolean) => {
        if (finished) return;
        finished = true;
        if (snapToTarget) {
          pager.scrollLeft = targetLeft;
          tabProgress.set(targetProgress);
        }
        pager.style.scrollSnapType = '';
        if (pagerAnimRef.current === controls) pagerAnimRef.current = null;
      };
      const controls = animate(pager.scrollLeft, targetLeft, {
        type: 'spring',
        stiffness: 380,
        damping: 36,
        mass: 0.85,
        restDelta: 0.5,
        onUpdate: (latest) => {
          pager.scrollLeft = latest;
          tabProgress.set(Math.max(0, Math.min(1, latest / w)));
        },
        onComplete: () => finalize(true),
        onStop: () => finalize(false),
      });
      pagerAnimRef.current = controls;
    } else {
      if (pager) pager.style.scrollSnapType = '';
      tabProgress.set(targetProgress);
    }
  };

  const handleSelectTab = useStableCallback((tab: MainTab) => {
    activeTabRef.current = tab;
    setActiveTab(tab);
    try {
      localStorage.setItem('notion_last_tab', tab);
    } catch {
      // ignore
    }
    scrollPagerTo(tab);
    if (!isDesktopRef.current && stackRef.current.length > 0) popAll(tab);
    else if (stackRef.current.length === 0) window.history.replaceState(window.history.state, '', tabPath(tab));
  });

  const handleTabScrubStart = useStableCallback(() => {
    const pager = pagerRef.current;
    if (pagerAnimRef.current) {
      pagerAnimRef.current.stop();
      pagerAnimRef.current = null;
    }
    pagerScrubbingRef.current = true;
    if (pager) pager.style.scrollSnapType = 'none';
  });

  const handleTabScrubProgress = useStableCallback((p: number) => {
    const clamped = Math.max(0, Math.min(1, p));
    tabProgress.set(clamped);
    const pager = pagerRef.current;
    if (pager && pager.clientWidth > 0) {
      pager.scrollLeft = clamped * pager.clientWidth;
    }
  });

  const handleTabScrubEnd = useStableCallback((target: MainTab) => {
    pagerScrubbingRef.current = false;
    if (pagerRef.current) pagerRef.current.style.scrollSnapType = '';
    handleSelectTab(target);
  });

  const handleOpenPage = useStableCallback((pageId: string) => {
    pageCache.prefetch(pageId);
    const route: OverlayRoute = { kind: 'page', pageId };
    const cur = stackRef.current;
    const top = cur[cur.length - 1];
    if (!isDesktopRef.current && top?.presentation === 'modal') replaceTop(route, 'push');
    else pushRoute(route, 'push');
  });

  const handleOpenThread = useStableCallback((threadId: string) => {
    pushRoute(
      { kind: 'chat', threadId, scope: WORKSPACE_SCOPE, agentId: dataRef.current?.agents[0]?.id || 'agent-personal' },
      'push'
    );
  });

  const handleOpenBlankAi = useStableCallback(
    (options?: { scope?: ContextScope; agentId?: string; presentation?: Presentation; origin?: RectLike | null }) => {
      const open = () => {
        pushRoute(
          {
            kind: 'chat',
            threadId: null,
            scope: options?.scope || WORKSPACE_SCOPE,
            agentId: options?.agentId || dataRef.current?.agents[0]?.id || 'agent-personal',
          },
          options?.presentation ?? 'modal',
          options?.origin ?? recentPressRect()
        );
      };
      if (resolvedAiChatPanel) {
        try {
          flushSync(open);
          return;
        } catch {
          // Fall back to regular async state update if invoked inside an active render/effect.
        }
      }
      open();
    }
  );

  const handleOpenSearch = useStableCallback(() => pushRoute({ kind: 'search' }, 'push'));
  const handleOpenSettings = useStableCallback(() => pushRoute({ kind: 'settings' }, 'push'));
  const handleOpenTrash = useStableCallback(() => {
    setOpenTrashOnSettings(true);
    handleOpenSettings();
  });
  const handleCloseOverlay = useStableCallback(() => popTop());

  const handleCreatePage = useStableCallback(async (parentId: string | null) => {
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

  const handleToggleFavorite = useStableCallback(async (page: Page) => {
    try {
      await api.updatePageMeta(page.id, { favorite: !page.favorite });
      await handleWorkspaceMutated();
      notify(page.favorite ? '已取消收藏' : '已加入收藏');
    } catch (err) {
      notify(err instanceof Error ? err.message : '操作失败');
    }
  });

  const handleMovePage = useStableCallback(async (pageId: string, newParentId: string | null) => {
    try {
      await api.updatePageMeta(pageId, { parentId: newParentId });
      await handleWorkspaceMutated();
      notify('已移动页面');
    } catch (err) {
      notify(err instanceof Error ? err.message : '移动失败');
    }
  });

  const removeEntriesWhere = (match: (route: OverlayRoute) => boolean) => {
    const cur = stackRef.current;
    if (cur.length > 0 && match(cur[cur.length - 1].route)) popTop();
    const rest = stackRef.current.filter((e) => !match(e.route));
    if (rest.length !== stackRef.current.length) commitStack(rest);
  };

  const handleTrashPage = useStableCallback(async (pageId: string) => {
    try {
      await api.trashPage(pageId);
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

  // Autosaves call this constantly; only touch app state when something the lists show changed.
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
        r.kind === 'page' && r.targetId === updated.id ? { ...r, title: updated.title || '无标题', icon: updated.icon } : r
      );
      return { ...prev, pages, recent };
    });
  });

  const handleRenameThread = useStableCallback(async (threadId: string, title: string) => {
    try {
      await api.updateThread(threadId, { title });
      await handleWorkspaceMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : '重命名失败');
    }
  });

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
      removeEntriesWhere((r) => r.kind === 'chat' && r.threadId === threadId);
      await handleWorkspaceMutated();
      notify('已删除对话');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败');
    }
  });

  const handleSaveAgent = useStableCallback(async (agent: Parameters<typeof api.saveAgent>[0]) => {
    try {
      await api.saveAgent(agent);
      await handleWorkspaceMutated();
      notify('已保存个人代理');
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存代理失败');
      throw err;
    }
  });

  const handleDeleteAgent = useStableCallback(async (agentId: string) => {
    try {
      await api.deleteAgent(agentId);
      await handleWorkspaceMutated();
      notify('已删除代理');
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除代理失败');
      throw err;
    }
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
      // local preference already applied and will persist on next sync
    }
  });

  const handleChangeDefaultModel = useStableCallback(async (defaultModelRef: string) => {
    setData((prev) => (prev ? { ...prev, defaultModelRef } : prev));
    try {
      await api.updateSettings({ defaultModelRef });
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

  const handleOpenHistory = useStableCallback(() => {
    handleSelectTab('chats');
    if (stackRef.current.length > 0) popAll('chats');
  });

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
        else if ('page' in event) { changedPages.add(event.entityId); removedPages.delete(event.entityId); }
        if ('pageId' in event) changedPages.add(event.pageId);
        if (event.type === 'thread.deleted') removedThreads.add(event.entityId);
        if (event.type === 'thread.updated' && event.source === 'ai') window.dispatchEvent(new CustomEvent('mynotion:thread-updated', { detail: event.thread }));
      }
      for (const id of removedPages) {
        pageCache.remove(id);
        getPageSync(id).receiveMissing();
      }
      for (const id of removedThreads) threadCache.remove(id);
      removeEntriesWhere((route) => (route.kind === 'page' && removedPages.has(route.pageId))
        || (route.kind === 'chat' && Boolean(route.threadId && removedThreads.has(route.threadId))));
      for (const id of changedPages) if (!removedPages.has(id)) {
        pageCache.invalidate(id);
        window.dispatchEvent(new CustomEvent(PAGE_UPDATED_EVENT, { detail: id }));
      }
      window.dispatchEvent(new Event('mynotion:workspace-index'));
    }).catch(() => {});
  }));

  const workspaceReady = Boolean(data);
  const hasActiveThreads = Boolean(data?.threads.some((thread) => thread.state === 'streaming'));
  const runningKey = useMemo(() => joinIds((data?.threads ?? []).filter((thread) => thread.state === 'streaming').map((thread) => thread.id)), [data?.threads]);
  const runningThreadIds = useMemo(() => new Set(splitIds(runningKey)), [runningKey]);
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

  useEffect(() => {
    const onSaved = (event: Event) => {
      handlePageMutated((event as CustomEvent<PageWithBlocks>).detail);
      void handleWorkspaceMutated();
    };
    window.addEventListener(PAGE_SYNC_EVENT, onSaved);
    return () => window.removeEventListener(PAGE_SYNC_EVENT, onSaved);
  }, [handlePageMutated, handleWorkspaceMutated]);

  const handleStartNewChat = useStableCallback((agentId?: string) => handleOpenBlankAi({ agentId, presentation: 'modal' }));
  const handleDockAskAi = useStableCallback((origin: RectLike) => handleOpenBlankAi({ presentation: 'modal', origin }));
  const handleDockCompose = useStableCallback(() => {
    if (activeTabRef.current === 'home') void handleCreatePage(null);
    else handleOpenBlankAi({ presentation: 'modal' });
  });
  const handleHomeCreatePage = useStableCallback((pid: string | null) => void handleCreatePage(pid));
  const handleHomeToggleFavorite = useStableCallback((p: Page) => void handleToggleFavorite(p));
  const handleHomeMovePage = useStableCallback((pid: string, parent: string | null) => void handleMovePage(pid, parent));
  const handleHomeTrashPage = useStableCallback((pid: string) => void handleTrashPage(pid));
  const handleChatsRename = useStableCallback((tid: string, title: string) => void handleRenameThread(tid, title));
  const handleChatsTogglePin = useStableCallback((t: ChatThread) => void handleTogglePinThread(t));
  const handleChatsDelete = useStableCallback((tid: string) => void handleDeleteThread(tid));

  const pages = data?.pages || [];
  useEffect(() => {
    setRegisteredPages(data?.pages || []);
  }, [data?.pages]);
  const trashedPages = data?.trashedPages || [];
  const threads = data?.threads || [];
  const recent = data?.recent || [];
  const agents = data?.agents || [];
  const providers = data?.providers || [];
  const defaultModelRef = data?.defaultModelRef || '';

  const topEntry = stack[stack.length - 1] || null;
  const activePageId = topEntry?.route.kind === 'page' ? topEntry.route.pageId : null;
  const activeThreadId = topEntry?.route.kind === 'chat' ? topEntry.route.threadId : null;

  // Wide desktop: page AI opens as a side panel next to the page (like Notion), so edits are visible live.
  const openPageAi = useStableCallback(
    (pageObj: PageWithBlocks, selection?: { blockId: string; text: string }, origin?: RectLike) => {
      const scope: ContextScope = {
        mode: 'page',
        pageIds: [pageObj.id],
        selection: selection ? { pageId: pageObj.id, blockId: selection.blockId, text: selection.text } : undefined,
      };
      if (isDesktopRef.current && isWide) {
        const openSide = () => {
          setSideAi({ scope, agentId: dataRef.current?.agents[0]?.id || 'agent-personal', threadId: null, key: Date.now() });
        };
        if (resolvedAiChatPanel) {
          try {
            flushSync(openSide);
            return;
          } catch {
            // Fall through to async update.
          }
        }
        openSide();
        return;
      }
      handleOpenBlankAi({ scope, origin });
    }
  );

  // ---------------------------------------------------------------------------------------------
  // Layer wiring: each layer's coverage drives parallax / dimming of the layer right below it.
  // ---------------------------------------------------------------------------------------------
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
  // Rendering
  // ---------------------------------------------------------------------------------------------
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
        handleOpenThread(action.threadId);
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
        } catch { notify('无法导出指定页面。'); }
      }
    };
    const dispatch = (event: Event) => void runAction(event);
    window.addEventListener('mynotion:client-action', dispatch);
    return () => window.removeEventListener('mynotion:client-action', dispatch);
  }, [handleOpenPage, handleOpenThread, handleOpenSearch, handleOpenSettings, notify]);

  const renderSideAi = () => {
    if (!sideAi) return null;
    const ActiveAiChatPanel = resolvedAiChatPanel ?? AiChatPanel;
    return (
      <aside className="w-[420px] shrink-0 h-full flex flex-col border-l border-black/[0.07] dark:border-white/[0.07]">
        <ErrorBoundary key={`side-err-${sideAi.key}`} fallbackTitle="侧边 AI 视图出现异常" onReset={() => setSideAi(null)}>
          <Suspense fallback={screenFallback}>
            <ActiveAiChatPanel
              key={`side-${sideAi.key}`}
              threadId={sideAi.threadId}
              initialScope={sideAi.scope}
              initialAgentId={sideAi.agentId}
              defaultModelRef={defaultModelRef}
              pages={pages}
              agents={agents}
              providers={providers}
              compact
              focusRequestKey={sideAi.key}
              onClose={() => setSideAi(null)}
              onOpenHistory={() => handleSelectTab('chats')}
              onOpenPage={handleOpenPage}
              onNewChat={() => setSideAi((prev) => (prev ? { ...prev, threadId: null, key: Date.now() } : prev))}
              onThreadChanged={(newTid) => setSideAi((prev) => (prev ? { ...prev, threadId: newTid } : prev))}
              onWorkspaceMutated={handleWorkspaceMutated}
              onOpenSettings={handleOpenSettings}
              aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
              onChangeAiAvatar={(avatar) => void handleChangeAiAvatar(avatar)}
              onNotify={notify}
            />
          </Suspense>
        </ErrorBoundary>
      </aside>
    );
  };

  const renderRoute = (entry: NavEntry | null, modalPullHandlers?: ModalPullHandlers) => {
    const route = entry?.route;
    if (route?.kind === 'page') {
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
          onCreateSubpage={handleHomeCreatePage}
          onPageMutated={handlePageMutated}
          onTrashPage={handleHomeTrashPage}
          onNotify={notify}
        />
      );
    }

    if (route?.kind === 'chat' && entry) {
      const isModal = !isDesktop && entry.presentation === 'modal';
      const ActiveAiChatPanel = resolvedAiChatPanel ?? AiChatPanel;
      return (
        <ActiveAiChatPanel
          key={isDesktop ? 'ai-chat-panel' : `ai-chat-${entry.key}`}
          threadId={route.threadId}
          initialScope={route.scope}
          initialAgentId={route.agentId}
          defaultModelRef={defaultModelRef}
          pages={pages}
          agents={agents}
          providers={providers}
          isModal={isModal}
          modalPullHandlers={isModal ? modalPullHandlers : undefined}
          focusRequestKey={entry.key}
          onClose={handleCloseOverlay}
          onOpenHistory={handleOpenHistory}
          onOpenPage={handleOpenPage}
          onNewChat={() => updateEntryRoute(entry.key, (r) => (r.kind === 'chat' ? { ...r, threadId: null } : r))}
          onThreadChanged={(newTid) =>
            updateEntryRoute(entry.key, (r) => (r.kind === 'chat' && r.threadId !== newTid ? { ...r, threadId: newTid } : r))
          }
          onWorkspaceMutated={handleWorkspaceMutated}
          onOpenSettings={handleOpenSettings}
          aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
          onChangeAiAvatar={(avatar) => void handleChangeAiAvatar(avatar)}
          onNotify={notify}
        />
      );
    }

    if (route?.kind === 'search') {
      return (
        <SearchView
          initialQuery={searchQuery.current}
          recent={recent}
          pages={pages}
          threads={threads}
          onQueryChange={setSearchQuery}
          onClose={handleCloseOverlay}
          onOpenPage={handleOpenPage}
          onOpenThread={handleOpenThread}
        />
      );
    }

    if (route?.kind === 'settings') {
      return (
        <SettingsView
          theme={data?.theme || 'dark'}
          aiAvatar={normalizeAiAvatarId(data?.aiAvatar)}
          defaultModelRef={defaultModelRef}
          fastModelRef={data?.fastModelRef || ''}
          onChangeFastModel={handleChangeFastModel}
          providers={providers}
          trashedPages={trashedPages}
          onClose={() => { setOpenTrashOnSettings(false); handleCloseOverlay(); }}
          openTrash={openTrashOnSettings}
          onTrashHandled={() => setOpenTrashOnSettings(false)}
          onLogout={async () => {
            // Upload pending edits while the session is still valid; whatever cannot be sent stays on the device.
            await Promise.race([replayOfflineQueue().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 4000))]);
            await api.logout();
            await endSession();
          }}
          onProvidersChanged={(providers) => setData((previous) => previous && { ...previous, providers })}
          onChangeTheme={(t) => void handleChangeTheme(t)}
          onChangeAiAvatar={(avatar) => void handleChangeAiAvatar(avatar)}
          onChangeDefaultModel={(m) => void handleChangeDefaultModel(m)}
          onRestorePage={(pid) => void handleRestorePage(pid)}
          onPermanentDeletePage={(pid) => void handlePermanentDeletePage(pid)}
          onImportCommitted={handleWorkspaceMutated}
          onNotify={notify}
        />
      );
    }

    // Desktop default right pane: show a page right away so wide screens are immediately productive.
    const fallbackPage = pages.find((p) => p.id === 'page-4000-weeks') || pages[0] || null;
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
          onCreateSubpage={handleHomeCreatePage}
          onPageMutated={handlePageMutated}
          onTrashPage={handleHomeTrashPage}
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
          className="absolute left-1/2 -translate-x-1/2 z-[1100] max-w-[calc(100%_-_28px)] px-4 py-2 rounded-2xl bg-[#272725] dark:bg-[#373735] text-white dark:text-[#EBEBEB] text-[14px] shadow-lg border border-white/10 break-words flex items-center gap-3"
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
              className="-my-1 -mr-1.5 px-2 py-1 rounded-full font-medium text-[#7CB8F2] active:bg-white/10"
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
            try { localStorage.setItem('mynotion-cache-session', 'active'); } catch { /* storage unavailable */ }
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
  const desktopBoundaryKey = topEntry ? `${topEntry.route.kind}-${topEntry.key}` : 'desktop-default';

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary fallbackTitle="工作区暂时遇到异常" onReset={() => void refreshBootstrap()}>
        <div
          className="relative w-full flex overflow-hidden bg-[var(--surface-home)] text-[#191919] dark:text-[#EBEBEB]"
          style={{ height: '100%' }}
        >
          {/* Home shell: full screen on iPhone (parallaxes under push / recedes under modal), 390px rail on desktop */}
          <motion.div
            inert={baseCovered}
            style={!isDesktop ? { x: baseX, scale: baseScale } : undefined}
            className={`notion-home-surface relative w-full md:w-[390px] lg:w-[410px] shrink-0 h-full flex flex-col overflow-hidden origin-top md:border-r md:border-black/[0.07] dark:md:border-white/[0.07] ${
              !isDesktop && (stack.length > 0 || exiting.length > 0) ? 'will-change-transform' : ''
            }`}
          >
            <TopCapsuleNav
              activeTab={activeTab}
              progress={tabProgress}
              userInitial={data?.user.initial || 'L'}
              onSelectTab={handleSelectTab}
              onOpenSettings={handleOpenSettings}
              onScrubStart={handleTabScrubStart}
              onScrubProgress={handleTabScrubProgress}
              onScrubEnd={handleTabScrubEnd}
            />

            {/* Swipe left/right between Home & Chats (Video 00:03-00:05, 01:53-01:54) */}
            <div ref={pagerRef} className="notion-tab-pager relative flex-1 min-h-0">
              <div className="notion-tab-pane" aria-hidden={activeTab !== 'home'}>
                <HomeView
                  runningThreadIds={runningThreadIds}
                  pages={pages}
                  recent={recent}
                  activePageId={isDesktop ? activePageId : null}
                  isBootstrapping={!data}
                  onOpenPage={handleOpenPage}
                  onOpenThread={handleOpenThread}
                  onCreatePage={handleHomeCreatePage}
                  onToggleFavorite={handleHomeToggleFavorite}
                  onMovePage={handleHomeMovePage}
                  onTrashPage={handleHomeTrashPage}
                  onOpenTrash={handleOpenTrash}
                  onNotify={notify}
                />
              </div>

              <div className="notion-tab-pane" aria-hidden={activeTab !== 'chats'}>
                <ChatsView
                  threads={threads}
                  agents={agents}
                  activeThreadId={isDesktop ? activeThreadId : null}
                  onOpenThread={handleOpenThread}
                  onStartNewChat={handleStartNewChat}
                  onOpenLinkedPage={handleOpenPage}
                  onRenameThread={handleChatsRename}
                  onTogglePinThread={handleChatsTogglePin}
                  onDeleteThread={handleChatsDelete}
                  onSaveAgent={handleSaveAgent}
                  onDeleteAgent={handleDeleteAgent}
                />
              </div>
            </div>

            <FloatingDock
              composeLabel={activeTab === 'home' ? '新建页面' : '新建对话'}
              onSearch={handleOpenSearch}
              onAskAi={handleDockAskAi}
              onAskAiIntent={warmChatPanel}
              onCompose={handleDockCompose}
            />

            {!isDesktop && (
              <motion.div
                aria-hidden="true"
                style={{ opacity: baseScrimOpacity }}
                className="pointer-events-none absolute inset-0 z-35 bg-black"
              />
            )}
          </motion.div>

          {isDesktop && (
            <div className="flex flex-1 min-w-0 h-full bg-[#FFFFFF] dark:bg-[#191919]">
              <div className="flex flex-1 min-w-0 h-full flex-col">
                <ErrorBoundary key={desktopBoundaryKey} fallbackTitle="详情视图出现异常" onReset={handleCloseOverlay}>
                  <Suspense fallback={screenFallback}>{renderRoute(topEntry)}</Suspense>
                </ErrorBoundary>
              </div>
              {isWide && topEntry?.route.kind !== 'chat' && renderSideAi()}
            </div>
          )}

          {/* iPhone navigation stack: push screens with edge swipe-back, AI as a zoom card */}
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
                  {(modalPullHandlers) => (
                    <ErrorBoundary fallbackTitle="页面视图出现异常" onReset={handleCloseOverlay}>
                      <Suspense fallback={screenFallback}>{renderRoute(entry, modalPullHandlers)}</Suspense>
                    </ErrorBoundary>
                  )}
                </MobileOverlayShell>
              );
            })}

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
