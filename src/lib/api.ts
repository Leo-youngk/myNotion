import type {
  AgentCapabilityProfile,
  AgentRunEvent,
  AiAvatarId,
  ReasoningEffort,
  AiRunOrigin,
  AiRunSnapshot,
  AttachmentRecord,
  BlockOperation,
  BootstrapPayload,
  ChatThread,
  ChatThreadWithMessages,
  ContextScope,
  ImportPreviewItem,
  MessageAttachment,
  Page,
  PageRevision,
  PageWithBlocks,
  PersonalAgent,
  ProviderProtocol,
  RecentItem,
  SearchResultItem,
  ThemePreference,
  ToolReceipt,
} from '../types/workspace';
import { generateUuid } from './uuid';

/** Result of the live check that runs when a provider key is saved. */
export interface ProviderSaveTest {
  ok: boolean;
  latencyMs: number;
  message: string;
  modelRef?: string;
}

export class ApiConflictError extends Error {
  currentPage: PageWithBlocks;
  constructor(message: string, currentPage: PageWithBlocks) {
    super(message);
    this.name = 'ApiConflictError';
    this.currentPage = currentPage;
  }
}

/** Non-2xx HTTP response. `status` lets callers tell permanent failures (404) from transient ones. */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestJson<T>(
  url: string,
  init?: RequestInit & { timeoutMs?: number; notModified?: T; onEtag?: (etag: string | null) => void }
): Promise<T> {
  const { timeoutMs = 15000, signal: externalSignal, notModified, onEtag, ...rest } = init || {};
  const method = (rest.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 2 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        window.clearTimeout(timer);
        throw new DOMException('Aborted', 'AbortError');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const res = await fetch(url, {
        ...rest,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(rest.headers || {}),
        },
      });
      if (res.status === 304 && notModified !== undefined) {
        onEtag?.(res.headers.get('ETag'));
        return notModified;
      }
      const data = await res.json().catch(() => ({}));
      if ((res.status === 401 || res.status === 503) && data.authRequired) {
        window.dispatchEvent(new CustomEvent('mynotion:auth-required'));
        throw new ApiError('需要访问码', 401);
      }
      if (res.status === 409 && data.currentPage) {
        throw new ApiConflictError(data.error || '版本冲突', data.currentPage as PageWithBlocks);
      }
      if (!res.ok) {
        const retryableStatus = res.status === 502 || res.status === 503 || res.status === 504;
        if (retryableStatus && attempt + 1 < maxAttempts && !externalSignal?.aborted) {
          await new Promise((r) => window.setTimeout(r, 240));
          continue;
        }
        throw new ApiError(data.error || `请求失败 (${res.status})`, res.status);
      }
      onEtag?.(res.headers.get('ETag'));
      return data as T;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (externalSignal?.aborted) throw err;
        if (attempt + 1 < maxAttempts) {
          await new Promise((r) => window.setTimeout(r, 240));
          continue;
        }
        throw new Error('网络请求超时，请检查连接后重试');
      }
      const isTransientNetwork = err instanceof TypeError && attempt + 1 < maxAttempts && !externalSignal?.aborted;
      if (isTransientNetwork) {
        await new Promise((r) => window.setTimeout(r, 240));
        continue;
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
  throw new Error('网络请求失败，请稍后重试');
}

