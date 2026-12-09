/**
 * URL <-> navigation state. The base (depth 0) history entry encodes the primary view; overlays (page,
 * search, settings) are pushed entries above it. App writes URLs only through these helpers.
 */
export type MainView = 'chat' | 'chats' | 'projects' | 'project' | 'notes';

export type OverlayRoute =
  | { kind: 'page'; pageId: string }
  | { kind: 'search' }
  | { kind: 'settings' };


export function parseInitialPath(pathname: string): {
  mainView: MainView;
  threadId: string | null;
  projectId: string | null;
  pageId: string | null;
  overlay: OverlayRoute | null;
} {
  if (pathname === '/rules' || pathname === '/projects') {
    return { mainView: 'projects', threadId: null, projectId: null, pageId: null, overlay: null };
  }
  if (pathname === '/chats') return { mainView: 'chats', threadId: null, projectId: null, pageId: null, overlay: null };
  if (pathname === '/notes') return { mainView: 'notes', threadId: null, projectId: null, pageId: null, overlay: null };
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

/** The URL of the base (depth 0) history entry. Written in one place only: the base-URL effect in App. */
export function basePathFor(mainView: MainView, projectId: string | null, threadId: string | null): string {
  if (mainView === 'project' && projectId) return `/project/${encodeURIComponent(projectId)}`;
  if (mainView === 'projects') return '/projects';
  if (mainView === 'chats') return '/chats';
  if (mainView === 'notes') return '/notes';
  return threadId ? `/chat/${encodeURIComponent(threadId)}` : '/';
}

export function pathForRoute(route: OverlayRoute): string {
  switch (route.kind) {
    case 'page':
      return `/page/${encodeURIComponent(route.pageId)}`;
    case 'search':
      return '/search';
    case 'settings':
      return '/settings';
  }
}

export function sameRoute(a: OverlayRoute, b: OverlayRoute): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'page' && b.kind === 'page') return a.pageId === b.pageId;
  return true;
}

