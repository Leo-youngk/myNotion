import type {
  ChatMessage,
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
  OutputStyle,
  Page,
  PageRevision,
  PageWithBlocks,
  PersonalAgent,
  ProviderProtocol,
  RecentItem,
  RulePreset,
  RuleWritePolicy,
  SearchResultItem,
  StyleWriteMode,
  ThemePreference,
  ToolReceipt,
  WebSearchMode,
  WebSearchProviderId,
  WebSearchSettingsSummary,
  WorkspaceProject,
} from '../types/workspace';
import { PAGE_ICON_FORMAT_HEADER, PAGE_ICON_FORMAT } from './pageSymbols';
import { generateUuid } from './uuid';
import { uploadBackup, type BackupPart } from './backupStream';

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
  init?: RequestInit & { timeoutMs?: number; notModified?: T; onEtag?: (etag: string | null) => void; maxAttempts?: number }
): Promise<T> {
  const { timeoutMs = 15000, signal: externalSignal, notModified, onEtag, maxAttempts: customAttempts, ...rest } = init || {};
  const method = (rest.method || 'GET').toUpperCase();
  const maxAttempts = customAttempts ?? (method === 'GET' ? 2 : 1);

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
          [PAGE_ICON_FORMAT_HEADER]: PAGE_ICON_FORMAT,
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
  logoutEverywhere: () => requestJson<{ ok: boolean }>('/api/auth/logout-all', { method: 'POST' }),
  getWorkspaceEvents: (after: number) => requestJson<{ cursor: number; reset: boolean; workspaceEpoch?: string; events: import('../types/workspace').WorkspaceEvent[] }>('/api/workspace/events?after=' + after),
  getBootstrap: () => requestJson<BootstrapPayload>('/api/bootstrap'),

  updateSettings: (patch: { theme?: ThemePreference; defaultModelRef?: string; fastModelRef?: string; aiAvatar?: AiAvatarId; globalRules?: string }) =>
    requestJson<{ theme: ThemePreference; defaultModelRef: string; fastModelRef: string; aiAvatar: AiAvatarId; globalRules: string }>('/api/settings', {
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
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'reasoningEffort' | 'agentId' | 'scope' | 'pinned' | 'draft' | 'projectId' | 'styleId' | 'activePresetId' | 'linkedPageId' | 'webSearchMode'>>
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

  // Projects, Rule Presets & Output Styles
  saveProject: (project: {
    id?: string;
    name: string;
    icon?: string;
    description?: string;
    instructions?: string;
    knowledgePageIds?: string[];
    defaultParentPageId?: string | null;
    defaultStyleId?: string | null;
    defaultAgentId?: string | null;
    defaultModelRef?: string | null;
    defaultWebSearchMode?: WebSearchMode | null;
    pinned?: boolean;
  }) =>
    requestJson<{ project: WorkspaceProject; projects: WorkspaceProject[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(project),
    }),

  createProjectKnowledgePage: (projectId: string, opId: string) =>
    requestJson<PageWithBlocks>(`/api/projects/${encodeURIComponent(projectId)}/knowledge`, {
      method: 'POST',
      body: JSON.stringify({ opId }),
      maxAttempts: 2,
    }),

  setProjectKnowledgePage: (projectId: string, pageId: string, selected: boolean) =>
    requestJson<{ project: WorkspaceProject }>(`/api/projects/${encodeURIComponent(projectId)}/knowledge`, {
      method: 'PUT',
      body: JSON.stringify({ pageId, selected }),
    }),

  deleteProject: (projectId: string) =>
    requestJson<{ ok: boolean; projects: WorkspaceProject[] }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    }),

  draftProjectInstructions: (payload: { name?: string; description?: string; currentInstructions?: string }) =>
    requestJson<{ instructions: string }>('/api/ai/draft-instructions', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30_000,
    }),

  saveRulePreset: (preset: {
    id?: string;
    name: string;
    icon?: string;
    description?: string;
    triggerHint?: string;
    promptInstruction: string;
    structureOutline?: string[];
    titleTemplate?: string;
    targetParentPageId?: string | null;
    targetPageId?: string | null;
    writePolicy: RuleWritePolicy;
    showInQuickActions?: boolean;
    projectId?: string | null;
  }) =>
    requestJson<{ preset: RulePreset; rulePresets: RulePreset[] }>('/api/presets', {
      method: 'POST',
      body: JSON.stringify(preset),
    }),

  deleteRulePreset: (presetId: string) =>
    requestJson<{ ok: boolean; rulePresets: RulePreset[] }>(`/api/presets/${encodeURIComponent(presetId)}`, {
      method: 'DELETE',
    }),

  saveOutputStyle: (style: {
    id?: string;
    name: string;
    description?: string;
    instructions: string;
    writeMode: StyleWriteMode;
  }) =>
    requestJson<{ style: OutputStyle; outputStyles: OutputStyle[] }>('/api/styles', {
      method: 'POST',
      body: JSON.stringify(style),
    }),

  deleteOutputStyle: (styleId: string) =>
    requestJson<{ ok: boolean; outputStyles: OutputStyle[] }>(`/api/styles/${encodeURIComponent(styleId)}`, {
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
    projectId?: string | null;
    styleId?: string | null;
    presetId?: string | null;
    webSearchMode?: WebSearchMode | null;
    attachments?: MessageAttachment[];
    /** Replace this assistant reply ("重新生成"): the server reuses its user message and hides the old reply. */
    regenerateOf?: string;
    /** 'choice' marks a tapped choice card; such runs always ask before destructive actions. */
    origin?: AiRunOrigin;
  }) => {
    const body = JSON.stringify(payload);
    return requestJson<{ runId: string; threadId: string; userMessageId: string; assistantMessageId: string }>(
      '/api/ai/runs',
      {
        method: 'POST',
        body,
        keepalive: body.length < 56_000,
        maxAttempts: 2,
      }
    );
  },

  getRun: (runId: string) =>
    requestJson<{ run: AiRunSnapshot }>(`/api/ai/runs/${encodeURIComponent(runId)}`, { timeoutMs: 8000 }),

  getThreadRun: (threadId: string) => requestJson<{ run: AiRunSnapshot | null }>('/api/threads/' + encodeURIComponent(threadId) + '/run'),

  cancelAiRun: (runId: string) =>
    requestJson<{ ok: boolean }>(`/api/ai/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),

  applyUiAction: (payload: { messageId: string; cardId: string; undo?: boolean; items?: { id: string; text: string; date?: string }[]; pageIds?: string[]; parentId?: string; revisions?: Record<string, number> }) => requestJson<{ receipt: ToolReceipt }>('/api/ai/ui-action', { method: 'POST', body: JSON.stringify(payload) }),

  getAiTelemetry: () =>
    requestJson<import('../types/workspace').AiTelemetrySummary>('/api/ai/telemetry'),

  resetAiTelemetry: () =>
    requestJson<import('../types/workspace').AiTelemetrySummary>('/api/ai/telemetry/reset', { method: 'POST' }),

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
    requestJson<{ receipt: ToolReceipt; message?: ChatMessage | null; pages?: Page[]; trashedPages?: Page[]; expired?: boolean }>('/api/ai/confirm', {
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

  getWebSearchSettings: () => requestJson<WebSearchSettingsSummary>('/api/web-search/settings'),

  saveWebSearchSettings: (payload: {
    provider?: WebSearchProviderId;
    apiKey?: string;
    defaultMode?: WebSearchMode;
    dailySearchBudget?: number;
    monthlyBudgetUsd?: number;
  }) =>
    requestJson<WebSearchSettingsSummary>('/api/web-search/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
      timeoutMs: 25_000,
    }),

  removeWebSearchKey: (provider?: WebSearchProviderId) =>
    requestJson<WebSearchSettingsSummary>(
      provider ? `/api/web-search/settings?provider=${encodeURIComponent(provider)}` : '/api/web-search/settings',
      { method: 'DELETE' },
    ),

  testWebSearch: (payload: { provider?: WebSearchProviderId; apiKey?: string } = {}) =>
    requestJson<{ ok: boolean; provider: WebSearchProviderId; latencyMs: number; message: string }>('/api/web-search/test', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30_000,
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

  youtubeReader: () => requestJson<{ configured: boolean }>('/api/youtube/reader'),
  importYoutubeTranscript: (payload: { videoIdOrUrl: string; lang?: string }, signal?: AbortSignal) =>
      requestJson<import('../types/workspace').YoutubeTranscriptImportResult>('/api/youtube/transcript', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal,
        timeoutMs: 150_000,
      }),

  restoreBackup: (file: Blob | string, progress?: (percent: number) => void) => uploadBackup(typeof file === 'string' ? new Blob([file]) : file, {
    start: () => requestJson<{ id: string }>('/api/restore-uploads', { method: 'POST' }).then((r) => r.id),
    put: (id: string, parts: BackupPart[]) => requestJson('/api/restore-uploads/' + id + '/parts', { method: 'POST', body: JSON.stringify({ parts }), maxAttempts: 2, timeoutMs: 30_000 }),
    commit: (id, count) => requestJson('/api/restore-uploads/' + id + '/commit', { method: 'POST', body: JSON.stringify({ count }), timeoutMs: 120_000, maxAttempts: 2 }),
    cancel: (id) => requestJson('/api/restore-uploads/' + id, { method: 'DELETE' }),
  }, progress),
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
  onError?: (err: Error) => void,
  onConnectionChange?: (state: 'connecting' | 'connected' | 'reconnecting' | 'paused') => void,
): () => void {
  let finished = false;
  let probing = false;
  let pausedForHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  let lastSeq = initialAfterSeq;
  let retries = 0;
  let es: EventSource | null = null;
  let retryTimer: number | null = null;
  let watchdogTimer: number | null = null;
  let lastActivityAt = Date.now();

  const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const clearTimers = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (watchdogTimer !== null) {
      window.clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const closeSocket = () => {
    if (es) {
      es.close();
      es = null;
    }
  };

  const scheduleRetry = (immediate = false) => {
    if (finished || retryTimer !== null || isHidden()) return;
    onConnectionChange?.('reconnecting');
    if (retries >= 3) onError?.(new Error('连接中断，正在重新订阅任务'));
    const delayMs = immediate ? 150 : Math.min(10_000, 350 * 2 ** retries);
    retries = Math.min(retries + 1, 6);
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      if (finished || isHidden()) return;
      connect();
    }, delayMs);
  };

  const emitSnapshotFromRun = (run: AiRunSnapshot) => {
    const seq = Math.max(lastSeq, run.seq || 0);
    lastSeq = seq;
    onEvent({
      type: 'snapshot',
      seq,
      runId: run.runId,
      threadId: run.threadId,
      messageId: run.assistantMessageId,
      timestamp: run.updatedAt || new Date().toISOString(),
      state: run.state,
      run,
      error: run.error,
    });
  };

  const probeAndRecover = (connectImmediatelyOnActive = false) => {
    if (finished || probing || isHidden()) return;
    probing = true;
    void api
      .getRun(runId)
      .then(({ run }) => {
        probing = false;
        if (finished) return;
        retries = 0;
        lastActivityAt = Date.now();
        if (run.state !== 'queued' && run.state !== 'running') {
          finished = true;
          clearTimers();
          closeSocket();
          emitSnapshotFromRun(run);
          return;
        }
        // Deliver latest server progress immediately upon foreground resume before SSE handshakes.
        emitSnapshotFromRun(run);
        if (isHidden()) {
          pausedForHidden = true;
          return;
        }
        if (connectImmediatelyOnActive) {
          connect();
        } else {
          scheduleRetry();
        }
      })
      .catch((err: unknown) => {
        probing = false;
        if (finished || isHidden()) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          finished = true;
          clearTimers();
          closeSocket();
          onError?.(err);
          return;
        }
        scheduleRetry();
      });
  };

  const connect = () => {
    if (finished || isHidden()) return;
    onConnectionChange?.(retries > 0 ? 'reconnecting' : 'connecting');
    closeSocket();
    lastActivityAt = Date.now();
    const url = `/api/ai/runs/${encodeURIComponent(runId)}/events?afterSeq=${lastSeq}&iconFormat=${PAGE_ICON_FORMAT}`;
    const socket = new EventSource(url);
    es = socket;

    socket.onopen = () => {
      if (es !== socket || finished) return;
      lastActivityAt = Date.now();
      retries = 0;
      onConnectionChange?.('connected');
    };

    socket.addEventListener('ping', () => {
      if (es !== socket || finished) return;
      lastActivityAt = Date.now();
    });

    socket.onmessage = (evt) => {
      if (es !== socket || finished) return;
      lastActivityAt = Date.now();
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
        clearTimers();
        closeSocket();
      }
      onEvent(parsed);
    };

    socket.onerror = () => {
      if (es !== socket || finished) return;
      closeSocket();
      onConnectionChange?.(isHidden() ? 'paused' : 'reconnecting');
      if (isHidden()) {
        // App went to background: iOS/mobile browsers suspend sockets; wait silently until visible.
        pausedForHidden = true;
        return;
      }
      probeAndRecover(false);
    };
  };

  const syncAndReconnect = () => {
    if (finished || isHidden()) return;
    pausedForHidden = false;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    retries = 0;
    closeSocket();
    probeAndRecover(true);
  };

  const onVisibility = () => {
    if (finished) return;
    if (isHidden()) {
      pausedForHidden = true;
      onConnectionChange?.('paused');
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      closeSocket();
      return;
    }
    // Always re-sync and open a fresh EventSource on every return from background (even brief app switches).
    syncAndReconnect();
  };

  const onPageShow = () => {
    if (finished || isHidden()) return;
    syncAndReconnect();
  };

  const onFocus = () => {
    if (finished || isHidden()) return;
    if (pausedForHidden || !es || es.readyState !== EventSource.OPEN || Date.now() - lastActivityAt > 20_000) {
      syncAndReconnect();
    }
  };

  const onOnline = () => {
    if (!finished && !isHidden() && (!es || es.readyState !== EventSource.OPEN)) {
      syncAndReconnect();
    }
  };

  // Detect half-open silent sockets on mobile networks (server pings every 12 s).
  watchdogTimer = window.setInterval(() => {
    if (finished || isHidden() || probing) return;
    if (!es || es.readyState === EventSource.CLOSED) {
      if (retryTimer === null) syncAndReconnect();
      return;
    }
    if (Date.now() - lastActivityAt > 30_000) {
      syncAndReconnect();
    }
  }, 10_000);

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onOnline);
  if (!isHidden()) {
    connect();
  }

  return () => {
    finished = true;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('online', onOnline);
    clearTimers();
    closeSocket();
  };
}