export const api = {
  authStatus: () => requestJson<{ required: boolean; authenticated: boolean }>('/api/auth/status'),

  login: (code: string) =>
    requestJson<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  logout: () => requestJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  getWorkspaceEvents: (after: number) => requestJson<{ cursor: number; reset: boolean; events: import('../types/workspace').WorkspaceEvent[] }>('/api/workspace/events?after=' + after),
  getBootstrap: () => requestJson<BootstrapPayload>('/api/bootstrap'),

  updateSettings: (patch: { theme?: ThemePreference; defaultModelRef?: string; fastModelRef?: string; aiAvatar?: AiAvatarId }) =>
    requestJson<{ theme: ThemePreference; defaultModelRef: string; fastModelRef: string; aiAvatar: AiAvatarId }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  touchRecent: (kind: 'page' | 'thread', targetId: string) =>
    requestJson<{ recent: RecentItem[] }>('/api/recent', {
      method: 'POST',
      body: JSON.stringify({ kind, targetId }),
    }),

  // Pages
  getPage: (pageId: string, validation?: { etag: string; page: PageWithBlocks }, onEtag?: (etag: string | null) => void) =>
    requestJson<PageWithBlocks>(`/api/pages/${encodeURIComponent(pageId)}`, {
      ...(validation ? { headers: { 'If-None-Match': validation.etag }, notModified: validation.page } : {}), onEtag,
    }),

  createPage: (payload: {
    parentId?: string | null;
    title?: string;
    icon?: string | null;
    coverKey?: string | null;
    opId?: string;
    blocks?: import('../types/workspace').BlockInput[];
  }) =>
    requestJson<PageWithBlocks>('/api/pages', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updatePageMeta: (
    pageId: string,
    patch: {
      title?: string;
      icon?: string | null;
      coverKey?: string | null;
      parentId?: string | null;
      favorite?: boolean;
      baseRevision?: number;
    }
  ) =>
    requestJson<PageWithBlocks>(`/api/pages/${encodeURIComponent(pageId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  applyPageOps: (
    pageId: string,
    payload: {
      baseRevision?: number;
      operations: BlockOperation[];
      title?: string;
      opId?: string;
      summary?: string;
    }
  ) =>
    requestJson<{ page: PageWithBlocks; deduplicated: boolean; previousRevision: number; appliedRevision: number }>(
      `/api/pages/${encodeURIComponent(pageId)}/ops`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getPageRevisions: (pageId: string) =>
    requestJson<{ revisions: PageRevision[] }>(`/api/pages/${encodeURIComponent(pageId)}/revisions`),

  restorePageRevision: (pageId: string, revision: number, baseRevision?: number) =>
    requestJson<PageWithBlocks>(`/api/pages/${encodeURIComponent(pageId)}/restore-revision`, {
      method: 'POST',
      body: JSON.stringify({ revision, baseRevision }),
    }),

  trashPage: (pageId: string) =>
    requestJson<{ page: Page; pages: Page[]; trashedPages: Page[] }>(
      `/api/pages/${encodeURIComponent(pageId)}/trash`,
      { method: 'POST' }
    ),

  restorePage: (pageId: string) =>
    requestJson<{ page: Page; pages: Page[]; trashedPages: Page[] }>(
      `/api/pages/${encodeURIComponent(pageId)}/restore`,
      { method: 'POST' }
    ),

  permanentlyDeletePage: (pageId: string) =>
    requestJson<{ ok: boolean; trashedPages: Page[] }>(
      `/api/pages/${encodeURIComponent(pageId)}`,
      { method: 'DELETE' }
    ),

  // Search
  search: (q: string, kind: 'all' | 'page' | 'thread' = 'all', signal?: AbortSignal) =>
    requestJson<{ titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] }>(
      `/api/search?q=${encodeURIComponent(q)}&kind=${encodeURIComponent(kind)}`,
      { signal }
    ),

  // Threads & Agents
  getThread: (threadId: string) =>
    requestJson<ChatThreadWithMessages>(`/api/threads/${encodeURIComponent(threadId)}`),

  updateThread: (
    threadId: string,
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'reasoningEffort' | 'agentId' | 'scope' | 'pinned' | 'draft'>>
  ) =>
    requestJson<ChatThread>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteThread: (threadId: string) =>
    requestJson<{ ok: boolean; threads: ChatThread[] }>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: 'DELETE',
    }),

  compactThread: (threadId: string) =>
    requestJson<ChatThreadWithMessages>(`/api/threads/${encodeURIComponent(threadId)}/compact`, {
      method: 'POST',
      timeoutMs: 120_000,
    }),

  saveAgent: (agent: {
    id?: string;
    name: string;
    icon: string;
    description: string;
    instructions: string;
    defaultScope: 'workspace' | 'page';
    capabilityProfile?: AgentCapabilityProfile;
    enableYoutube?: boolean;
  }) =>
    requestJson<{ agent: PersonalAgent; agents: PersonalAgent[] }>('/api/agents', {
      method: 'POST',
      body: JSON.stringify(agent),
    }),

  deleteAgent: (agentId: string) =>
    requestJson<{ ok: boolean; agents: PersonalAgent[] }>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'DELETE',
    }),

  // AI Runs & SSE
  startAiRun: (payload: {
    requestId: string;
    continuationOf?: string;
    timeZone?: string;
    threadId?: string | null;
    prompt: string;
    modelRef: string;
    reasoningEffort?: ReasoningEffort;
    agentId: string;
    scope: ContextScope;
    attachments?: MessageAttachment[];
    /** Replace this assistant reply ("重新生成"): the server reuses its user message and hides the old reply. */
    regenerateOf?: string;
    /** 'choice' marks a tapped choice card; such runs always ask before destructive actions. */
    origin?: AiRunOrigin;
  }) =>
    requestJson<{ runId: string; threadId: string; userMessageId: string; assistantMessageId: string }>(
      '/api/ai/runs',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getRun: (runId: string) =>
    requestJson<{ run: AiRunSnapshot }>(`/api/ai/runs/${encodeURIComponent(runId)}`, { timeoutMs: 8000 }),

  getThreadRun: (threadId: string) => requestJson<{ run: AiRunSnapshot | null }>('/api/threads/' + encodeURIComponent(threadId) + '/run'),

  cancelAiRun: (runId: string) =>
    requestJson<{ ok: boolean }>(`/api/ai/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),

  applyUiAction: (payload: { messageId: string; cardId: string; undo?: boolean; items?: { id: string; text: string; date?: string }[]; pageIds?: string[]; parentId?: string; revisions?: Record<string, number> }) => requestJson<{ receipt: ToolReceipt }>('/api/ai/ui-action', { method: 'POST', body: JSON.stringify(payload) }),

  undoToolOperation: (operationId: string) => requestJson<{ receipt: ToolReceipt }>('/api/ai/operations/undo', {
    method: 'POST', body: JSON.stringify({ operationId, requestId: generateUuid() }),
  }),
  confirmToolAction: (payload: {
    messageId: string;
    opId: string;
    approve: boolean;
    toolName: string;
    args: Record<string, unknown>;
  }) =>
    requestJson<{ receipt: ToolReceipt; pages?: Page[]; trashedPages?: Page[]; expired?: boolean }>('/api/ai/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /**
   * Saving a key also runs a quick live check; `test` is present only when a check ran
   * (e.g. { ok: true, latencyMs: 812, message: '已连接' } or { ok: false, message: 'Key 无效或没有权限' }).
   */
  saveProvider: (id: string, payload: Record<string, unknown>) =>
    requestJson<{ providers: import('../types/workspace').ProviderMetadata[]; test?: ProviderSaveTest }>('/api/providers/' + encodeURIComponent(id), {
      method: 'PUT', body: JSON.stringify(payload), timeoutMs: 25_000,
    }),
  deleteProvider: (id: string) =>
    requestJson<{ providers: import('../types/workspace').ProviderMetadata[] }>('/api/providers/' + encodeURIComponent(id), {
      method: 'DELETE',
    }),
  discoverModels: (id: string) => requestJson<{ models: string[] }>('/api/providers/' + encodeURIComponent(id) + '/models', { timeoutMs: 25_000 }),
  testProvider: (providerId: string, modelRef?: string) =>
    requestJson<{
      ok: boolean;
      protocol: ProviderProtocol;
      latencyMs: number;
      message: string;
      detectedModels?: string[];
    }>('/api/providers/test', {
      method: 'POST',
      body: JSON.stringify({ providerId, modelRef }),
      timeoutMs: 60_000,
    }),

  getAttachmentStatus: (id: string) => requestJson<AttachmentRecord>('/api/attachments/' + encodeURIComponent(id) + '/status'),
  retryAttachment: (id: string) => requestJson<{ id: string }>('/api/attachments/' + encodeURIComponent(id) + '/retry', { method: 'POST' }),
  duplicatePage: (id: string) => requestJson<PageWithBlocks>('/api/pages/' + encodeURIComponent(id) + '/duplicate', { method: 'POST', body: '{}' }),
  emptyTrash: () => requestJson<{ deleted: string[] }>('/api/trash', { method: 'DELETE' }),
  uploadAttachment: (payload: { fileName: string; mimeType: string; base64Data: string }) =>
    requestJson<AttachmentRecord>('/api/attachments', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  searchYoutube: (q: string, limit = 8, signal?: AbortSignal) =>
    requestJson<{
      videos: import('../types/workspace').YoutubeVideoSummary[];
      elapsedMs: number;
      cached: boolean;
    }>(`/api/youtube/search?q=${encodeURIComponent(q)}&limit=${limit}`, { signal, timeoutMs: 15_000 }),

  importYoutubeTranscript: async (payload: { videoIdOrUrl: string; lang?: string }, signal?: AbortSignal) => {
    const run = () =>
      requestJson<import('../types/workspace').YoutubeTranscriptImportResult>('/api/youtube/transcript', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 25_000,
      });
    try {
      return await run();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof ApiError && (err.status === 429 || err.status === 502 || err.status === 503)) {
        await new Promise((r) => window.setTimeout(r, 180));
        if (signal?.aborted) throw err;
        return await run();
      }
      throw err;
    }
  },

  restoreBackup: (body: string) => requestJson<{ ok: boolean }>('/api/restore-backup', { method: 'POST', body, timeoutMs: 120_000 }),
  previewImport: (files: { name: string; content: string }[]) =>
    requestJson<{ items: ImportPreviewItem[] }>('/api/import/preview', {
      method: 'POST',
      body: JSON.stringify({ files }),
    }),

  commitImport: (items: ImportPreviewItem[], parentId: string | null = null) =>
    requestJson<{ created: Page[]; pages: Page[] }>('/api/import', {
      method: 'POST',
      body: JSON.stringify({ items, parentId }),
    }),
};

export function subscribeRunEvents(
  runId: string,
  initialAfterSeq: number,
  onEvent: (ev: AgentRunEvent) => void,
  onError?: (err: Error) => void
): () => void {
  let finished = false;
  let probing = false;
  let lastSeq = initialAfterSeq;
  let retries = 0;
  let es: EventSource | null = null;
  let retryTimer: number | null = null;

  const scheduleRetry = () => {
    if (finished || retryTimer !== null) return;
    if (retries === 0) onError?.(new Error('连接中断，正在重新订阅任务'));
    const delayMs = Math.min(15_000, 400 * 2 ** retries);
    retries = Math.min(retries + 1, 6);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      connect();
    }, delayMs);
  };

  const probeAndRecover = () => {
    if (finished || probing) return;
    probing = true;
    void api
      .getRun(runId)
      .then(({ run }) => {
        probing = false;
        if (finished) return;
        if (run.state !== 'queued' && run.state !== 'running') {
          finished = true;
          es?.close();
          es = null;
          onEvent({
            type: 'snapshot',
            seq: lastSeq + 1,
            runId: run.runId,
            threadId: run.threadId,
            timestamp: run.updatedAt || new Date().toISOString(),
            run,
          });
          return;
        }
        scheduleRetry();
      })
      .catch((err: unknown) => {
        probing = false;
        if (finished) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          finished = true;
          es?.close();
          es = null;
          onError?.(err);
          return;
        }
        scheduleRetry();
      });
  };

  const connect = () => {
    if (finished) return;
    const url = `/api/ai/runs/${encodeURIComponent(runId)}/events?afterSeq=${lastSeq}`;
    es = new EventSource(url);

    es.onmessage = (evt) => {
      if (finished) return;
      let parsed: AgentRunEvent;
      try {
        parsed = JSON.parse(evt.data) as AgentRunEvent;
      } catch {
        // ignore malformed SSE frame
        return;
      }
      if (parsed.type !== 'snapshot' && parsed.seq <= lastSeq) return; // strictly deduplicate on reconnect
      lastSeq = Math.max(lastSeq, parsed.seq);
      retries = 0;
      const isTerminal =
        parsed.type === 'finish' ||
        parsed.type === 'error' ||
        Boolean(parsed.run && parsed.run.state !== 'queued' && parsed.run.state !== 'running');
      if (isTerminal) {
        finished = true;
        es?.close();
        es = null;
      }
      onEvent(parsed);
    };

    es.onerror = () => {
      if (finished) return;
      es?.close();
      es = null;
      probeAndRecover();
    };
  };

  let hiddenAt: number | null = null;

  const reconnectNow = () => {
    if (finished) return;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    retries = 0;
    es?.close();
    es = null;
    connect();
  };

  const onVisibility = () => {
    if (finished) return;
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    const wasHiddenMs = hiddenAt !== null ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    // iOS Safari silently freezes EventSource sockets while backgrounded; reconnect promptly on resume.
    if (!es || es.readyState === EventSource.CLOSED || wasHiddenMs > 4000) {
      reconnectNow();
    }
  };

  const onOnline = () => {
    if (!finished && (!es || es.readyState !== EventSource.OPEN)) {
      reconnectNow();
    }
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  connect();

  return () => {
    finished = true;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onOnline);
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    es?.close();
    es = null;
  };
}
