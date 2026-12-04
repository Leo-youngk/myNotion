import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronLeft,
  Clock,
  Copy,
  FileInput,
  FileText,
  Layers,
  ListChecks,
  MoreHorizontal,
  Paperclip,
  Plus,
  RefreshCw,
  Smile,
  Sparkles,
  Square,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AiRunOrigin,
  AiRunSnapshot,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  ContextScope,
  MessageAttachment,
  ModelOption,
  Page,
  PersonalAgent,
  ProviderMetadata,
  ToolReceipt,
} from '../types/workspace';
import { api, subscribeRunEvents } from '../lib/api';
import { deviceTimeZone } from '../lib/aiStream';
import { offlineStore } from '../lib/offlineStore';
import { computeVisibleMessageWindow, mergeThreadMessages, threadCache } from '../lib/workspaceCache';
import { safeAgentIcon } from '../lib/agentIcon';
import { AgentAvatar, NotionComposeIcon, type NotionAiMood } from './NotionIcons';
import { DesktopAgentIconPicker } from './DesktopAgentIconPicker';
import { AiThinkingActivity } from './AiThinkingActivity';
import { StreamingMarkdown } from './Markdown';
import { INSERT_MARKDOWN_EVENT } from '../editor/pagesRegistry';
import { parseMarkdownToBlocks } from '../lib/workspaceLogic';
import { useStableCallback } from '../lib/hooks';
import { generateUuid } from '../lib/uuid';
import { ActionSheet } from './ActionSheet';
import type { ModalPullHandlers } from './MobileOverlayShell';
import { NotionGlassButton } from './liquid-glass';

