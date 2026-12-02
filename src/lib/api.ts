import type {
  AgentRunEvent,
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
  init?: RequestInit & { timeoutMs?: number }
): Promise<T> {
  const { timeoutMs = 15000, signal: externalSignal, ...rest } = init || {};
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
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.authRequired) {
      window.dispatchEvent(new CustomEvent('mynotion:auth-required'));
      throw new ApiError('需要访问码', 401);
    }
    if (res.status === 409 && data.currentPage) {
      throw new ApiConflictError(data.error || '版本冲突', data.currentPage as PageWithBlocks);
    }
    if (!res.ok) {
      throw new ApiError(data.error || `请求失败 (${res.status})`, res.status);
    }
    return data as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      if (externalSignal?.aborted) throw err;
      throw new Error('网络请求超时，请检查连接后重试');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export const api = {
  authStatus: () => requestJson<{ required: boolean; authenticated: boolean }>('/api/auth/status'),

  login: (code: string) =>
    requestJson<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  getBootstrap: () => requestJson<BootstrapPayload>('/api/bootstrap'),

  updateSettings: (patch: { theme?: ThemePreference; defaultModelRef?: string; fastModelRef?: string }) =>
    requestJson<{ theme: ThemePreference; defaultModelRef: string; fastModelRef: string }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  touchRecent: (kind: 'page' | 'thread', targetId: string) =>
    requestJson<{ recent: RecentItem[] }>('/api/recent', {
      method: 'POST',
      body: JSON.stringify({ kind, targetId }),
    }),

  // Pages
  getPage: (pageId: string) => requestJson<PageWithBlocks>(`/api/pages/${encodeURIComponent(pageId)}`),

  createPage: (payload: {
    parentId?: string | null;
    title?: string;
    icon?: string | null;
    coverKey?: string | null;
    opId?: string;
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
    requestJson<{ page: PageWithBlocks; deduplicated: boolean; previousRevision: number }>(
      `/api/pages/${encodeURIComponent(pageId)}/ops`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getPageRevisions: (pageId: string) =>
    requestJson<{ revisions: PageRevision[] }>(`/api/pages/${encodeURIComponent(pageId)}/revisions`),

  restorePageRevision: (pageId: string, revision: number) =>
    requestJson<PageWithBlocks>(`/api/pages/${encodeURIComponent(pageId)}/restore-revision`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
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
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'agentId' | 'scope' | 'pinned' | 'draft'>>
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
    }),

  saveAgent: (agent: {
    id?: string;
    name: string;
    icon: string;
    description: string;
    instructions: string;
    defaultScope: 'workspace' | 'page';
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
    threadId?: string | null;
    prompt: string;
    modelRef: string;
    agentId: string;
    scope: ContextScope;
    attachments?: MessageAttachment[];
  }) =>
    requestJson<{ runId: string; threadId: string; userMessageId: string; assistantMessageId: string }>(
      '/api/ai/runs',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  cancelAiRun: (runId: string) =>
    requestJson<{ ok: boolean }>(`/api/ai/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),

  confirmToolAction: (payload: {
    messageId: string;
    opId: string;
    approve: boolean;
    toolName: string;
    args: Record<string, unknown>;
  }) =>
    requestJson<{ receipt: ToolReceipt; pages?: Page[]; trashedPages?: Page[] }>('/api/ai/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  inlineAiEdit: (payload: {
    modelRef?: string;
    selectedText: string;
    instruction: string;
    pageTitle: string;
  }) =>
    requestJson<{ previewText: string }>('/api/ai/inline', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  testProvider: (providerId: string) =>
    requestJson<{
      ok: boolean;
      protocol: ProviderProtocol;
      latencyMs: number;
      message: string;
      detectedModels?: string[];
    }>('/api/providers/test', {
      method: 'POST',
      body: JSON.stringify({ providerId }),
    }),

  uploadAttachment: (payload: { fileName: string; mimeType: string; base64Data: string }) =>
    requestJson<AttachmentRecord>('/api/attachments', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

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
  let lastSeq = initialAfterSeq;
  let retries = 0;
  const maxRetries = 3;
  let es: EventSource | null = null;
  let retryTimer: number | null = null;

  const connect = () => {
    if (finished) return;
    const url = `/api/ai/runs/${encodeURIComponent(runId)}/events?afterSeq=${lastSeq}`;
    es = new EventSource(url);

    es.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data) as AgentRunEvent;
        if (parsed.seq <= lastSeq) return; // strictly deduplicate on reconnect
        lastSeq = parsed.seq;
        retries = 0;
        onEvent(parsed);
        if (parsed.type === 'finish' || parsed.type === 'error') {
          finished = true;
          es?.close();
        }
      } catch {
        // ignore malformed SSE data
      }
    };

    es.onerror = () => {
      if (finished) return;
      es?.close();
      es = null;
      if (retries < maxRetries) {
        const delayMs = 400 * Math.pow(2, retries);
        retries += 1;
        retryTimer = window.setTimeout(connect, delayMs);
      } else {
        finished = true;
        onError?.(new Error('流式连接中断，已保留接收内容，可点击继续或重试'));
      }
    };
  };

  connect();

  return () => {
    finished = true;
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    es?.close();
  };
}