const CompactedMessage = memo(function CompactedMessage({ msg }: { msg: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="p-3.5 rounded-2xl bg-[#F4F4F3] dark:bg-[#242422] border border-black/[0.06] dark:border-white/[0.07] text-[13.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[#787774] dark:text-[#ABA9A4]">{msg.content}</span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="shrink-0 text-[12.5px] text-[#2383E2] hover:underline"
        >
          {expanded ? '收起原始记录' : '展开原始记录'}
        </button>
      </div>
      {expanded && (
        <div className="mt-3 pt-3 border-t border-black/[0.06] dark:border-white/[0.07] space-y-2 text-[13px] text-[#787774] dark:text-[#ABA9A4]">
          {(msg.compactedMessages || []).map((old) => (
            <div key={old.id}>
              <span className="font-medium">{old.role === 'user' ? '我：' : 'AI：'}</span>
              <span className="whitespace-pre-wrap">{old.content}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const UserMessage = memo(function UserMessage({ msg }: { msg: ChatMessage }) {
  return (
    <div className="flex justify-end">
      <div className="notion-chat-text max-w-[82%] rounded-[18px] px-3.5 py-2 bg-[#F2F1EE] dark:bg-[#2B2B29] text-[#191919] dark:text-[#EBEBEB] whitespace-pre-wrap break-words">
        {msg.attachments && msg.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-1.5">
            {msg.attachments.map((att) => (
              <span key={att.id} className="inline-flex items-center gap-1 text-[12px] text-[#787774] dark:text-[#ABA9A4]">
                <Paperclip className="w-3 h-3" />
                {att.name}
              </span>
            ))}
          </div>
        )}
        {msg.content}
      </div>
    </div>
  );
});

interface AssistantMessageProps {
  msg: ChatMessage;
  activeToolName: string | null;
  elapsedMs?: number;
  thinkingElapsedMs?: number;
  hasBoundPages: boolean;
  canInsert: boolean;
  choicesInteractive: boolean;
  confirmationsExpired: boolean;
  showUsage: boolean;
  onOpenPage: (pageId: string) => void;
  onUndoReceipt: (receipt: ToolReceipt) => void;
  onConfirmTool: (messageId: string, receipt: ToolReceipt, approve: boolean) => Promise<void>;
  onSelectChoice: (reply: string) => Promise<boolean>;
  onCopy: (text: string) => void;
  /** Only the latest reply can be regenerated. */
  onRegenerate?: () => void;
  onContinue?: () => void;
  onInsert: (markdown: string) => void;
  onOpenSettings?: () => void;
}

/** Errors the user fixes in Settings (missing / rejected API key). */
const isSettingsError = (message?: string | null) =>
  Boolean(message && /API Key|还没填|尚未配置服务端密钥|HTTP 40[13]/.test(message));

/** Memoized: while one reply streams, earlier replies (and their markdown) don't re-render. */
const AssistantMessage = memo(function AssistantMessage({
  msg,
  activeToolName,
  elapsedMs,
  thinkingElapsedMs,
  hasBoundPages,
  canInsert,
  choicesInteractive,
  confirmationsExpired,
  showUsage,
  onOpenPage,
  onUndoReceipt,
  onConfirmTool,
  onSelectChoice,
  onCopy,
  onRegenerate,
  onContinue,
  onInsert,
  onOpenSettings,
}: AssistantMessageProps) {
  const isMsgStreaming = msg.status === 'streaming';
  const confirm = (rec: ToolReceipt, approve: boolean) => onConfirmTool(msg.id, rec, approve);
  return (
    <div className="space-y-2.5">
      <AiThinkingActivity
        section="trace"
        isStreaming={isMsgStreaming}
        hasContent={Boolean(msg.content)}
        activeToolName={isMsgStreaming ? activeToolName : null}
        thinkingElapsedMs={isMsgStreaming ? thinkingElapsedMs : undefined}
        receipts={msg.toolReceipts || []}
        elapsedMs={elapsedMs}
        hasBoundPages={hasBoundPages}
        onOpenPage={onOpenPage}
        onUndoReceipt={onUndoReceipt}
        onConfirmTool={confirm}
      />

      {msg.content && (
        <div className="notion-chat-text text-[#262624] dark:text-[#E3E3E0] break-words">
          <StreamingMarkdown
            streaming={isMsgStreaming}
            text={msg.content}
            className={isMsgStreaming && !activeToolName ? 'notion-md-streaming' : undefined}
            onOpenPage={onOpenPage}
            onInsert={canInsert ? onInsert : undefined}
          />
        </div>
      )}

      <AiThinkingActivity
        section="cards"
        isStreaming={isMsgStreaming}
        hasContent={Boolean(msg.content)}
        activeToolName={null}
        receipts={msg.toolReceipts || []}
        elapsedMs={elapsedMs}
        hasBoundPages={hasBoundPages}
        onOpenPage={onOpenPage}
        onUndoReceipt={onUndoReceipt}
        onConfirmTool={confirm}
        onSelectChoice={onSelectChoice}
        choicesInteractive={choicesInteractive}
        confirmationsExpired={confirmationsExpired}
      />

      {msg.status === 'complete' && msg.content && (
        <div className="flex items-center gap-1 -ml-1.5 text-[#9B9A97]">
          <button
            type="button"
            onClick={() => onCopy(msg.content)}
            aria-label="复制回复"
            title="复制"
            className="w-8 h-8 rounded-lg inline-flex items-center justify-center hover:bg-black/[0.045] dark:hover:bg-white/[0.07] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
          >
            <Copy className="w-[15px] h-[15px]" />
          </button>
          {onRegenerate && (
            <button
              type="button"
              onClick={onRegenerate}
              aria-label="重新生成"
              title="重新生成"
              className="w-8 h-8 rounded-lg inline-flex items-center justify-center hover:bg-black/[0.045] dark:hover:bg-white/[0.07] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
            >
              <RefreshCw className="w-[15px] h-[15px]" />
            </button>
          )}
          {canInsert && (
            <button
              type="button"
              onClick={() => onInsert(msg.content)}
              className="h-8 px-2 rounded-lg inline-flex items-center gap-1 text-[12.5px] hover:bg-black/[0.045] dark:hover:bg-white/[0.07] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
            >
              <FileInput className="w-3.5 h-3.5" />
              <span>插入到页面</span>
            </button>
          )}
        </div>
      )}

      {showUsage && msg.usage && msg.status !== 'streaming' && (
        <p className="text-[11px] text-[#787774] dark:text-[#ABA9A4] tabular-nums">
          输入 {msg.usage.inputTokens ?? '—'} · 输出 {msg.usage.outputTokens ?? '—'} · 缓存 {msg.usage.cachedTokens ?? '—'}
        </p>
      )}

      {(msg.status === 'error' || msg.status === 'interrupted') && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
          <span className="text-[13px] text-amber-600 dark:text-amber-400">
            {msg.error || (msg.status === 'interrupted' ? '已中断生成，已保留收到内容' : '生成失败')}
          </span>
          {onOpenSettings && isSettingsError(msg.error) && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1 text-[13px] font-medium text-[#2383E2] hover:underline"
            >
              去设置
            </button>
          )}
          {(onContinue || onRegenerate) && (
            <button
              type="button"
              onClick={onContinue || onRegenerate}
              className="inline-flex items-center gap-1 text-[13px] font-medium text-[#2383E2] hover:underline"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{onContinue ? '继续' : '重试'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
});

interface AiChatPanelProps {
  threadId: string | null; // null = fresh blank composer (not persisted until first send)
  initialScope: ContextScope;
  initialAgentId: string;
  defaultModelRef: string;
  pages: Page[];
  agents: PersonalAgent[];
  providers: ProviderMetadata[];
  onClose: () => void;
  onOpenHistory: () => void;
  onOpenPage: (pageId: string) => void;
  onNewChat: () => void;
  onThreadChanged: (threadId: string) => void;
  onWorkspaceMutated: () => void;
  onNotify: (msg: string) => void;
  /** Rendered as a docked side panel next to a page (desktop). */
  compact?: boolean;
  /** Presented as a pull-down modal from bottom dock (shows History icon instead of Back chevron). */
  isModal?: boolean;
  /** Pull-down shrink gesture handlers from MobileOverlayShell. */
  modalPullHandlers?: ModalPullHandlers;
  /** Opens Settings (AI 服务). Optional: when absent the "去设置" buttons are hidden. */
  onOpenSettings?: () => void;
  /** Desktop chrome: avatar in the header can be changed. Leave false on PWA. */
  desktop?: boolean;
}

/** Pending confirmation cards older than this can't be confirmed anymore (server enforces the same). */
const CONFIRMATION_TTL_MS = 30 * 60_000;

function readShowUsage(): boolean {
  try {
    return localStorage.getItem('notion_show_ai_usage') === '1';
  } catch {
    return false;
  }
}

/** Server error text → what the banner shows. */
function friendlyRunError(message: string): string {
  if (/HTTP 40[13]/.test(message) && !/API Key/.test(message)) return 'API Key 无效或没有权限';
  if (/尚未配置服务端密钥/.test(message)) return message.replace(/当前选择的/, '').replace('尚未配置服务端密钥', '还没填 API Key');
  return message;
}

export const AiChatPanel: React.FC<AiChatPanelProps> = ({
  threadId,
  initialScope,
  initialAgentId,
  defaultModelRef,
  pages,
  agents,
  providers,
  onClose,
  onOpenHistory,
  onOpenPage,
  onNewChat,
  onThreadChanged,
  onWorkspaceMutated,
  onNotify,
  compact = false,
  isModal = false,
  modalPullHandlers,
  onOpenSettings,
  desktop = false,
}) => {
  const initialCachedThread = threadId ? threadCache.getSync(threadId) : undefined;
  const [activeThreadId, setActiveThreadId] = useState<string | null>(threadId);
  const [messages, setMessages] = useState<ChatMessage[]>(() => initialCachedThread?.messages ?? []);
  const [loadingThread, setLoadingThread] = useState<boolean>(() => Boolean(threadId && !initialCachedThread));
  const [loadThreadError, setLoadThreadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [visibleCount, setVisibleCount] = useState(28);
  const [input, setInput] = useState(() => initialCachedThread?.draft || '');
  const [agentId, setAgentId] = useState(() => initialCachedThread?.agentId || initialAgentId);
  const [modelRef, setModelRef] = useState(() => initialCachedThread?.modelRef || defaultModelRef);
  const [scope, setScope] = useState<ContextScope>(() => initialCachedThread?.scope || initialScope);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  /** Latest reasoning heartbeat (ms) for the streaming reply; undefined when the model isn't reasoning. */
  const [thinkingMs, setThinkingMs] = useState<number | undefined>(undefined);
  const thinkingRef = useRef(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [showUsage] = useState(readShowUsage);
  const [msgDurations, setMsgDurations] = useState<Record<string, number>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Sheets & adaptive dual-state composer
  const [showAgentSheet, setShowAgentSheet] = useState(false);
  const [showModelSheet, setShowModelSheet] = useState(false);
  const [showPagePicker, setShowPagePicker] = useState(false);
  const [showChatMenu, setShowChatMenu] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [savingIcon, setSavingIcon] = useState(false);
  const [composerFocused, setComposerFocused] = useState(() => !threadId);

  const isComposingRef = useRef(false);
  const sendingRef = useRef(false);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const activeThreadIdRef = useRef<string | null>(threadId);
  /** Thread + reloadNonce the sync effect last loaded (or handleSend minted); null so the first run always loads. */
  const syncedThreadIdRef = useRef<string | null>(null);
  const syncedReloadNonceRef = useRef<number>(0);
  const threadEpochRef = useRef<number>(0);
  const initialDefaultsRef = useRef({ initialAgentId, initialScope, defaultModelRef });
  initialDefaultsRef.current = { initialAgentId, initialScope, defaultModelRef };
  const liveMetaRef = useRef({ agentId, modelRef, scope });
  liveMetaRef.current = { agentId, modelRef, scope };
  const [latestRun, setLatestRun] = useState<AiRunSnapshot | null>(null);
  const mounted = useRef(true);
  const pendingRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const executedClientActions = useRef(new Set<string>());
  const [draftHydrated, setDraftHydrated] = useState<string | null>(null);
  const draftKey = 'chat-draft:' + (activeThreadId ?? 'blank:' + initialScope.pageIds.join(','));
  const draftTouched = useRef(false);
  const chatPanelRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const messageScrollRef = useRef<HTMLElement | null>(null);
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const pendingPrependScrollRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const modalPullActiveRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const headerTouchStartY = useRef<number | null>(null);
  // Streaming tokens are buffered and committed at most ~30×/s instead of one render per token.
  const deltaBufferRef = useRef<{ id: string; text: string } | null>(null);
  const deltaRafRef = useRef<number | null>(null);
  const deltaTimerRef = useRef<number | null>(null);
  const lastDeltaFlushRef = useRef(0);
  const messagesRef = useRef<ChatMessage[]>([]);

  const flushDeltas = () => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    if (deltaTimerRef.current !== null) {
      window.clearTimeout(deltaTimerRef.current);
      deltaTimerRef.current = null;
    }
    const buf = deltaBufferRef.current;
    deltaBufferRef.current = null;
    if (!buf || !buf.text) return;
    lastDeltaFlushRef.current = performance.now();
    setMessages((prev) =>
      prev.map((m) => (m.id === buf.id ? { ...m, content: m.content + buf.text, status: 'streaming' } : m))
    );
  };

  const queueDelta = (messageId: string, delta: string) => {
    const buf = deltaBufferRef.current;
    if (buf && buf.id === messageId) buf.text += delta;
    else {
      flushDeltas();
      deltaBufferRef.current = { id: messageId, text: delta };
    }
    if (deltaRafRef.current !== null || deltaTimerRef.current !== null) return;
    const wait = Math.max(0, 32 - (performance.now() - lastDeltaFlushRef.current));
    deltaTimerRef.current = window.setTimeout(() => {
      deltaTimerRef.current = null;
      deltaRafRef.current = window.requestAnimationFrame(() => {
        deltaRafRef.current = null;
        flushDeltas();
      });
    }, wait);
  };

  const allModels = useMemo<ModelOption[]>(
    () => providers.flatMap((p) => p.models),
    [providers]
  );
  /** Only services with a key can actually answer; the model sheet lists just these. */
  const connectedProviders = useMemo(() => providers.filter((p) => p.configured && p.models.length > 0), [providers]);
  const hasConnectedProvider = connectedProviders.length > 0;
  useEffect(() => {
    if (!activeThreadId && !draftTouched.current && defaultModelRef) setModelRef((current) => current || defaultModelRef);
  }, [defaultModelRef, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId) setAgentId(initialAgentId);
  }, [initialAgentId, activeThreadId]);
  const selectedModel = allModels.find((m) => m.id === modelRef) || null;
  const activeAgent = agents.find((a) => a.id === agentId) || agents[0];
  const isDialogueAgent =
    activeAgent?.capabilityProfile === 'dialogue_notes' || activeAgent?.id === 'agent-deep-chat';
  const saveAgentIcon = useStableCallback(async (icon: string) => {
    if (!desktop || !activeAgent || savingIcon) return;
    const next = safeAgentIcon(icon);
    if (next === activeAgent.icon) {
      setShowIconPicker(false);
      return;
    }
    setSavingIcon(true);
    try {
      await api.saveAgent({
        id: activeAgent.id,
        name: activeAgent.name,
        icon: next,
        description: activeAgent.description,
        instructions: activeAgent.instructions,
        defaultScope: activeAgent.defaultScope,
        capabilityProfile: activeAgent.capabilityProfile,
      });
      setShowIconPicker(false);
      onWorkspaceMutated();
      onNotify('已更换头像');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更换头像失败');
    } finally {
      setSavingIcon(false);
    }
  });
  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  messagesRef.current = messages;

  const persistLiveThread = (
    targetThreadId: string | null,
    nextMessages: ChatMessage[],
    stateOverride?: ChatThread['state'],
    runOverride?: AiRunSnapshot | null,
  ) => {
    if (!targetThreadId || !nextMessages.length) return;
    threadCache.commitLive(
      targetThreadId,
      {
        agentId: liveMetaRef.current.agentId,
        modelRef: liveMetaRef.current.modelRef,
        scope: liveMetaRef.current.scope,
        state: stateOverride,
      },
      nextMessages,
      runOverride,
    );
  };

  // Sync when switching threadId from outside (ignore the echo when handleSend just minted this
  // threadId). Tracked separately from activeThreadIdRef, which starts at the prop: a panel mounted
  // straight onto an existing thread (every pushed chat screen) must still load its messages.
  useEffect(() => {
    if (
      threadId !== null &&
      threadId === syncedThreadIdRef.current &&
      reloadNonce === syncedReloadNonceRef.current
    ) {
      return;
    }
    threadEpochRef.current += 1;
    // Persist any buffered deltas from the previous active thread before switching away.
    const prevThreadId = activeThreadIdRef.current;
    if (prevThreadId !== threadId) {
      setInput('');
      setAttachments([]);
    }
    if (prevThreadId && prevThreadId !== threadId && messagesRef.current.length > 0) {
      const pending = deltaBufferRef.current;
      const snapshotMsgs = pending && pending.text
        ? messagesRef.current.map((m) => (m.id === pending.id ? { ...m, content: m.content + pending.text } : m))
        : messagesRef.current;
      persistLiveThread(prevThreadId, snapshotMsgs);
    }

    syncedThreadIdRef.current = threadId;
    syncedReloadNonceRef.current = reloadNonce;

    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
    if (deltaRafRef.current !== null) window.cancelAnimationFrame(deltaRafRef.current);
    deltaRafRef.current = null;
    if (deltaTimerRef.current !== null) window.clearTimeout(deltaTimerRef.current);
    deltaTimerRef.current = null;
    deltaBufferRef.current = null;
    pendingRequest.current = null;
    pendingPrependScrollRef.current = null;
    modalPullActiveRef.current = false;
    lastScrollTopRef.current = 0;
    draftTouched.current = false;
    setLatestRun(null);
    activeThreadIdRef.current = threadId;
    setActiveThreadId(threadId);
    setIsStreaming(false);
    setActiveRunId(null);
    setActiveToolName(null);
    thinkingRef.current = false;
    setThinkingMs(undefined);
    setErrorBanner(null);
    setLoadThreadError(null);
    setVisibleCount(28);
    setComposerFocused(!threadId);
    stickToBottomRef.current = true;

    const defaults = initialDefaultsRef.current;

    if (!threadId) {
      setLoadingThread(false);
      setMessages([]);
      setInput('');
      setAttachments([]);
      setAgentId(defaults.initialAgentId);
      setScope(defaults.initialScope);
      setModelRef(defaults.defaultModelRef);
      return;
    }

    // Frame-0 synchronous memory hit prevents any blank flash when reopening a thread.
    const memCached = threadCache.getSync(threadId);
    if (memCached) {
      applyLoadedThread(memCached, false);
      setLoadingThread(false);
    } else {
      setMessages([]);
      setLoadingThread(true);
    }

    let cancelled = false;
    const loadThread = async () => {
      let hasLocal = Boolean(memCached);
      if (!memCached) {
        const idbCached = await threadCache.hydrateFromIdb(threadId);
        if (!cancelled && idbCached) {
          hasLocal = true;
          applyLoadedThread(idbCached, false);
          setLoadingThread(false);
        }
      }
      try {
        const fresh = await threadCache.fetchFresh(threadId);
        if (cancelled) return;
        applyLoadedThread(fresh, true);
        setLoadingThread(false);
        setLoadThreadError(null);
        api.touchRecent('thread', threadId).catch(() => {});

        // Single-request optimization: GET /api/threads/:id already embeds latestRun.
        // Fall back to /run only if talking to an older server without the embedded field.
        let run = fresh.latestRun;
        if (run === undefined) {
          const runRes = await api.getThreadRun(threadId);
          if (cancelled) return;
          run = runRes.run;
        }
        if (cancelled || !run) return;
        applyRun(run, false);
        if (run.state === 'queued' || run.state === 'running') connectRun(run.runId);
      } catch (err) {
        if (cancelled) return;
        setLoadingThread(false);
        if (!hasLocal) {
          setLoadThreadError(err instanceof Error ? err.message : '加载对话记录失败，请检查网络连接');
        }
      }
    };
    void loadThread();

    return () => {
      cancelled = true;
    };
  }, [threadId, reloadNonce]);

  const applyLoadedThread = (t: ChatThreadWithMessages, reconcile: boolean) => {
    setMessages((prev) => (reconcile && prev.length > 0 && prev[0]?.threadId === t.id ? mergeThreadMessages(prev, t.messages) : t.messages));
    setAgentId(t.agentId || initialDefaultsRef.current.initialAgentId);
    setModelRef(t.modelRef || initialDefaultsRef.current.defaultModelRef);
    setScope(t.scope || { mode: 'workspace', pageIds: [] });
    if (!draftTouched.current) setInput((previous) => previous || t.draft || '');
  };

  const followLatest = useCallback(() => {
    if (!stickToBottomRef.current || scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = messageScrollRef.current;
      if (el && stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    });
  }, []);

  const loadOlderMessages = useCallback(() => {
    if (pendingPrependScrollRef.current) return;
    const el = messageScrollRef.current;
    if (!el) return;
    pendingPrependScrollRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
    setVisibleCount((c) => c + 30);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingPrependScrollRef.current;
    const el = messageScrollRef.current;
    if (!pending || !el) return;
    pendingPrependScrollRef.current = null;
    const delta = el.scrollHeight - pending.prevHeight;
    if (delta > 0) {
      el.scrollTop = pending.prevTop + delta;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [visibleCount]);

  useEffect(followLatest, [messages, isStreaming, followLatest]);

  const hasMessageList = messages.length > 0;
  useLayoutEffect(() => {
    const panel = chatPanelRef.current;
    const dock = composerDockRef.current;
    const feed = messageScrollRef.current;
    const content = messageContentRef.current;
    if (!panel || !dock || !feed) return;
    const update = () => {
      const height = `${dock.offsetHeight}px`;
      if (panel.style.getPropertyValue('--chat-dock-height') !== height) {
        panel.style.setProperty('--chat-dock-height', height);
      }
      followLatest();
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(dock, { box: 'border-box' });
    observer.observe(feed, { box: 'border-box' });
    if (content) observer.observe(content, { box: 'border-box' });
    return () => observer.disconnect();
  }, [followLatest, hasMessageList]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const tid = activeThreadIdRef.current;
      if (tid && messagesRef.current.length > 0) {
        const pending = deltaBufferRef.current;
        const snapshotMsgs = pending && pending.text
          ? messagesRef.current.map((m) => (m.id === pending.id ? { ...m, content: m.content + pending.text } : m))
          : messagesRef.current;
        persistLiveThread(tid, snapshotMsgs);
      }
      unsubscribeRef.current?.();
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (deltaRafRef.current !== null) window.cancelAnimationFrame(deltaRafRef.current);
      if (deltaTimerRef.current !== null) window.clearTimeout(deltaTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    type Draft = { text: string; attachments: MessageAttachment[]; scope?: ContextScope; request?: { fingerprint: string; id: string } };
    void offlineStore.read<Draft>(draftKey).then((draft) => {
      if (cancelled || !draft || draftTouched.current) return;
      const hasDraftContent =
        Boolean(draft.text) ||
        Boolean(draft.attachments && draft.attachments.length > 0) ||
        Boolean(draft.request);
      if (!hasDraftContent) return;
      draftTouched.current = true;
      setInput(draft.text || '');
      setAttachments(draft.attachments || []);
      if (draft.scope) setScope(draft.scope);
      pendingRequest.current = draft.request || null;
    }).catch(() => {
      if (!cancelled) setErrorBanner('对话草稿的本地存储不可用');
    }).finally(() => { if (!cancelled) setDraftHydrated(draftKey); });
    return () => { cancelled = true; };
  }, [draftKey]);

  useEffect(() => {
    if (draftHydrated !== draftKey || !draftTouched.current) return;
    if (!input && attachments.length === 0 && !pendingRequest.current) {
      void offlineStore.remove(draftKey).catch(() => {});
      return;
    }
    void offlineStore.write(draftKey, { text: input, attachments, scope, request: pendingRequest.current }).catch(() => {
      if (mounted.current) setErrorBanner('对话草稿未能保存到本机');
    });
  }, [draftHydrated, draftKey, input, attachments, scope]);

  // Auto-resize composer textarea up to 5 rows (PDF p.7: 自动增长到 5 行后内部滚动)
  useEffect(() => {
    const updated = (event: Event) => {
      const thread = (event as CustomEvent<ChatThread>).detail;
      if (thread.id === activeThreadIdRef.current) { setModelRef(thread.modelRef); setScope(thread.scope); }
    };
    window.addEventListener('mynotion:thread-updated', updated);
    return () => window.removeEventListener('mynotion:thread-updated', updated);
  }, []);

  const pendingAttachments = attachments.filter((item) => item.parseStatus === 'uploaded' || item.parseStatus === 'parsing');
  const attachmentsBusy = uploadingCount > 0 || pendingAttachments.length > 0;
  const pendingKey = pendingAttachments.map((item) => item.id).join(',');
  useEffect(() => {
    if (!pendingKey) return;
    let cancelled = false;
    const poll = async () => {
      const records = await Promise.allSettled(pendingKey.split(',').map((id) => api.getAttachmentStatus(id)));
      if (cancelled) return;
      setAttachments((items) => items.map((item) => {
        const current = records.find((record) => record.status === 'fulfilled' && record.value.id === item.id);
        return current?.status === 'fulfilled' && current.value.parseStatus !== item.parseStatus
          ? { ...item, parseStatus: current.value.parseStatus, parseError: current.value.parseError } : item;
      }));
    };
    const timer = window.setInterval(() => void poll(), 1100);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [pendingKey]);

  const adjustTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    const maxHeight = 128; // ~5 lines
    el.style.height = `${Math.min(maxHeight, Math.max(32, el.scrollHeight))}px`;
  };

  useLayoutEffect(() => { adjustTextarea(textareaRef.current); }, [input]);

  const handleAttachFile = async (file: File) => {
    const originEpoch = threadEpochRef.current;
    const reader = new FileReader();
    // Sending is blocked until every upload finishes (and its text is parsed).
    setUploadingCount((count) => count + 1);
    const done = () => { if (mounted.current) setUploadingCount((count) => Math.max(0, count - 1)); };
    reader.onerror = () => {
      done();
      if (mounted.current && threadEpochRef.current === originEpoch) {
        onNotify('读取附件失败');
      }
    };
    reader.onload = async () => {
      try {
        const uploaded = await api.uploadAttachment({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64Data: String(reader.result || ''),
        });
        if (!mounted.current || threadEpochRef.current !== originEpoch) return;
        draftTouched.current = true;
        setAttachments((prev) => [
          ...prev,
          {
            id: uploaded.id,
            name: uploaded.fileName,
            mimeType: uploaded.mimeType,
            size: uploaded.size,
            url: uploaded.url,
            parseStatus: uploaded.parseStatus,
            parseError: uploaded.parseError,
          },
        ]);
      } catch (err) {
        if (mounted.current && threadEpochRef.current === originEpoch) {
          onNotify(err instanceof Error ? err.message : '附件上传失败');
        }
      } finally {
        done();
      }
    };
    reader.readAsDataURL(file);
  };

  const presentReceipt = (receipt: ToolReceipt, allowNavigation: boolean) => {
    if (receipt.status !== 'success') return;
    if (receipt.workspaceChanged) onWorkspaceMutated();
    if (!allowNavigation || !receipt.clientAction || executedClientActions.current.has(receipt.opId)) return;
    executedClientActions.current.add(receipt.opId);
    try {
      const key = 'mynotion-action:' + receipt.opId;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, '1');
    } catch { /* memory guard still applies */ }
    window.dispatchEvent(new CustomEvent('mynotion:client-action', { detail: receipt.clientAction }));
  };

  const applyRun = (run: AiRunSnapshot, allowNavigation: boolean) => {
    setLatestRun(run);
    const inProgress = run.state === 'queued' || run.state === 'running';
    setActiveRunId(inProgress ? run.runId : null);
    setIsStreaming(inProgress);
    setErrorBanner(null);
    const status = inProgress ? 'streaming' : run.state === 'completed' ? 'complete' : run.state === 'error' ? 'error' : 'interrupted';
    const next: ChatMessage = {
      id: run.assistantMessageId, threadId: run.threadId, role: 'assistant', content: run.text, status,
      error: run.error, modelRef: run.modelRef, toolReceipts: run.receipts, createdAt: run.startedAt, usage: run.usage,
    };
    setMessages((items) => {
      const updated = items.some((message) => message.id === next.id)
        ? items.map((message) => message.id === next.id ? { ...message, ...next } : message)
        : [...items, next];
      persistLiveThread(
        run.threadId,
        updated,
        inProgress ? 'streaming' : run.state === 'completed' ? 'idle' : run.state === 'error' ? 'error' : 'interrupted',
        run,
      );
      return updated;
    });
    if (!inProgress) {
      setActiveToolName(null);
      const elapsed = Date.parse(run.updatedAt) - Date.parse(run.startedAt);
      if (Number.isFinite(elapsed)) setMsgDurations((previous) => ({ ...previous, [next.id]: elapsed }));
    }
    const hasWorkspaceChange = run.receipts.some((receipt) => receipt.workspaceChanged);
    if (allowNavigation && (!inProgress || hasWorkspaceChange)) {
      onWorkspaceMutated();
    }
    if (allowNavigation) {
      run.receipts.filter((receipt) => receipt.clientAction).forEach((receipt) => presentReceipt(receipt, true));
    }
  };

  const setThinking = (value: number | undefined) => {
    if (value === undefined && !thinkingRef.current) return;
    thinkingRef.current = value !== undefined;
    setThinkingMs(value);
  };

  const connectRun = useStableCallback((runId: string) => {
    unsubscribeRef.current?.();
    setActiveRunId(runId);
    setIsStreaming(true);
    setThinking(undefined);
    unsubscribeRef.current = subscribeRunEvents(runId, 0, (event) => {
      if (event.type === 'delta' && event.delta && event.messageId) {
        setThinking(undefined);
        queueDelta(event.messageId, event.delta);
        return;
      }
      if (event.type === 'thinking') {
        // Transient heartbeat while the model reasons: "正在思考 · 3 秒".
        if (typeof event.elapsedMs === 'number') setThinking(event.elapsedMs);
        return;
      }
      flushDeltas();
      if (event.run) {
        setThinking(undefined);
        applyRun(event.run, true);
      } else if (event.type === 'tool_start') {
        setThinking(undefined);
        setActiveToolName(event.toolName ?? null);
      } else if (event.receipt && event.messageId) {
        setThinking(undefined);
        setActiveToolName(null);
        const receipt = event.receipt;
        setMessages((items) => {
          const updated = items.map((message) => message.id === event.messageId
            && !message.toolReceipts?.some((item) => item.opId === receipt.opId)
            ? { ...message, toolReceipts: [...(message.toolReceipts || []), receipt] } : message);
          persistLiveThread(activeThreadIdRef.current, updated, 'streaming');
          return updated;
        });
        presentReceipt(receipt, true);
      } else if (event.type === 'status') {
        setErrorBanner(null);
      }
    }, (error) => setErrorBanner(friendlyRunError(error.message)));
  });

  const handleSend = async (
    retryPrompt?: string,
    continuationOf?: string,
    options: { regenerateOf?: string; origin?: AiRunOrigin } = {},
  ): Promise<boolean> => {
    const prompt = (retryPrompt ?? input).trim();
    if (!prompt || isStreaming || sendingRef.current) return false;
    const isComposerSend = retryPrompt === undefined;
    if (isComposerSend && attachmentsBusy) {
      setErrorBanner('附件还在上传或解析，请稍等几秒再发送');
      return false;
    }
    if (!modelRef) {
      if (hasConnectedProvider) setShowModelSheet(true);
      setErrorBanner(hasConnectedProvider ? '请先选择一个模型后再发送' : '先连接一个 AI 服务');
      return false;
    }
    sendingRef.current = true;
    const sendEpoch = threadEpochRef.current;
    const regenerateOf = options.regenerateOf;
    let userId = '';
    let assistantId = '';
    try {
      stickToBottomRef.current = true;
      setErrorBanner(null);
      const sendAttachments = isComposerSend ? attachments.slice() : [];
      const payload = {
        threadId: activeThreadId,
        prompt,
        modelRef,
        agentId,
        scope,
        attachments: sendAttachments,
        continuationOf,
        timeZone: deviceTimeZone(),
        regenerateOf,
        origin: options.origin ?? (isComposerSend ? 'composer' as const : undefined),
      };
      const fingerprint = JSON.stringify(payload);
      const requestId = pendingRequest.current?.fingerprint === fingerprint ? pendingRequest.current.id : generateUuid();
      pendingRequest.current = { fingerprint, id: requestId };
      if (isComposerSend) {
        void offlineStore.write(draftKey, { text: input, attachments, scope, request: pendingRequest.current }).catch(() => {});
      }
      userId = regenerateOf ? '' : 'msg-user-' + requestId;
      assistantId = 'msg-assistant-' + requestId;
      const now = new Date().toISOString();
      setIsStreaming(true);
      setMessages((items) => [
        // Regenerate replaces the old reply in place: hide it and reuse its question.
        ...items
          .filter((message) => message.id !== userId && message.id !== assistantId)
          .map((message) => (regenerateOf && message.id === regenerateOf ? { ...message, supersededBy: assistantId } : message)),
        ...(regenerateOf ? [] : [{ id: userId, threadId: activeThreadId || 'pending', role: 'user' as const, content: prompt, status: 'complete' as const, attachments: sendAttachments, createdAt: now }]),
        { id: assistantId, threadId: activeThreadId || 'pending', role: 'assistant', content: '', status: 'streaming', modelRef, toolReceipts: [], createdAt: now },
      ]);

      const started = await api.startAiRun({ ...payload, requestId });
      if (!mounted.current || threadEpochRef.current !== sendEpoch) return false;
      activeThreadIdRef.current = started.threadId;
      syncedThreadIdRef.current = started.threadId;
      syncedReloadNonceRef.current = reloadNonce;
      setActiveThreadId(started.threadId);
      setMessages((items) => {
        const updated = items.map((message) => message.id === userId || message.id === assistantId ? { ...message, threadId: started.threadId } : message);
        persistLiveThread(started.threadId, updated, 'streaming');
        return updated;
      });
      pendingRequest.current = null;
      if (isComposerSend) {
        draftTouched.current = false;
        setInput('');
        setAttachments([]);
        setComposerFocused(false);
        if (document.activeElement === textareaRef.current) textareaRef.current?.blur();
        void offlineStore.remove(draftKey).catch(() => {});
      }
      onThreadChanged(started.threadId);
      onWorkspaceMutated();
      connectRun(started.runId);
      return true;
    } catch (error) {
      if (!mounted.current || threadEpochRef.current !== sendEpoch) return false;
      setIsStreaming(false);
      setActiveRunId(null);
      setErrorBanner(friendlyRunError(error instanceof Error ? error.message : '发送失败'));
      setMessages((items) => items
        .filter((message) => message.id !== userId && message.id !== assistantId)
        .map((message) => (regenerateOf && message.id === regenerateOf ? { ...message, supersededBy: undefined } : message)));
      return false;
    } finally {
      sendingRef.current = false;
    }
  };

  const handleStop = async () => {
    if (!activeRunId) return;
    try {
      await api.cancelAiRun(activeRunId);
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : '停止任务请求失败');
    }
  };

  const handleUndoToolReceipt = async (receipt: ToolReceipt) => {
    try {
      if (receipt.reversible) await api.undoToolOperation(receipt.opId);
      else if (receipt.pageId && receipt.previousRevision) await api.restorePageRevision(receipt.pageId, receipt.previousRevision, receipt.revision);
      onWorkspaceMutated();
      onNotify('已撤销该操作');
    } catch (error) { onNotify(error instanceof Error ? error.message : '撤销失败'); }
  };

  /** "Add to page": prefer the open editor (keeps undo + no conflicts), else append on the server. */
  const handleInsertIntoPage = async (markdown: string) => {
    const targetPageId = scope.pageIds[0];
    if (!targetPageId || !markdown.trim()) return;
    const detail = { pageId: targetPageId, markdown, handled: false };
    window.dispatchEvent(new CustomEvent(INSERT_MARKDOWN_EVENT, { detail }));
    if (detail.handled) {
      onNotify('已插入到页面');
      return;
    }
    try {
      const current = await api.getPage(targetPageId);
      const parsed = parseMarkdownToBlocks(markdown, () => `blk-${generateUuid()}`, { extractTitle: false });
      let after: string | undefined = current.blocks[current.blocks.length - 1]?.id;
      // Inserted in document order; nested list items keep their parentBlockId.
      const operations = parsed.blocks.map((b) => {
        const op = { type: 'insert' as const, afterBlockId: after, block: { id: b.id, parentBlockId: b.parentBlockId, type: b.type, content: b.content, props: b.props } };
        after = b.id;
        return op;
      });
      if (operations.length === 0) return;
      await api.applyPageOps(targetPageId, { baseRevision: current.revision, operations, summary: '插入 AI 回复' });
      onWorkspaceMutated();
      onNotify('已插入到页面末尾');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '插入失败');
    }
  };

  const handleConfirmTool = async (messageId: string, receipt: ToolReceipt, approve: boolean): Promise<void> => {
    try {
      const res = await api.confirmToolAction({
        messageId,
        opId: receipt.opId,
        approve,
        toolName: receipt.toolName,
        args: receipt.pendingArgs || {},
      });
      setMessages((prev) => {
        const updated = prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                toolReceipts: (m.toolReceipts || []).map((r) =>
                  r.opId === receipt.opId ? res.receipt : r
                ),
              }
            : m
        );
        persistLiveThread(activeThreadIdRef.current, updated);
        return updated;
      });
      if (!approve) {
        onNotify('已取消操作');
      } else if (res.expired) {
        onNotify('确认已过期，未执行');
      } else if (res.receipt.status === 'error') {
        onNotify(res.receipt.summary || '操作执行失败');
      } else {
        onWorkspaceMutated();
        onNotify(res.receipt.summary || '已执行确认操作');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '确认操作失败');
    }
  };

  const handleCompact = async () => {
    if (!activeThreadId || messages.length <= 2) return;
    try {
      const compacted = await api.compactThread(activeThreadId);
      threadCache.replaceExact(compacted);
      setMessages(compacted.messages);
      onNotify('已压缩上下文，原始记录仍可展开查看');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '压缩失败');
    }
  };

  const toggleScopePage = (pid: string) => {
    draftTouched.current = true;
    setScope((prev) => {
      const exists = prev.pageIds.includes(pid);
      const nextIds = exists ? prev.pageIds.filter((x) => x !== pid) : [...prev.pageIds, pid];
      return {
        ...prev,
        mode: nextIds.length > 0 ? 'page' : 'workspace',
        pageIds: nextIds,
      };
    });
  };

  const visibleThreadMessages = useMemo(() => messages.filter((m) => !m.supersededBy), [messages]);
  const isBlank = visibleThreadMessages.length === 0 && !loadingThread && !loadThreadError;
  const messageWindow = computeVisibleMessageWindow(visibleThreadMessages.length, visibleCount);
  const visibleMessages = messageWindow.startIndex > 0 ? visibleThreadMessages.slice(messageWindow.startIndex) : visibleThreadMessages;
  const latestAssistantId = useMemo(
    () => [...visibleThreadMessages].reverse().find((m) => m.role === 'assistant')?.id ?? null,
    [visibleThreadMessages],
  );
  const hasBoundPages = scope.pageIds.length > 0 || Boolean(scope.selection);
  const canInsert = scope.pageIds.length > 0;

  // Stable callbacks for the memoized message rows.
  const onCopyMessage = useStableCallback((text: string) => {
    if (!navigator.clipboard?.writeText) {
      onNotify('复制失败，请手动选中文本');
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => onNotify('已复制'))
      .catch(() => onNotify('复制失败，请手动选中文本'));
  });
  const onRegenerate = useStableCallback(() => {
    const visible = messagesRef.current.filter((m) => !m.supersededBy);
    const target = [...visible].reverse().find((m) => m.role === 'assistant');
    const lastUser = [...visible].reverse().find((m) => m.role === 'user');
    if (!target || !lastUser) return;
    // Replaces the reply in place; changes the old reply already made stay attached to the new one.
    void handleSend(lastUser.content, undefined, { regenerateOf: target.id, origin: 'regenerate' });
  });
  const onContinue = useStableCallback(() => {
    if (latestRun) void handleSend('继续上一项任务，保留已完成的操作。', latestRun.runId, { origin: 'continue' });
  });
  const onUndoReceipt = useStableCallback((receipt: ToolReceipt) => void handleUndoToolReceipt(receipt));
  const onConfirmTool = useStableCallback((messageId: string, receipt: ToolReceipt, approve: boolean) =>
    handleConfirmTool(messageId, receipt, approve)
  );
  // A tapped choice card never authorizes destructive actions by itself (the server forces a confirmation card).
  const onSelectChoice = useStableCallback((reply: string) => handleSend(reply, undefined, { origin: 'choice' }));
  const onInsertMessage = useStableCallback((markdown: string) => void handleInsertIntoPage(markdown));
  const onOpenPageStable = useStableCallback((pageId: string) => onOpenPage(pageId));

  const streamingMsg = isStreaming ? messages.find((m) => m.status === 'streaming') : undefined;
  const headerMood: NotionAiMood = !isStreaming
    ? 'idle'
    : activeToolName
    ? 'searching'
    : streamingMsg?.content
    ? 'writing'
    : 'thinking';

  // Dual-state composer (Video 00:07, 00:17-00:32, 01:01):
  // Compact single-row Liquid Glass pill while reading; expands into rounded white card when typing/blank
  const composerExpanded =
    isBlank ||
    composerFocused ||
    Boolean(input.trim()) ||
    attachments.length > 0 ||
    scope.pageIds.length > 0 ||
    Boolean(scope.selection);

  const primaryScopedPage = scope.pageIds.length > 0 ? pageMap.get(scope.pageIds[0]) : undefined;
  const starterPrompts = primaryScopedPage
    ? [
        {
          label: '总结这篇页面的核心要点',
          icon: <Sparkles className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: `请阅读并总结「${primaryScopedPage.title || '当前页面'}」的核心要点与关键结论。`,
        },
        {
          label: '提炼可执行的待办清单',
          icon: <ListChecks className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: `请从「${primaryScopedPage.title || '当前页面'}」中提炼出清晰可执行的下一步待办事项。`,
        },
        {
          label: '润色结构并补充细节',
          icon: <Wand2 className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '请帮我梳理当前页面的结构，指出可以优化或补充的部分。',
        },
      ]
    : isDialogueAgent
    ? [
        {
          label: '带我一起精读一本书，边聊边拆解',
          icon: <Sparkles className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '我想和你一起精读一本书，请像共读伙伴一样按章节带我梳理核心脉络，并随时一起深入探讨。',
        },
        {
          label: '围绕一个问题展开深度思辨',
          icon: <Wand2 className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '我想和你深度探讨一个问题，请你用开放、有深度的思路和我一步步拆解。',
        },
        {
          label: '把我们的探讨整理排版成一篇笔记',
          icon: <ListChecks className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '请把我们刚刚探讨的内容完整整合，用清晰的标题和结构化排版创建成一篇新笔记。',
        },
      ]
    : [
        {
          label: '梳理我最近的工作与笔记重点',
          icon: <Sparkles className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '帮我检索并总结工作区里最近的笔记重点与待跟进事项。',
        },
        {
          label: '起草一份结构清晰的今日计划',
          icon: <ListChecks className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '帮我新建或起草一份结构清晰的今日计划，包含最重要的三件事与时间安排。',
        },
        {
          label: '头脑风暴并创建新笔记页面',
          icon: <Wand2 className="w-4 h-4 text-[#787774] dark:text-[#9B9A97]" />,
          prompt: '帮我围绕近期学习或项目目标做一次头脑风暴，并整理成结构化大纲。',
        },
      ];

  return (
    <div
      ref={chatPanelRef}
      data-glass-backdrop=""
      className="relative flex-1 flex flex-col h-full min-h-0 bg-[#FFFFFF] dark:bg-[#191919] text-[#191919] dark:text-[#EBEBEB]"
    >
      {/* Hidden file input for attachments */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.pdf,.md,.txt,.json,.epub,.docx,.html,.htm"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleAttachFile(f);
          e.target.value = '';
        }}
      />

      {/* Native Notion iOS 26 Single-Row Floating Liquid Glass Header */}
      <header
        data-ui-header
        data-glass-skip=""
        className="notion-top-fade pointer-events-none absolute inset-x-0 top-0 z-20 px-4 pb-3.5 flex items-center justify-between gap-2 touch-pan-y"
        style={{ paddingTop: compact ? '10px' : 'calc(var(--safe-top) + 10px)' }}
        onTouchStart={(e) => {
          if (modalPullHandlers) {
            modalPullHandlers.onTouchStart(e);
            return;
          }
          headerTouchStartY.current = e.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(e) => {
          modalPullHandlers?.onTouchMove(e);
        }}
        onTouchCancel={(e) => {
          modalPullHandlers?.onTouchCancel(e);
          headerTouchStartY.current = null;
        }}
        onTouchEnd={(e) => {
          if (modalPullHandlers) {
            modalPullHandlers.onTouchEnd(e);
            return;
          }
          const startY = headerTouchStartY.current;
          headerTouchStartY.current = null;
          const endY = e.changedTouches[0]?.clientY;
          if (startY !== null && endY !== undefined && endY - startY > 68) {
            onClose();
          }
        }}
      >
        <div className="pointer-events-auto flex items-center gap-2 min-w-0">
          {isModal ? (
            <NotionGlassButton
              variant="header"
              onClick={onOpenHistory}
              aria-label="打开对话历史"
              title="对话历史"
              className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <Clock className="relative z-10 w-[18px] h-[18px]" strokeWidth={1.85} />
            </NotionGlassButton>
          ) : (
            <NotionGlassButton
              variant="header"
              onClick={onClose}
              aria-label="返回"
              title="返回"
              className="shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <ChevronLeft className="relative z-10 w-[20px] h-[20px]" strokeWidth={1.95} />
            </NotionGlassButton>
          )}

          {/* AI assistant switcher pill. Desktop: the face itself changes the avatar. */}
          {desktop ? (
            <div className="notion-glass-subtle h-10 rounded-full inline-flex items-center min-w-0 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowIconPicker(true)}
                aria-label="更换头像"
                title="更换头像"
                className="relative z-10 shrink-0 h-10 pl-2.5 pr-1.5 flex items-center hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              >
                <AgentAvatar icon={activeAgent?.icon} size={21} mood={headerMood} className="shrink-0" />
              </button>
              <button
                type="button"
                onClick={() => setShowAgentSheet(true)}
                aria-label="切换 AI 助手"
                className="relative z-10 h-10 pr-3.5 pl-0.5 inline-flex items-center gap-1.5 text-[15px] font-medium text-[#191919] dark:text-[#EBEBEB] min-w-0 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              >
                <span className="truncate max-w-[140px]">{activeAgent?.name || 'AI 助手'}</span>
                <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#8F8E8A]" />
              </button>
            </div>
          ) : (
            <NotionGlassButton
              variant="header"
              onClick={() => setShowAgentSheet(true)}
              aria-label="切换 AI 助手"
              className="h-10 px-3.5 rounded-full inline-flex items-center gap-2 text-[15px] font-medium text-[#191919] dark:text-[#EBEBEB] min-w-0"
            >
              <span className="relative z-10 flex items-center gap-2 min-w-0">
                <AgentAvatar icon={activeAgent?.icon} size={21} mood={headerMood} className="shrink-0" />
                <span className="truncate max-w-[140px]">{activeAgent?.name || 'AI 助手'}</span>
                <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#8F8E8A]" />
              </span>
            </NotionGlassButton>
          )}
        </div>

        <div className="pointer-events-auto flex items-center gap-1.5 shrink-0">
          {isBlank ? (
            <NotionGlassButton
              variant="header"
              onClick={isModal ? onClose : onNewChat}
              aria-label={isModal ? '收起 AI 面板' : '新建对话'}
              title={isModal ? '关闭' : '新建对话'}
              className="w-10 h-10 rounded-full flex items-center justify-center text-[#787774] dark:text-[#9B9A97]"
            >
              <X className="relative z-10 w-[18px] h-[18px]" strokeWidth={1.95} />
            </NotionGlassButton>
          ) : (
            <NotionGlassButton
              variant="header"
              onClick={() => setShowChatMenu(true)}
              aria-label="对话更多选项"
              title="更多选项"
              className="w-10 h-10 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
            >
              <MoreHorizontal className="relative z-10 w-[19px] h-[19px]" />
            </NotionGlassButton>
          )}
        </div>
      </header>

      {/* Main Message Canvas */}
      <main
        ref={messageScrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const prevTop = lastScrollTopRef.current;
          const curTop = el.scrollTop;
          lastScrollTopRef.current = curTop;
          const distFromBottom = el.scrollHeight - curTop - el.clientHeight;
          // Only detach sticky bottom when user explicitly scrolls upward; never detach just because streaming content grew below.
          if (curTop < prevTop - 2 && distFromBottom >= 24) {
            stickToBottomRef.current = false;
          } else if (distFromBottom < 48) {
            stickToBottomRef.current = true;
          }
          if (curTop < 120 && messageWindow.hiddenCount > 0) {
            loadOlderMessages();
          }
        }}
        onTouchStart={(e) => {
          if (modalPullHandlers && (messageScrollRef.current?.scrollTop ?? 0) <= 2) {
            modalPullActiveRef.current = true;
            modalPullHandlers.onTouchStart(e);
          } else {
            modalPullActiveRef.current = false;
          }
        }}
        onTouchMove={(e) => {
          if (modalPullHandlers && modalPullActiveRef.current) {
            modalPullHandlers.onTouchMove(e);
          }
        }}
        onTouchEnd={(e) => {
          if (modalPullActiveRef.current) {
            modalPullActiveRef.current = false;
            modalPullHandlers?.onTouchEnd(e);
          }
        }}
        onTouchCancel={(e) => {
          if (modalPullActiveRef.current) {
            modalPullActiveRef.current = false;
            modalPullHandlers?.onTouchCancel(e);
          }
        }}
        className="notion-scroll flex-1 flex flex-col px-4 sm:px-6"
        style={{
          paddingTop: compact ? '62px' : 'calc(var(--safe-top) + 66px)',
          paddingBottom: 'calc(var(--chat-dock-height, var(--dock-bottom) + 72px) + 8px)',
        }}
      >
        {loadingThread && messages.length === 0 ? (
          <div className="max-w-[720px] w-full mx-auto space-y-5 pt-3" aria-label="正在加载对话记录">
            <div className="flex justify-end">
              <div className="h-9 w-44 rounded-[18px] bg-black/[0.045] dark:bg-white/[0.055] animate-pulse" />
            </div>
            <div className="space-y-2.5 max-w-[85%]">
              <div className="h-4 w-3/4 rounded-md bg-black/[0.04] dark:bg-white/[0.05] animate-pulse" />
              <div className="h-4 w-11/12 rounded-md bg-black/[0.035] dark:bg-white/[0.045] animate-pulse" />
              <div className="h-4 w-2/3 rounded-md bg-black/[0.03] dark:bg-white/[0.04] animate-pulse" />
            </div>
          </div>
        ) : loadThreadError && messages.length === 0 ? (
          <div className="max-w-[420px] w-full mx-auto my-auto py-8 text-center space-y-3">
            <p className="text-[14.5px] text-[#787774] dark:text-[#ABA9A4]">{loadThreadError}</p>
            <button
              type="button"
              onClick={() => {
                setLoadThreadError(null);
                setReloadNonce((n) => n + 1);
              }}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-black/[0.06] dark:bg-white/[0.08] text-[13.5px] font-medium text-[#191919] dark:text-[#EBEBEB] hover:bg-black/[0.1] dark:hover:bg-white/[0.12]"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>重新加载记录</span>
            </button>
          </div>
        ) : isBlank ? (
          <div className="max-w-[540px] w-full mx-auto my-auto py-4 flex flex-col items-start">
            <div className="mb-3">
              {desktop ? (
                <button
                  type="button"
                  onClick={() => setShowIconPicker(true)}
                  aria-label="更换头像"
                  title="更换头像"
                  className="rounded-full hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                >
                  {activeAgent?.icon && activeAgent.icon !== 'notion-ai' ? (
                    <div className="w-11 h-11 rounded-full bg-[#F4F4F3] dark:bg-[#2A2A28] flex items-center justify-center text-[22px]">
                      {activeAgent.icon}
                    </div>
                  ) : (
                    <AgentAvatar icon={activeAgent?.icon} size={44} mood="idle" />
                  )}
                </button>
              ) : activeAgent?.icon && activeAgent.icon !== 'notion-ai' ? (
                <div className="w-11 h-11 rounded-full bg-[#F4F4F3] dark:bg-[#2A2A28] flex items-center justify-center text-[22px]">
                  {activeAgent.icon}
                </div>
              ) : (
                <AgentAvatar icon={activeAgent?.icon} size={44} mood="idle" />
              )}
            </div>
            <h2 className="text-[21px] sm:text-[22px] font-semibold tracking-[-0.015em] text-[#191919] dark:text-[#EBEBEB] mb-1">
              {primaryScopedPage
                ? `围绕「${primaryScopedPage.title.trim() || '当前页面'}」提问`
                : isDialogueAgent
                ? '想聊点什么，或一起读哪本书？'
                : '今天有什么可以帮你？'}
            </h2>
            <p className="text-[14px] text-[#787774] dark:text-[#9B9A97] mb-5">
              {primaryScopedPage
                ? '可直接总结、改写、扩写或将生成内容一键写回页面。'
                : isDialogueAgent
                ? '只聊天；需要时把内容存成新笔记，不会改已有页面。'
                : '可以搜索、新建、修改和整理你的所有页面。'}
            </p>
            {!hasConnectedProvider ? (
              <div className="w-full p-4 rounded-2xl bg-[#F7F6F4] dark:bg-[#222220] border border-black/[0.06] dark:border-white/[0.07]">
                <div className="text-[15.5px] font-semibold text-[#191919] dark:text-[#EBEBEB]">先连接一个 AI 服务</div>
                <p className="mt-1 text-[13.5px] leading-[1.5] text-[#787774] dark:text-[#9B9A97]">
                  在设置里填入任意一家服务（如 DeepSeek、OpenAI）的 API Key，就可以开始对话。
                </p>
                {onOpenSettings && (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="notion-press mt-3 h-9 px-4 rounded-full bg-[#2383E2] text-white text-[14px] font-medium"
                  >
                    去设置
                  </button>
                )}
              </div>
            ) : (
            <div className="w-full space-y-1.5">
              {starterPrompts.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  data-glass-press="subtle"
                  onClick={() => {
                    draftTouched.current = true;
                    setInput(item.prompt);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  className="notion-row w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#F7F6F4] dark:bg-[#222220] border border-black/[0.045] dark:border-white/[0.06] hover:bg-black/[0.045] dark:hover:bg-white/[0.075] flex items-center gap-2.5 text-left text-[14.5px] text-[#262624] dark:text-[#E3E3E0]"
                >
                  <span className="shrink-0">{item.icon}</span>
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
            )}
          </div>
        ) : (
          <div ref={messageContentRef} className="max-w-[720px] w-full mx-auto space-y-5 pb-4">
            {messageWindow.hiddenCount > 0 && (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  onClick={loadOlderMessages}
                  className="h-8 px-3.5 rounded-full bg-black/[0.045] dark:bg-white/[0.06] text-[12.5px] text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.08] dark:hover:bg-white/[0.1]"
                >
                  加载更早的 {messageWindow.hiddenCount} 条记录
                </button>
              </div>
            )}
            {visibleMessages.map((msg, idx) => {
              const isMsgStreaming = msg.status === 'streaming';
              if (msg.role === 'system' && msg.compactedMessages) {
                return (
                  <div key={msg.id} className="notion-msg-item">
                    <CompactedMessage msg={msg} />
                  </div>
                );
              }
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="notion-msg-item">
                    <UserMessage msg={msg} />
                  </div>
                );
              }
              return (
                <div key={msg.id} className={isMsgStreaming ? undefined : 'notion-msg-item'}>
                  <AssistantMessage
                    msg={msg}
                    activeToolName={isMsgStreaming ? activeToolName : null}
                    elapsedMs={isMsgStreaming ? undefined : msgDurations[msg.id]}
                    thinkingElapsedMs={isMsgStreaming ? thinkingMs : undefined}
                    hasBoundPages={hasBoundPages}
                    canInsert={canInsert}
                    choicesInteractive={!isStreaming && idx === visibleMessages.length - 1}
                    confirmationsExpired={msg.id !== latestAssistantId || (msg.toolReceipts || []).some((r) =>
                      r.status === 'pending_confirmation' && Date.now() - Date.parse(r.proposedAt || msg.createdAt) > CONFIRMATION_TTL_MS)}
                    showUsage={showUsage}
                    onOpenPage={onOpenPageStable}
                    onUndoReceipt={onUndoReceipt}
                    onConfirmTool={onConfirmTool}
                    onSelectChoice={onSelectChoice}
                    onCopy={onCopyMessage}
                    onRegenerate={msg.id === latestAssistantId && !isStreaming ? onRegenerate : undefined}
                    onContinue={latestRun?.assistantMessageId === msg.id ? onContinue : undefined}
                    onInsert={onInsertMessage}
                    onOpenSettings={onOpenSettings}
                  />
                </div>
              );
            })}
            <div ref={scrollEndRef} />
          </div>
        )}
      </main>

      {/* Error banner above floating composer (z-30 so the composer dock never covers it) */}
      {errorBanner && (
        <div
          role="alert"
          style={{ bottom: 'calc(var(--chat-dock-height, var(--dock-bottom) + 72px) + 4px)' }}
          className="absolute inset-x-4 z-30 max-w-[720px] mx-auto px-3.5 py-2.5 rounded-xl bg-red-500/12 backdrop-blur-md border border-red-500/25 text-red-500 text-[13.5px] flex items-center justify-between gap-2"
        >
          <span className="min-w-0 line-clamp-2 break-words">{errorBanner}</span>
          <div className="shrink-0 flex items-center gap-2">
            {onOpenSettings && (isSettingsError(errorBanner) || /连接一个 AI 服务/.test(errorBanner)) && (
              <button
                type="button"
                onClick={() => {
                  setErrorBanner(null);
                  onOpenSettings();
                }}
                className="font-medium text-[#2383E2]"
              >
                去设置
              </button>
            )}
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              aria-label="关闭错误提示"
              className="shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Adaptive Dual-State Floating Liquid Glass Composer */}
      <div
        ref={composerDockRef}
        data-glass-skip=""
        className="notion-bottom-fade pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3.5 sm:px-5 pt-6"
        style={{ paddingBottom: 'var(--dock-bottom)' }}
      >
        <div
          data-expanded={composerExpanded ? '' : undefined}
          data-glass-static=""
          data-ui-composer
          className="notion-glass notion-composer pointer-events-auto max-w-[720px] mx-auto"
        >
          {/* Removable Context Scope & Attachments Row */}
          {(scope.pageIds.length > 0 || scope.selection || attachments.length > 0 || uploadingCount > 0) && (
            <div className="notion-composer-chips flex flex-wrap items-center gap-1.5">
              {scope.pageIds.map((pid) => {
                const p = pageMap.get(pid);
                return (
                  <span
                    key={pid}
                    className="inline-flex items-center gap-1 max-w-[200px] h-7 px-2.5 rounded-lg bg-[#F4F4F3] dark:bg-[#323230] text-[12.5px] text-[#191919] dark:text-[#EBEBEB]"
                  >
                    <FileText className="w-3 h-3 shrink-0 text-[#8F8E8A]" />
                    <span className="truncate">{p?.title || '引用页面'}</span>
                    <button
                      type="button"
                      onClick={() => toggleScopePage(pid)}
                      aria-label={`移除引用 ${p?.title || ''}`}
                      className="shrink-0 ml-0.5 text-[#8F8E8A] hover:text-inherit"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                );
              })}

              {scope.selection && (
                <span className="inline-flex items-center gap-1 max-w-[220px] h-7 px-2.5 rounded-lg bg-[#2383E2]/12 text-[12.5px] text-[#2383E2]">
                  <span className="truncate">选区：{scope.selection.text}</span>
                  <button
                    type="button"
                    onClick={() => setScope((prev) => ({ ...prev, selection: undefined }))}
                    aria-label="移除选区上下文"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              )}

              {attachments.map((att) => (
                <span
                  key={att.id}
                  className="inline-flex items-center gap-1 max-w-[180px] h-7 px-2.5 rounded-lg bg-[#F4F4F3] dark:bg-[#323230] text-[12.5px]"
                >
                  <Paperclip className="w-3 h-3 shrink-0" />
                  <span className="truncate">{att.name}</span>
                  {(att.parseStatus === 'uploaded' || att.parseStatus === 'parsing') && (
                    <span aria-label="附件解析中" title="解析中，完成后才能发送">解析中…</span>
                  )}
                  {att.parseStatus === 'failed' && (
                    <button
                      type="button"
                      aria-label="重试附件解析"
                      title={att.parseError}
                      className="shrink-0 text-amber-700 dark:text-amber-300"
                      onClick={async () => {
                        try {
                          await api.retryAttachment(att.id);
                          setAttachments((items) =>
                            items.map((item) => (item.id === att.id ? { ...item, parseStatus: 'uploaded' } : item))
                          );
                        } catch (error) {
                          onNotify(error instanceof Error ? error.message : '解析重试失败');
                        }
                      }}
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    aria-label={`移除附件 ${att.name}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}

              {uploadingCount > 0 && (
                <span className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-[#F4F4F3] dark:bg-[#323230] text-[12.5px] text-[#787774] dark:text-[#ABA9A4]">
                  <Paperclip className="w-3 h-3 shrink-0" />
                  <span>上传中…</span>
                </span>
              )}
            </div>
          )}

          {/* Row 1: Text Input */}
          <textarea
            ref={textareaRef}
            value={input}
            rows={1}
            placeholder={
              isDialogueAgent
                ? composerExpanded
                  ? '自由探讨、一起读书，或让我存成笔记'
                  : '继续探讨…'
                : '万事问 AI'
            }
            aria-label="向 AI 输入指令"
            onFocus={() => setComposerFocused(true)}
            onBlur={() => {
              if (!input.trim() && !isBlank) {
                setComposerFocused(false);
              }
            }}
            onChange={(e) => {
              const val = e.target.value;
              draftTouched.current = true;
              setInput(val);
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !isComposingRef.current &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            className={`notion-composer-input w-full bg-transparent resize-none text-[16.5px] leading-[1.42] text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#9B9A97] dark:placeholder:text-[#8A8883] focus:outline-none max-h-[128px] ${
              composerExpanded ? '' : 'whitespace-nowrap overflow-hidden text-ellipsis'
            }`}
          />

          {/* Row 2: Left (+, @) & Right (Model Selector, Notion Blue Send/Stop) */}
          <div className="notion-composer-add flex items-center gap-0.5">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => fileInputRef.current?.click()}
              aria-label="上传附件或图片"
              className="w-8 h-8 rounded-full flex items-center justify-center text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08]"
            >
              <Plus className="w-[19px] h-[19px]" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setShowPagePicker(true)}
              aria-label="引用工作区页面"
              className="notion-composer-reference w-8 h-8 rounded-full flex items-center justify-center text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08]"
            >
              <AtSign className="w-[17px] h-[17px]" />
            </button>
          </div>

          <div className="notion-composer-send flex items-center gap-1 min-w-0">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setShowModelSheet(true)}
              aria-label="选择 AI 模型"
              className="h-8 px-2 rounded-full flex items-center gap-1 text-[13.5px] text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] whitespace-nowrap"
            >
              <span className="max-w-[115px] truncate">
                {selectedModel ? selectedModel.label : modelRef || '选择模型'}
              </span>
              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
            </button>

            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={isStreaming ? handleStop : () => void handleSend()}
              disabled={!isStreaming && (!input.trim() || attachmentsBusy)}
              aria-label={isStreaming ? '停止生成' : attachmentsBusy ? '附件处理中，稍后发送' : '发送消息'}
              data-running={isStreaming ? '' : undefined}
              className="notion-composer-submit notion-press shrink-0 w-8 h-8 rounded-full bg-[#2383E2] text-white disabled:bg-black/[0.09] dark:disabled:bg-white/[0.11] disabled:text-[#9B9A97] flex items-center justify-center transition-colors"
            >
              {isStreaming ? (
                <Square className="w-[11px] h-[11px] fill-current rounded-[2px]" strokeWidth={0} />
              ) : (
                <ArrowUp className="w-[17px] h-[17px]" strokeWidth={2.3} />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Chat Overflow Menu (···) */}
      <ActionSheet open={showChatMenu} title="对话选项" onClose={() => setShowChatMenu(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          {desktop && (
            <button
              type="button"
              onClick={() => {
                setShowChatMenu(false);
                setShowIconPicker(true);
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Smile className="w-[18px] h-[18px] text-[#787774]" />
              <span>更换头像</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              onNewChat();
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <NotionComposeIcon className="w-[18px] h-[18px] text-[#787774]" />
            <span>新建对话</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              onOpenHistory();
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <Clock className="w-[18px] h-[18px] text-[#787774]" />
            <span>查看对话历史</span>
          </button>
          {messages.length > 2 && activeThreadId && (
            <button
              type="button"
              onClick={() => {
                setShowChatMenu(false);
                void handleCompact();
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Layers className="w-[18px] h-[18px] text-[#787774]" />
              <span>压缩对话上下文</span>
            </button>
          )}
          <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              onClose();
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-[#787774] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <X className="w-[18px] h-[18px]" />
            <span>关闭面板</span>
          </button>
        </div>
      </ActionSheet>

      {desktop && (
        <DesktopAgentIconPicker
          open={showIconPicker}
          currentIcon={activeAgent?.icon}
          onClose={() => setShowIconPicker(false)}
          onSelect={(icon) => void saveAgentIcon(icon)}
        />
      )}

      {/* AI assistant switcher sheet */}
      <ActionSheet
        open={showAgentSheet}
        title="选择 AI 助手"
        subtitle="切换后在当前对话中生效"
        onClose={() => setShowAgentSheet(false)}
      >
        <div className="space-y-1 p-1">
          {agents.map((ag) => {
            const agIsDialogue = ag.capabilityProfile === 'dialogue_notes' || ag.id === 'agent-deep-chat';
            return (
              <button
                key={ag.id}
                type="button"
                onClick={() => {
                  setAgentId(ag.id);
                  setShowAgentSheet(false);
                  if (activeThreadId) {
                    api.updateThread(activeThreadId, { agentId: ag.id }).catch(() => {});
                  }
                }}
                className="w-full p-2.5 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span className="w-9 h-9 rounded-full bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
                  <AgentAvatar icon={ag.icon} size={26} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-[15px] font-medium truncate">{ag.name}</div>
                  <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] truncate">
                    {ag.description || (agIsDialogue ? '只聊天；需要时把内容存成新笔记，不会改已有页面' : '可以搜索、新建、修改和整理你的所有页面')}
                  </div>
                </div>
                {ag.id === agentId && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
              </button>
            );
          })}
        </div>
      </ActionSheet>

      {/* Model sheet: only services that are connected (have a key) are listed. */}
      <ActionSheet
        open={showModelSheet}
        title="选择模型"
        subtitle="只对这次对话生效"
        onClose={() => setShowModelSheet(false)}
      >
        <div className="space-y-4 p-1.5">
          {!hasConnectedProvider && (
            <div className="px-2 py-3 text-center space-y-2.5">
              <div className="text-[15px] font-medium">先连接一个 AI 服务</div>
              <p className="text-[13px] text-[#777773] dark:text-[#8E8C87]">在设置里填入 API Key 后，这里会列出可用的模型。</p>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setShowModelSheet(false);
                    onOpenSettings();
                  }}
                  className="notion-press h-9 px-4 rounded-full bg-[#2383E2] text-white text-[14px] font-medium"
                >
                  去设置
                </button>
              )}
            </div>
          )}
          {connectedProviders.map((prov) => (
            <div key={prov.id}>
              <div className="px-2 pb-1 text-[12.5px] font-medium text-[#777773] dark:text-[#8E8C87]">{prov.name}</div>
              <div className="space-y-1">
                {prov.models.map((m) => {
                  const isCurrent = m.id === modelRef;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setModelRef(m.id);
                        setShowModelSheet(false);
                        if (activeThreadId) {
                          api.updateThread(activeThreadId, { modelRef: m.id }).catch(() => {});
                        }
                      }}
                      className={`w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 text-left transition-colors ${
                        isCurrent
                          ? 'bg-black/[0.07] dark:bg-white/[0.10]'
                          : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[14.5px] font-medium truncate">{m.label}</div>
                        {!m.capabilities.tools && (
                          <div className="text-[12px] text-[#777773] dark:text-[#8E8C87]">仅聊天</div>
                        )}
                      </div>
                      {isCurrent && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </ActionSheet>

      {/* @ Context Page Picker Sheet */}
      <ActionSheet
        open={showPagePicker}
        title="引用页面"
        subtitle="AI 会参考选中页面的内容"
        onClose={() => setShowPagePicker(false)}
      >
        <div className="space-y-0.5 p-1">
          {pages.map((p) => {
            const selected = scope.pageIds.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => toggleScopePage(p.id)}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-2 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span>{p.icon || '📄'}</span>
                  <span className="text-[15px] truncate">{p.title || '无标题'}</span>
                </div>
                {selected && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
              </button>
            );
          })}
        </div>
      </ActionSheet>
    </div>
  );
};
