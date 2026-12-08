import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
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
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Plus,
  RefreshCw,
  Square,
  X,
  Youtube,
} from 'lucide-react';
import type {
  AiRunOrigin,
  AiRunSnapshot,
  AiRunProgress,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  ContextScope,
  MessageAttachment,
  ModelOption,
  ReasoningEffort,
  Page,
  PersonalAgent,
  ProviderMetadata,
  ToolReceipt,
  YoutubeTranscriptImportResult,
} from '../types/workspace';
import { api, ApiError, subscribeRunEvents } from '../lib/api';
import { deviceTimeZone } from '../lib/aiStream';
import type { RunConnection } from '../lib/aiProgress';
import { offlineStore } from '../lib/offlineStore';
import { registerUpdatePreparation } from '../lib/pwaUpdates';
import { DeltaBatcher } from '../lib/chatDeltaBatcher';
import { optimisticSends, settleSentDraft } from '../lib/chatOutbox';
import { RunCursor, RunSubscriptionSlot, isRunInProgress, keepLongerRunText } from '../lib/chatRunState';
import { StickToBottom } from '../lib/chatStickToBottom';
import { PageIcon } from './PageIcon';
import { computeVisibleMessageWindow, mergeThreadMessages, threadCache } from '../lib/workspaceCache';
import {
  AgentAvatarBadge,
  NotionAiAvatar,
  NotionComposeIcon,
  useGlobalAiAvatar,
  type NotionAiMood,
} from './NotionIcons';
import { getAiAvatarMeta, setGlobalAiAvatar, type AiAvatarId } from '../lib/aiAvatar';
import { AiAvatarPickerSheet } from './AiAvatarPicker';
import { AiThinkingActivity } from './AiThinkingActivity';
import { UiMessageContext } from '../lib/generatedUiContext';
import { uiMessageAsMarkdown } from '../lib/generatedUi';
import { StreamingMarkdown } from './Markdown';
import { INSERT_MARKDOWN_EVENT } from '../editor/pagesRegistry';
import { parseMarkdownToBlocks } from '../lib/workspaceLogic';
import { useStableCallback } from '../lib/hooks';
import { generateUuid } from '../lib/uuid';
import { useKeyboardOpen } from '../lib/viewport';
import { useComposerPlacement } from '../hooks/useComposerPlacement';
import { computeComposerHeight, computeScrollMask } from '../lib/composerMetrics';
import { ActionSheet } from './ActionSheet';
import { ModelMenu } from './ModelMenu';
import { ModelIcon } from './ModelIcon';
import { EFFORT_LABELS, supportsReasoningEffort } from '../lib/modelReasoning';
import type { ModalPullHandlers } from './MobileOverlayShell';
import { NotionGlassButton } from './liquid-glass';
import { YoutubePickerSheet } from './YoutubePickerSheet';
import {
  displayYoutubeAttachmentName,
  extractVideoIdFromAttachmentName,
  extractYoutubeVideoIdsFromText,
  isYoutubeEnabledForAgent,
  isYoutubeTranscriptFileName,
} from '../lib/youtube';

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
      <div className="notion-chat-text max-w-[82%] rounded-[18px] px-3.5 py-2 bg-[#EEEDE9] dark:bg-[#2B2B29] text-[#191919] dark:text-[#EBEBEB] whitespace-pre-wrap break-words">
        {msg.attachments && msg.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-1.5">
            {msg.attachments.map((att) => {
              const isYoutube = isYoutubeTranscriptFileName(att.name);
              return (
                <span key={att.id} className="inline-flex items-center gap-1 text-[12px] text-[#787774] dark:text-[#ABA9A4]">
                  {isYoutube ? (
                    <Youtube className="w-3.5 h-3.5 shrink-0 text-[#E62117] dark:text-[#FF5A52]" />
                  ) : (
                    <Paperclip className="w-3 h-3 shrink-0" />
                  )}
                  <span className="truncate max-w-[220px]">
                    {isYoutube ? displayYoutubeAttachmentName(att.name) : att.name}
                  </span>
                </span>
              );
            })}
          </div>
        )}
        {msg.content}
      </div>
    </div>
  );
});

interface AssistantMessageProps {
  pages: Page[];
  onUiReceipt: (messageId: string, receipt: ToolReceipt) => void;
  msg: ChatMessage;
  activeToolName: string | null;
  elapsedMs?: number;
  thinkingElapsedMs?: number;
  progress?: AiRunProgress;
  connection?: RunConnection;
  runStartedAt?: string;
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
  pages, onUiReceipt,
  msg,
  activeToolName,
  elapsedMs,
  thinkingElapsedMs,
  progress, connection, runStartedAt,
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
  const uiHost = useMemo(() => ({ messageId: msg.id, streaming: msg.status !== 'complete', pages, receipts: msg.toolReceipts || [], onReceipt: (receipt: ToolReceipt) => onUiReceipt(msg.id, receipt), onOpenPage }), [msg.id, msg.status, pages, msg.toolReceipts, onUiReceipt, onOpenPage]);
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
        progress={isMsgStreaming ? progress : undefined}
        connection={isMsgStreaming ? connection : undefined}
        runStartedAt={runStartedAt || msg.createdAt}
        receipts={msg.toolReceipts || []}
        elapsedMs={elapsedMs}
        hasBoundPages={hasBoundPages}
        onOpenPage={onOpenPage}
        onUndoReceipt={onUndoReceipt}
        onConfirmTool={confirm}
      />

      {(msg.content || isMsgStreaming) && (
        <div className="notion-chat-text text-[#262624] dark:text-[#E3E3E0] break-words">
          <UiMessageContext.Provider value={uiHost}><StreamingMarkdown
            streaming={isMsgStreaming}
            text={msg.content}
            onOpenPage={onOpenPage}
            onInsert={canInsert ? onInsert : undefined}
          /></UiMessageContext.Provider>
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
            onClick={() => onCopy(uiMessageAsMarkdown(msg.content))}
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
              onClick={() => onInsert(uiMessageAsMarkdown(msg.content))}
              className="h-8 px-2 rounded-lg inline-flex items-center gap-1 text-[12.5px] hover:bg-black/[0.045] dark:hover:bg-white/[0.07] hover:text-[#191919] dark:hover:text-[#EBEBEB]"
            >
              <FileInput className="w-3.5 h-3.5" />
              <span>插入到页面</span>
            </button>
          )}
        </div>
      )}

      {showUsage && msg.usage && msg.status !== 'streaming' && (
        <div className="text-[11px] text-[#787774] dark:text-[#ABA9A4] tabular-nums">
        <p>
          输入 {msg.usage.inputTokens ?? '—'} · 输出 {msg.usage.outputTokens ?? '—'} · 缓存 {msg.usage.cachedTokens ?? '—'}
        </p>
        {msg.usage.costUsd !== undefined && <p>预估 ${msg.usage.costUsd.toFixed(5)}{msg.usage.fastPath ? ' · 本地直达' : msg.usage.responseCacheHit ? ' · 复用已验证的结果' : ''}</p>}
        {msg.contextInfo && <p>初始上下文约 {msg.contextInfo.estimatedInputTokens.toLocaleString()} / {msg.contextInfo.inputLimit.toLocaleString()} token
          {msg.contextInfo.summaryUsage ? ` · 整理输入 ${msg.contextInfo.summaryUsage.inputTokens ?? '—'}，输出 ${msg.contextInfo.summaryUsage.outputTokens ?? '—'}（已计入上方）` : ''}</p>}
        </div>
      )}

      {msg.status !== 'streaming' && (msg.contextInfo?.summaryCreated || msg.contextInfo?.modelChanged) && (
        <p data-ai-context-note="" className="text-[11px] leading-5 text-[#9B9A97]">
          {msg.contextInfo.summaryCreated ? `已整理较早 ${msg.contextInfo.summarizedMessages} 条记录，原聊天仍完整保留。` : ''}
          {msg.contextInfo.modelChanged ? ' 已切换模型，缓存可能未命中；仍按同一上下文预算处理。' : ''}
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
  /** Optional controlled global AI avatar + updater. Falls back to the shared global store when omitted. */
  aiAvatar?: AiAvatarId;
  onChangeAiAvatar?: (avatar: AiAvatarId) => void;
  /** Bumped when the user opens a fresh chat from the dock/sidebar so focus returns immediately. */
  focusRequestKey?: number;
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
  aiAvatar: propAiAvatar,
  onChangeAiAvatar,
  focusRequestKey,
}) => {
  const globalAiAvatar = useGlobalAiAvatar();
  const effectiveAiAvatar = propAiAvatar ?? globalAiAvatar;
  const initialCachedThread = threadId ? threadCache.getSync(threadId) : undefined;
  const [activeThreadId, setActiveThreadId] = useState<string | null>(threadId);
  const [messages, setMessages] = useState<ChatMessage[]>(() => initialCachedThread?.messages ?? []);
  const messagesRef = useRef<ChatMessage[]>(messages);
  /**
   * The only writer of `messages`. The ref is current the moment this returns, so persistence and
   * thread-switch snapshots never lag behind React's render, and no state updater has side effects.
   */
  const updateMessages = useCallback((update: (previous: ChatMessage[]) => ChatMessage[]): ChatMessage[] => {
    const previous = messagesRef.current;
    const next = update(previous);
    if (next !== previous) {
      messagesRef.current = next;
      setMessages(next);
    }
    return next;
  }, []);
  const [loadingThread, setLoadingThread] = useState<boolean>(() => Boolean(threadId && !initialCachedThread));
  const [loadThreadError, setLoadThreadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [visibleCount, setVisibleCount] = useState(28);
  const [input, setInput] = useState(() => initialCachedThread?.draft || '');
  const [agentId, setAgentId] = useState(() => initialCachedThread?.agentId || initialAgentId);
  const [modelRef, setModelRef] = useState(() => initialCachedThread?.modelRef || defaultModelRef);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => initialCachedThread?.reasoningEffort ?? 'auto');
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const [scope, setScope] = useState<ContextScope>(() => initialCachedThread?.scope || initialScope);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  /** Latest reasoning heartbeat (ms) for the streaming reply; undefined when the model isn't reasoning. */
  const [thinkingMs, setThinkingMs] = useState<number | undefined>(undefined);
  const [runProgress, setRunProgress] = useState<AiRunProgress | undefined>(initialCachedThread?.latestRun?.progress);
  const [runConnection, setRunConnection] = useState<RunConnection>('connecting');
  const [isCompacting, setIsCompacting] = useState(false);
  const compactingStartedAt = useRef<string>('');
  const compactingToken = useRef<symbol | null>(null);
  const thinkingRef = useRef(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [showUsage] = useState(readShowUsage);
  const [msgDurations, setMsgDurations] = useState<Record<string, number>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const errorBannerRef = useRef(errorBanner);
  errorBannerRef.current = errorBanner;

  // Sheets & adaptive dual-state composer
  const [showAgentSheet, setShowAgentSheet] = useState(false);
  const [showAvatarSheet, setShowAvatarSheet] = useState(false);
  const [showModelSheet, setShowModelSheet] = useState(false);
  const [showPagePicker, setShowPagePicker] = useState(false);
  const [showYoutubePicker, setShowYoutubePicker] = useState(false);
  const [extractingYoutubeUrl, setExtractingYoutubeUrl] = useState(false);
  const [showChatMenu, setShowChatMenu] = useState(false);
  const [composerFocused, setComposerFocused] = useState(() => !threadId);

  const handleSelectAiAvatar = useCallback(
    (nextAvatar: AiAvatarId) => {
      if (onChangeAiAvatar) {
        onChangeAiAvatar(nextAvatar);
        return;
      }
      setGlobalAiAvatar(nextAvatar);
      void api.updateSettings({ aiAvatar: nextAvatar }).catch(() => {});
      onNotify(`已切换头像为「${getAiAvatarMeta(nextAvatar).name}」`);
    },
    [onChangeAiAvatar, onNotify]
  );

  const isComposingRef = useRef(false);
  const sendingRef = useRef(false);
  /** Which run this panel follows (seq-ordered) and who owns its event stream. */
  const [runCursor] = useState(() => new RunCursor());
  const [subscription] = useState(() => new RunSubscriptionSlot());
  const latestRunRef = useRef<AiRunSnapshot | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const activeThreadIdRef = useRef<string | null>(threadId);
  /** Thread + reloadNonce the sync effect last loaded (or handleSend minted); null so the first run always loads. */
  const syncedThreadIdRef = useRef<string | null>(null);
  const syncedReloadNonceRef = useRef<number>(0);
  const threadEpochRef = useRef<number>(0);
  const initialDefaultsRef = useRef({ initialAgentId, initialScope, defaultModelRef });
  initialDefaultsRef.current = { initialAgentId, initialScope, defaultModelRef };
  const liveMetaRef = useRef({ agentId, modelRef, reasoningEffort, scope });
  liveMetaRef.current = { agentId, modelRef, reasoningEffort, scope };
  const [latestRun, setLatestRun] = useState<AiRunSnapshot | null>(null);
  const mounted = useRef(true);
  const pendingRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const executedClientActions = useRef(new Set<string>());
  const [draftHydrated, setDraftHydrated] = useState<string | null>(null);
  const draftKey = 'chat-draft:' + (activeThreadId ?? 'blank:' + initialScope.pageIds.join(','));
  const draftTouched = useRef(false);
  const chatPanelRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const composerSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  /** Follow-the-bottom lock; see chatStickToBottom.ts for the rules. */
  const [stick] = useState(() => new StickToBottom());
  const stickTimerRef = useRef<number | null>(null);
  const messageScrollRef = useRef<HTMLElement | null>(null);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const pendingPrependScrollRef = useRef<{ prevHeight: number; prevTop: number; anchor?: { id: string; offset: number } } | null>(null);
  const modalPullActiveRef = useRef(false);

  const syncJumpButton = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsAwayFromBottom((current) => stick.jumpButton(distanceFromBottom, current));
  }, [stick]);

  /**
   * Keeps the newest text in view while the feed is locked to the bottom. Every size change funnels
   * through here (streamed text, keyboard, taller composer, thread entry); it never writes while a
   * finger is down or momentum is running, and re-runs itself once the gesture has settled.
   */
  const stickToBottom = useStableCallback(() => {
    const el = messageScrollRef.current;
    if (!el) return;
    const now = performance.now();
    if (stickTimerRef.current !== null) { window.clearTimeout(stickTimerRef.current); stickTimerRef.current = null; }
    if (!stick.canWrite(now) || pendingPrependScrollRef.current) {
      const at = stick.nextWriteAt(now);
      if (at !== null) stickTimerRef.current = window.setTimeout(() => { stickTimerRef.current = null; stickToBottom(); }, at - now + 1);
    } else if (el.scrollHeight - el.scrollTop - el.clientHeight > 0.5) {
      el.scrollTop = el.scrollHeight;
      stick.wrote(el.scrollTop);
    }
    syncJumpButton(el);
  });

  const jumpToBottom = () => {
    const el = messageScrollRef.current;
    if (!el) return;
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      stick.engage();
      el.scrollTop = el.scrollHeight;
      stick.wrote(el.scrollTop);
    } else {
      stick.startJump(performance.now());
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
    setIsAwayFromBottom(false);
    stickToBottom();
  };
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const headerTouchStartY = useRef<number | null>(null);
  const isKeyboardOpen = useKeyboardOpen();
  const [composerTall, setComposerTall] = useState(false);
  const [canExpandComposer, setCanExpandComposer] = useState(false);
  const [isDraftTall, setIsDraftTall] = useState(false);
  // Received tokens reach React state at most ~25 times a second; the reply renderer interpolates the
  // visible text per frame on its own, so this is invisible but spares the whole panel a render per frame.
  const [deltaBatcher] = useState(() => new DeltaBatcher(
    (messageId, text) => updateMessages((previous) => {
      const index = previous.findIndex((m) => m.id === messageId);
      if (index < 0) return previous;
      const next = previous.slice();
      next[index] = { ...previous[index], content: previous[index].content + text, status: 'streaming' };
      return next;
    }),
    { now: () => performance.now(), raf: (cb) => window.requestAnimationFrame(cb), cancelRaf: (id) => window.cancelAnimationFrame(id) },
  ));
  const presentedLiveIds = useRef(new Set<string>());

  const flushDeltas = () => deltaBatcher.flush();

  const flushOnHide = useStableCallback(() => { if (document.hidden) flushDeltas(); });
  useEffect(() => { document.addEventListener('visibilitychange', flushOnHide); return () => document.removeEventListener('visibilitychange', flushOnHide); }, [flushOnHide]);

  const queueDelta = (messageId: string, delta: string) => {
    presentedLiveIds.current.add(messageId);
    deltaBatcher.push(messageId, delta);
    if (document.hidden) flushDeltas();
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
  const effectiveEffort = selectedModel && supportsReasoningEffort(selectedModel.modelName, selectedModel.protocol, reasoningEffort) ? reasoningEffort : 'auto';
  const activeAgent = agents.find((a) => a.id === agentId) || agents[0];
  const isDialogueAgent =
    activeAgent?.capabilityProfile === 'dialogue_notes' || activeAgent?.id === 'agent-deep-chat';
  const youtubeEnabled = isYoutubeEnabledForAgent(activeAgent);
  const attachedYoutubeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const att of attachments) {
      const vid = extractVideoIdFromAttachmentName(att.name);
      if (vid) ids.add(vid);
    }
    return ids;
  }, [attachments]);
  const hasYoutubeAttachment = useMemo(
    () => attachments.some((att) => isYoutubeTranscriptFileName(att.name)),
    [attachments],
  );
  const pendingDraftYoutubeId = useMemo(() => {
    if (!youtubeEnabled) return null;
    const ids = extractYoutubeVideoIdsFromText(input, 2);
    return ids.find((id) => !attachedYoutubeIds.has(id)) ?? null;
  }, [youtubeEnabled, input, attachedYoutubeIds]);
  useEffect(() => {
    if (!youtubeEnabled && showYoutubePicker) setShowYoutubePicker(false);
  }, [youtubeEnabled, showYoutubePicker]);
  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);

  /**
   * The followed run as this panel has actually received it (latest seq, text shown so far). Persisted
   * with the thread so re-entering a running conversation never starts from an older checkpoint.
   */
  const liveRunSnapshot = (): AiRunSnapshot | undefined => {
    const run = latestRunRef.current;
    if (!run || !runCursor.live || runCursor.runId !== run.runId) return undefined;
    const message = messagesRef.current.find((m) => m.id === run.assistantMessageId);
    if (!message) return undefined;
    return { ...run, seq: Math.max(run.seq, runCursor.seq), text: message.content, receipts: message.toolReceipts ?? run.receipts };
  };

  const persistLiveThread = (
    targetThreadId: string | null,
    nextMessages: ChatMessage[],
    stateOverride?: ChatThread['state'],
    runOverride?: AiRunSnapshot | null,
  ) => {
    if (!targetThreadId || !nextMessages.length) return;
    if (runOverride === undefined && targetThreadId === activeThreadIdRef.current) runOverride = liveRunSnapshot();
    threadCache.commitLive(
      targetThreadId,
      {
        agentId: liveMetaRef.current.agentId,
        modelRef: liveMetaRef.current.modelRef,
        reasoningEffort: liveMetaRef.current.reasoningEffort,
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
    presentedLiveIds.current.clear();
    // Persist any buffered deltas from the previous active thread before switching away.
    const prevThreadId = activeThreadIdRef.current;
    if (prevThreadId !== threadId) {
      setInput('');
      setAttachments([]);
    }
    if (prevThreadId && prevThreadId !== threadId && messagesRef.current.length > 0) {
      flushDeltas();
      persistLiveThread(prevThreadId, messagesRef.current);
    }

    syncedThreadIdRef.current = threadId;
    syncedReloadNonceRef.current = reloadNonce;

    // Leaving a thread ends this panel's claim on its run: close the stream (always unsubscribes) and forget the cursor.
    subscription.close();
    runCursor.reset();
    latestRunRef.current = null;
    activeRunIdRef.current = null;
    deltaBatcher.cancel();
    pendingRequest.current = null;
    pendingPrependScrollRef.current = null;
    setIsAwayFromBottom(false);
    stick.reset();
    if (stickTimerRef.current !== null) window.clearTimeout(stickTimerRef.current);
    stickTimerRef.current = null;
    modalPullActiveRef.current = false;
    draftTouched.current = false;
    setLatestRun(null);
    activeThreadIdRef.current = threadId;
    setActiveThreadId(threadId);
    setIsStreaming(false);
    setIsCompacting(false);
    compactingToken.current = null;
    setRunProgress(undefined);
    setActiveRunId(null);
    setActiveToolName(null);
    thinkingRef.current = false;
    setThinkingMs(undefined);
    setErrorBanner(null);
    setLoadThreadError(null);
    setVisibleCount(28);
    setComposerFocused(!threadId);

    const defaults = initialDefaultsRef.current;

    if (!threadId) {
      setLoadingThread(false);
      updateMessages((previous) => (previous.length ? [] : previous));
      setInput('');
      setAttachments([]);
      setAgentId(defaults.initialAgentId);
      setScope(defaults.initialScope);
      setModelRef(defaults.defaultModelRef);
      setReasoningEffort('auto');
      return;
    }

    // Frame-0 synchronous memory hit prevents any blank flash when reopening a thread.
    const memCached = threadCache.getSync(threadId);
    if (memCached) {
      applyLoadedThread(memCached, false);
      setLoadingThread(false);
      if (memCached.latestRun && isRunInProgress(memCached.latestRun.state)) {
        applyRun(memCached.latestRun, false);
        connectRun(memCached.latestRun.runId);
      }
    } else {
      updateMessages((previous) => (previous.length ? [] : previous));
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
        if (isRunInProgress(run.state) && !subscription.isOpenFor(run.runId)) connectRun(run.runId);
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
    updateMessages((prev) => (reconcile && prev.length > 0 && prev[0]?.threadId === t.id ? mergeThreadMessages(prev, t.messages) : t.messages));
    setAgentId(t.agentId || initialDefaultsRef.current.initialAgentId);
    setModelRef(t.modelRef || initialDefaultsRef.current.defaultModelRef);
    setReasoningEffort(t.reasoningEffort ?? 'auto');
    setScope(t.scope || { mode: 'workspace', pageIds: [] });
    if (!draftTouched.current) setInput((previous) => previous || t.draft || '');
  };

  const loadOlderMessages = useCallback(() => {
    if (pendingPrependScrollRef.current) return;
    const el = messageScrollRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const anchor = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]')).find((node) => node.getBoundingClientRect().bottom > top);
    pendingPrependScrollRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop,
      anchor: anchor ? { id: anchor.dataset.messageId!, offset: anchor.getBoundingClientRect().top - top } : undefined };
    setVisibleCount((c) => c + 30);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingPrependScrollRef.current;
    const el = messageScrollRef.current;
    if (!pending || !el) return;
    pendingPrependScrollRef.current = null;
    const anchor = pending.anchor && Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]')).find((node) => node.dataset.messageId === pending.anchor!.id);
    if (anchor && pending.anchor) {
      el.scrollTop += anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - pending.anchor.offset;
      stick.wrote(el.scrollTop);
      return;
    }
    const delta = el.scrollHeight - pending.prevHeight;
    if (delta > 0) {
      el.scrollTop = pending.prevTop + delta;
      stick.wrote(el.scrollTop);
    }
  }, [visibleCount, stick]);

  const hasMessageList = messages.length > 0;
  const isBlankLayout = !hasMessageList && !loadingThread && !loadThreadError;
  useLayoutEffect(() => {
    const panel = chatPanelRef.current;
    const dock = composerDockRef.current;
    const feed = messageScrollRef.current;
    const list = messageListRef.current;
    if (!panel || !dock || !feed || isBlankLayout) return;
    const update = () => {
      const height = `${dock.offsetHeight}px`;
      if (panel.style.getPropertyValue('--chat-dock-height') !== height) {
        panel.style.setProperty('--chat-dock-height', height);
      }
      // Any size change (streamed text, keyboard, taller draft) keeps a bottom-locked reader at the bottom.
      stickToBottom();
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(dock, { box: 'border-box' });
    observer.observe(feed, { box: 'border-box' });
    if (list) observer.observe(list, { box: 'border-box' });
    return () => observer.disconnect();
  }, [hasMessageList, isBlankLayout, stickToBottom]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const tid = activeThreadIdRef.current;
      deltaBatcher.flush();
      if (tid && messagesRef.current.length > 0) persistLiveThread(tid, messagesRef.current);
      subscription.close();
      deltaBatcher.cancel();
      if (stickTimerRef.current !== null) window.clearTimeout(stickTimerRef.current);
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
    const timer = window.setTimeout(() => {
      void offlineStore.write(draftKey, { text: input, attachments, scope, request: pendingRequest.current }).catch(() => {
        if (mounted.current) setErrorBanner('对话草稿未能保存到本机');
      });
    }, 240);
    return () => window.clearTimeout(timer);
  }, [draftHydrated, draftKey, input, attachments, scope]);

  const persistDraftForUpdate = useStableCallback(async () => {
    if (uploadingCount > 0) throw new Error('附件还在上传，完成后再更新');
    if (!draftTouched.current) return;
    if (!input && attachments.length === 0 && !pendingRequest.current) await offlineStore.remove(draftKey);
    else await offlineStore.write(draftKey, { text: input, attachments, scope, request: pendingRequest.current });
  });
  useEffect(() => registerUpdatePreparation(persistDraftForUpdate), [persistDraftForUpdate]);

  // Keep model/scope synced when updated from settings or another panel
  useEffect(() => {
    const updated = (event: Event) => {
      const thread = (event as CustomEvent<ChatThread>).detail;
      if (thread.id === activeThreadIdRef.current) { setModelRef(thread.modelRef); setReasoningEffort(thread.reasoningEffort ?? 'auto'); setScope(thread.scope); }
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

  const syncTextareaMask = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    const mask = computeScrollMask({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (mask === 'none') {
      el.removeAttribute('data-scroll-mask');
    } else if (el.getAttribute('data-scroll-mask') !== mask) {
      el.setAttribute('data-scroll-mask', mask);
    }
  }, []);

  const adjustTextarea = useCallback(
    (el: HTMLTextAreaElement | null) => {
      if (!el) return;
      const prevScrollTop = el.scrollTop;
      const wasAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
      const viewportHeight = Math.round(window.visualViewport?.height ?? window.innerHeight);

      // Measure natural scrollHeight cleanly, then restore scrollTop so editing mid-draft never jumps.
      el.style.height = '0px';
      const naturalHeight = el.scrollHeight;
      const metrics = computeComposerHeight({
        scrollHeight: naturalHeight,
        viewportHeight,
        isBlank: isBlankLayout,
        isExpandedSheet: composerTall,
        isKeyboardOpen,
        compact,
      });

      el.style.height = `${metrics.height}px`;
      el.style.maxHeight = `${metrics.maxHeight}px`;
      el.style.overflowY = metrics.isOverflowing ? 'auto' : 'hidden';

      if (metrics.isOverflowing) {
        if (wasAtBottom && el.selectionStart === el.value.length) {
          el.scrollTop = el.scrollHeight;
        } else {
          el.scrollTop = prevScrollTop;
        }
      } else {
        el.scrollTop = 0;
      }

      syncTextareaMask(el);
      setCanExpandComposer((prev) => (prev === metrics.canOfferExpand ? prev : metrics.canOfferExpand));
      const tallDraft = metrics.height >= 164 || composerTall;
      setIsDraftTall((prev) => (prev === tallDraft ? prev : tallDraft));
    },
    [compact, composerTall, isBlankLayout, isKeyboardOpen, syncTextareaMask]
  );

  useLayoutEffect(() => {
    adjustTextarea(textareaRef.current);
  }, [input, adjustTextarea]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (Math.abs(el.clientWidth - lastWidth) > 1) {
        lastWidth = el.clientWidth;
        adjustTextarea(el);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [adjustTextarea]);

  useEffect(() => {
    if (!input.trim() && composerTall) {
      setComposerTall(false);
    }
  }, [input, composerTall]);

  const focusComposer = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    setComposerFocused(true);
    if (document.activeElement !== el) {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }
  }, []);

  // Entering a fresh blank chat (e.g. tapping Home "万事问 AI", "+ 新建对话", or Page AI)
  // focuses the composer synchronously inside layout so Desktop cursors appear immediately
  // and iOS Safari / mobile browsers preserve the tap gesture to open the keyboard without a second tap.
  useLayoutEffect(() => {
    if (threadId !== null) return;
    focusComposer();
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el && document.activeElement !== el) {
        focusComposer();
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [threadId, focusRequestKey, focusComposer]);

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

  const handleYoutubeImported = useCallback(
    (result: YoutubeTranscriptImportResult) => {
      draftTouched.current = true;
      setAttachments((prev) =>
        prev.some((item) => item.id === result.attachment.id)
          ? prev
          : [...prev, result.attachment],
      );
      const charLabel =
        result.totalChars >= 10_000
          ? `${(result.totalChars / 10_000).toFixed(1)} 万字`
          : `${result.totalChars} 字`;
      const secLabel = result.elapsedMs < 1000 ? `${Math.max(1, result.elapsedMs)}ms` : `${(result.elapsedMs / 1000).toFixed(1)}秒`;
      onNotify(`已读取「${result.video.title}」${result.source === 'gemini_transcription' ? ' AI 转写' : '原字幕'}（${charLabel} · ${secLabel}）`);
    },
    [onNotify],
  );

  const handleQuickExtractYoutubeUrl = useCallback(
    async (videoId: string) => {
      if (extractingYoutubeUrl) return;
      const originEpoch = threadEpochRef.current;
      setExtractingYoutubeUrl(true);
      try {
        const result = await api.importYoutubeTranscript({ videoIdOrUrl: videoId });
        if (!mounted.current || threadEpochRef.current !== originEpoch) return;
        handleYoutubeImported(result);
      } catch (err) {
        if (mounted.current && threadEpochRef.current === originEpoch) {
          onNotify(err instanceof Error ? err.message : '提取 YouTube 原文失败');
        }
      } finally {
        if (mounted.current) setExtractingYoutubeUrl(false);
      }
    },
    [extractingYoutubeUrl, handleYoutubeImported, onNotify],
  );

  const onUiReceipt = useStableCallback((messageId: string, receipt: ToolReceipt) => {
    const target = messagesRef.current.find((m) => m.id === messageId);
    if (target) {
      const next = updateMessages((items) => items.map((m) => m.id === messageId ? { ...m, toolReceipts: [...(m.toolReceipts || []).filter((r) => r.opId !== receipt.opId && (!receipt.uiCardId || r.uiCardId !== receipt.uiCardId)), receipt] } : m));
      persistLiveThread(target.threadId, next);
    }
    onWorkspaceMutated();
  });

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
    // A frame of another thread never touches this panel, and the cursor drops snapshots that are older
    // than what was already applied (whichever transport delivered them) or that follow a terminal state.
    if (run.threadId !== activeThreadIdRef.current || !runCursor.acceptSnapshot(run)) return;
    flushDeltas(); // `existing.content` below must include every delta received so far
    latestRunRef.current = run;
    setLatestRun(run);
    setRunProgress(run.progress);
    const inProgress = isRunInProgress(run.state);
    if (inProgress) presentedLiveIds.current.add(run.assistantMessageId);
    activeRunIdRef.current = inProgress ? run.runId : null;
    if (!inProgress) subscription.close(); // the run is over: really unsubscribe, don't just forget the handle
    setActiveRunId(inProgress ? run.runId : null);
    setIsStreaming(inProgress);
    setErrorBanner(null);
    const status = inProgress ? 'streaming' : run.state === 'completed' ? 'complete' : run.state === 'error' ? 'error' : 'interrupted';
    const shown = messagesRef.current.find((message) => message.id === run.assistantMessageId)?.content;
    const content = keepLongerRunText(shown, run.text); // reply text never gets shorter within a run
    const next: ChatMessage = {
      id: run.assistantMessageId, threadId: run.threadId, role: 'assistant', content,
      status,
      error: run.error, modelRef: run.modelRef, toolReceipts: run.receipts, createdAt: run.startedAt, usage: run.usage,
      contextInfo: run.contextInfo,
    };
    const updated = updateMessages((items) => items.some((message) => message.id === next.id)
      ? items.map((message) => message.id === next.id ? { ...message, ...next } : message)
      : [...items, next]);
    persistLiveThread(
      run.threadId,
      updated,
      inProgress ? 'streaming' : run.state === 'completed' ? 'idle' : run.state === 'error' ? 'error' : 'interrupted',
      inProgress ? { ...run, seq: Math.max(run.seq, runCursor.seq), text: content } : run,
    );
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
    const threadId = activeThreadIdRef.current;
    if (!threadId) return;
    runCursor.follow(runId, threadId);
    activeRunIdRef.current = runId;
    setActiveRunId(runId);
    setIsStreaming(true);
    setRunProgress(undefined);
    setRunConnection('connecting');
    setActiveToolName(null);
    setThinking(undefined);
    // The slot closes any previous stream first. Only the stream that currently owns the panel may write
    // to it, and only for its own run and thread.
    subscription.open(runId, threadId, (token) => subscribeRunEvents(runId, 0, (event) => {
      if (!subscription.isCurrent(token) || event.runId !== runId || event.threadId !== threadId || activeThreadIdRef.current !== threadId) return;
      if (errorBannerRef.current !== null) setErrorBanner(null); // a no-op setState still re-runs the panel body when other updates are pending
      if (event.type === 'delta' && event.delta && event.messageId) {
        if (!runCursor.acceptDelta(runId, event.seq)) return; // duplicate, or already contained in a newer snapshot
        setThinking(undefined);
        queueDelta(event.messageId, event.delta);
        return;
      }
      if (event.type === 'thinking') {
        // Transient heartbeat while the model reasons: "正在思考 · 3 秒".
        if (typeof event.elapsedMs === 'number') setThinking(event.elapsedMs);
        return;
      }
      if (event.type === 'progress' && event.progress) {
        setRunProgress(event.progress);
        return;
      }
      flushDeltas();
      if (!event.run) runCursor.observe(runId, event.seq);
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
        const updated = updateMessages((items) => items.map((message) => message.id === event.messageId
          && !message.toolReceipts?.some((item) => item.opId === receipt.opId)
          ? { ...message, toolReceipts: [...(message.toolReceipts || []), receipt] } : message));
        persistLiveThread(threadId, updated, 'streaming');
        presentReceipt(receipt, true);
      }
    }, (error) => { if (subscription.isCurrent(token)) setErrorBanner(friendlyRunError(error.message)); },
    (state) => { if (subscription.isCurrent(token)) setRunConnection(state); }));
  });

  // When returning from another app, re-check the thread's latest run if no SSE subscription is active
  // (e.g., if the user switched away during initial load or before connectRun attached).
  const resyncThreadOnForeground = useStableCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const tid = activeThreadIdRef.current;
    if (!tid || subscription.active || sendingRef.current) return;
    const epoch = threadEpochRef.current;
    void api.getThreadRun(tid).then(({ run }) => {
      if (!mounted.current || threadEpochRef.current !== epoch || !run) return;
      if (isRunInProgress(run.state)) {
        applyRun(run, false);
        if (!subscription.isOpenFor(run.runId)) connectRun(run.runId);
        return;
      }
      const existing = messagesRef.current.find((m) => m.id === run.assistantMessageId);
      if (!existing || existing.status === 'streaming' || existing.content.length < run.text.length) {
        applyRun(run, false);
      }
    }).catch(() => {});
  });

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') resyncThreadOnForeground();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', resyncThreadOnForeground);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', resyncThreadOnForeground);
    };
  }, [resyncThreadOnForeground]);

  const handleSend = async (
    retryPrompt?: string,
    continuationOf?: string,
    options: { regenerateOf?: string; origin?: AiRunOrigin } = {},
  ): Promise<boolean> => {
    const isComposerSend = retryPrompt === undefined;
    const rawPrompt = (retryPrompt ?? input).trim();
    const prompt = rawPrompt || (isComposerSend && hasYoutubeAttachment ? '请深度解读这个 YouTube 视频的核心内容' : '');
    if (!prompt || isStreaming || sendingRef.current) return false;
    if (isCompacting) { setErrorBanner('正在整理较早上下文，完成后即可发送'); return false; }
    if (isComposerSend && (attachmentsBusy || extractingYoutubeUrl)) {
      setErrorBanner(extractingYoutubeUrl ? '正在提取 YouTube 原文，请稍候' : '附件还在上传或解析，请稍等几秒再发送');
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
    const sendThreadId = activeThreadId;
    const sendDraftKey = draftKey;
    let requestId = '';
    let userId = '';
    let assistantId = '';
    try {
      setErrorBanner(null);
      const sendAttachments = isComposerSend ? attachments.slice() : [];
      const payload = {
        threadId: activeThreadId,
        prompt,
        modelRef,
        reasoningEffort: effectiveEffort,
        agentId,
        scope,
        attachments: sendAttachments,
        continuationOf,
        timeZone: deviceTimeZone(),
        regenerateOf,
        origin: options.origin ?? (isComposerSend ? 'composer' as const : undefined),
      };
      const fingerprint = JSON.stringify(payload);
      requestId = pendingRequest.current?.fingerprint === fingerprint ? pendingRequest.current.id : generateUuid();
      optimisticSends.begin(requestId); // until the server accepts it, its optimistic messages may outlive a cache refresh
      pendingRequest.current = { fingerprint, id: requestId };
      if (isComposerSend) {
        void offlineStore.write(draftKey, { text: input, attachments, scope, request: pendingRequest.current }).catch(() => {});
      }
      userId = regenerateOf ? '' : 'msg-user-' + requestId;
      assistantId = 'msg-assistant-' + requestId;
      presentedLiveIds.current.add(assistantId);
      const now = new Date().toISOString();
      captureComposerPlacement();
      stick.engage(); // sending is an explicit "take me to the newest text"
      setIsStreaming(true);
      updateMessages((items) => [
        // Regenerate replaces the old reply in place: hide it and reuse its question.
        ...items
          .filter((message) => message.id !== userId && message.id !== assistantId)
          .map((message) => (regenerateOf && message.id === regenerateOf ? { ...message, supersededBy: assistantId } : message)),
        ...(regenerateOf ? [] : [{ id: userId, threadId: activeThreadId || 'pending', role: 'user' as const, content: prompt, status: 'complete' as const, attachments: sendAttachments, createdAt: now }]),
        { id: assistantId, threadId: activeThreadId || 'pending', role: 'assistant', content: '', status: 'streaming', modelRef, toolReceipts: [], createdAt: now },
      ]);

      let started: { runId: string; threadId: string; userMessageId: string; assistantMessageId: string };
      try {
        started = await api.startAiRun({ ...payload, requestId });
      } catch (firstError) {
        // If iOS suspended the app mid-send, wait for foreground and re-submit the same idempotent requestId.
        const isTransient = !(firstError instanceof ApiError);
        if (!isTransient) throw firstError;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          await new Promise<void>((resolve) => {
            const finish = () => {
              document.removeEventListener('visibilitychange', onVis);
              window.removeEventListener('pageshow', finish);
              resolve();
            };
            const onVis = () => {
              if (document.visibilityState === 'visible') finish();
            };
            document.addEventListener('visibilitychange', onVis);
            window.addEventListener('pageshow', finish);
          });
        } else {
          await new Promise((r) => window.setTimeout(r, 350));
        }
        started = await api.startAiRun({ ...payload, requestId });
      }
      // The server owns the request now. Settle the outbox whether or not this panel is still on screen:
      // the crash-safety copy of the prompt must not outlive the send and resurface in the next blank chat.
      optimisticSends.ack(requestId);
      if (isComposerSend) void settleSentDraft(offlineStore, sendDraftKey, requestId);
      // A background run still needs to appear in history if navigation unmounted this panel.
      onWorkspaceMutated();
      if (!mounted.current || threadEpochRef.current !== sendEpoch) return false;
      activeThreadIdRef.current = started.threadId;
      syncedThreadIdRef.current = started.threadId;
      syncedReloadNonceRef.current = reloadNonce;
      setActiveThreadId(started.threadId);
      const updated = updateMessages((items) => items.map((message) => message.id === userId || message.id === assistantId ? { ...message, threadId: started.threadId } : message));
      persistLiveThread(started.threadId, updated, 'streaming');
      pendingRequest.current = null;
      if (isComposerSend) {
        draftTouched.current = false;
        setInput('');
        setAttachments([]);
        setComposerTall(false);
        // Keep the active textarea and keyboard alive through the first-send placement transition.
        setComposerFocused(document.activeElement === textareaRef.current);
      }
      onThreadChanged(started.threadId);
      connectRun(started.runId);
      return true;
    } catch (error) {
      // The send is dead. Whatever the panel is showing now, the cached copy of this thread must forget the
      // optimistic prompt/reply (and un-hide the reply a regenerate had superseded).
      optimisticSends.fail(requestId);
      if (sendThreadId) threadCache.discardOptimisticSend(sendThreadId, [userId, assistantId], regenerateOf);
      if (!mounted.current || threadEpochRef.current !== sendEpoch) return false;
      setIsStreaming(false);
      activeRunIdRef.current = null;
      setActiveRunId(null);
      setErrorBanner(friendlyRunError(error instanceof Error ? error.message : '发送失败'));
      updateMessages((items) => items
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
      const updated = updateMessages((prev) => prev.map((m) =>
        m.id === messageId
          ? {
              ...m,
              ...(res.message ? { content: res.message.content } : {}),
              toolReceipts: (m.toolReceipts || []).map((r) =>
                r.opId === receipt.opId ? res.receipt : r
              ),
            }
          : m
      ));
      persistLiveThread(activeThreadIdRef.current, updated);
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
    if (!activeThreadId || messages.length <= 2 || isCompacting || isStreaming) return;
    setIsCompacting(true);
    compactingStartedAt.current = new Date().toISOString();
    const token = Symbol(); compactingToken.current = token;
    const epoch = threadEpochRef.current;
    try {
      const compacted = await api.compactThread(activeThreadId);
      threadCache.replaceExact(compacted);
      if (epoch === threadEpochRef.current) updateMessages(() => compacted.messages);
      onNotify('已整理较早上下文，原聊天和最近原文均已保留');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '压缩失败');
    } finally {
      if (compactingToken.current === token) { compactingToken.current = null; setIsCompacting(false); }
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
  // The server resolves exact reversible targets; irreversible actions retain their confirmation card.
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

  // Dual-state composer:
  // Compact single-row Liquid Glass pill while reading; expands into rounded card when typing/blank
  const composerExpanded =
    isBlank ||
    composerFocused ||
    Boolean(input.trim()) ||
    attachments.length > 0 ||
    scope.pageIds.length > 0 ||
    Boolean(scope.selection);

  const captureComposerPlacement = useComposerPlacement(composerSurfaceRef, isBlank, isKeyboardOpen);

  const lastVisibleMessageId = visibleMessages[visibleMessages.length - 1]?.id ?? null;

  // Thread entry and a new message: the feed starts locked to the bottom (`stick.reset()` / `stick.engage()`),
  // and every later size change is handled by the resize observer above.
  useLayoutEffect(() => {
    if (visibleMessages.length === 0 || pendingPrependScrollRef.current) return;
    stickToBottom();
  }, [activeThreadId, reloadNonce, visibleMessages.length, lastVisibleMessageId, stickToBottom]);

  return (
    <div
      ref={chatPanelRef}
      data-glass-backdrop=""
      style={{ ['--surface-canvas' as string]: 'var(--surface-home)' }}
      className="relative flex-1 flex flex-col h-full min-h-0 bg-[var(--surface-home)] text-[#191919] dark:text-[#EBEBEB]"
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
        className="notion-top-fade notion-top-fade-home pointer-events-none absolute inset-x-0 top-0 z-20 px-4 pb-3.5 flex items-center justify-between gap-2 touch-pan-y"
        style={{ paddingTop: compact ? '10px' : 'calc(var(--safe-top) + var(--top-clearance, 10px))' }}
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
        <div aria-hidden="true" className="notion-safe-top-shield notion-safe-top-shield-home" />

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

          {/* AI assistant switcher pill */}
          <NotionGlassButton
            variant="header"
            onClick={() => setShowAgentSheet(true)}
            aria-label="切换 AI 助手"
            className="h-10 px-3.5 rounded-full inline-flex items-center gap-2 text-[15px] font-medium text-[#191919] dark:text-[#EBEBEB] min-w-0"
          >
            <span className="relative z-10 flex items-center gap-2 min-w-0">
              <AgentAvatarBadge
                icon={activeAgent?.icon}
                size={21}
                mood={headerMood}
                className="shrink-0"
              />
              <span className="truncate max-w-[140px]">{activeAgent?.name || 'AI 助手'}</span>
              <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#8F8E8A]" />
            </span>
          </NotionGlassButton>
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
          stick.scrolled(el.scrollTop, el.scrollHeight - el.scrollTop - el.clientHeight, performance.now());
          stickToBottom(); // a deferred re-stick (momentum still running) or a jump-button refresh
          if (!stick.following && el.scrollTop < 120 && messageWindow.hiddenCount > 0) {
            loadOlderMessages();
          }
        }}
        onTouchStart={(e) => {
          stick.touchStart(performance.now());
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
          stick.touchEnd(performance.now());
          stickToBottom(); // re-sticks once momentum has gone quiet, if the reader is still at the bottom
          if (modalPullActiveRef.current) {
            modalPullActiveRef.current = false;
            modalPullHandlers?.onTouchEnd(e);
          }
        }}
        onTouchCancel={(e) => {
          stick.touchEnd(performance.now());
          stickToBottom();
          if (modalPullActiveRef.current) {
            modalPullActiveRef.current = false;
            modalPullHandlers?.onTouchCancel(e);
          }
        }}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) stick.userMotion(performance.now()); // scrollbar drag / empty area
        }}
        className="notion-scroll flex-1 flex flex-col px-4 sm:px-6"
        onWheel={() => {
          stick.userMotion(performance.now());
          stickToBottom();
        }}
        style={{
          overflowAnchor: 'none',
          paddingTop: compact ? '62px' : 'calc(var(--safe-top) + var(--top-clearance, 10px) + 56px)',
          paddingBottom: isBlank ? '0px' : 'calc(var(--chat-dock-height, var(--dock-bottom) + 72px) + 8px)',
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
          /* Pure serene whitespace when empty; the centered Muse avatar + composer stage floats cleanly above */
          <div className="flex-1" aria-hidden="true" />
        ) : (
          <div ref={messageListRef} className="max-w-[720px] w-full mx-auto space-y-5 pb-4">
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
                  <div key={msg.id} data-message-id={msg.id} className="notion-msg-item">
                    <CompactedMessage msg={msg} />
                  </div>
                );
              }
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} data-message-id={msg.id} className="notion-msg-item">
                    <UserMessage msg={msg} />
                  </div>
                );
              }
              return (
                <div key={msg.id} data-message-id={msg.id} className={presentedLiveIds.current.has(msg.id) ? undefined : 'notion-msg-item'}>
                  <AssistantMessage
                    pages={pages}
                    onUiReceipt={onUiReceipt}
                    msg={msg}
                    activeToolName={isMsgStreaming ? activeToolName : null}
                    elapsedMs={isMsgStreaming ? undefined : msgDurations[msg.id]}
                    thinkingElapsedMs={isMsgStreaming ? thinkingMs : undefined}
                    progress={isMsgStreaming ? runProgress : undefined}
                    connection={isMsgStreaming ? runConnection : undefined}
                    runStartedAt={isMsgStreaming && latestRun?.assistantMessageId === msg.id ? latestRun.startedAt : msg.createdAt}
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
            {isCompacting && (
              <div data-ai-manual-compaction="">
                <AiThinkingActivity section="trace" isStreaming hasContent={false} activeToolName={null} receipts={[]}
                  progress={{ phase: 'compacting', since: compactingStartedAt.current }} runStartedAt={compactingStartedAt.current}
                  hasBoundPages={hasBoundPages} onOpenPage={onOpenPageStable} onUndoReceipt={() => {}} onConfirmTool={() => {}} />
              </div>
            )}
          </div>
        )}
      </main>

      {/* Error banner above floating composer when thread has messages */}
      {errorBanner && !isBlank && (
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

      {/* Adaptive Composer: Muse-style centered stage (avatar directly above composer) when blank; floating bottom dock once conversation starts */}
      {isAwayFromBottom && !isBlank && hasMessageList && (
        <button
          type="button"
          data-scroll-to-bottom=""
          aria-label="回到底部"
          title="回到底部"
          onClick={jumpToBottom}
          style={{
            bottom: errorBanner
              ? 'calc(var(--chat-dock-height, var(--dock-bottom) + 72px) + 56px)'
              : 'calc(var(--chat-dock-height, var(--dock-bottom) + 72px) + 12px)',
          }}
          className="notion-press absolute z-30 left-1/2 -translate-x-1/2 w-9 h-9 rounded-full border border-black/[0.08] dark:border-white/[0.12] bg-white/92 dark:bg-[#282826]/92 backdrop-blur-md shadow-[0_4px_16px_rgba(0,0,0,0.08)] dark:shadow-[0_4px_18px_rgba(0,0,0,0.32)] flex items-center justify-center transition-colors hover:bg-white dark:hover:bg-[#323230] text-[#37352F] dark:text-[#EBEBEB]"
        >
          <ArrowDown className="w-4 h-4" strokeWidth={2.1} />
        </button>
      )}
      <div
        ref={composerDockRef}
        data-glass-skip=""
        data-muse-stage={isBlank ? '' : undefined}
        className={
          isBlank
            ? 'pointer-events-none absolute inset-0 z-10 flex flex-col items-center px-4 sm:px-6'
            : 'notion-bottom-fade pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3.5 sm:px-5 pt-6'
        }
        style={
          isBlank
            ? {
                paddingTop: compact ? '60px' : 'calc(var(--safe-top) + var(--top-clearance, 10px) + 56px)',
                paddingBottom: isKeyboardOpen
                  ? 'calc(var(--dock-bottom) + 8px)'
                  : 'calc(var(--dock-bottom) + 6vh)',
              }
            : { paddingBottom: 'var(--dock-bottom)' }
        }
      >
        <div
          className={
            isBlank
              ? 'my-auto w-full max-w-[660px] flex flex-col items-center'
              : 'w-full'
          }
        >
          {isBlank && (
            <div
              className={`notion-muse-avatar pointer-events-auto flex justify-center transition-[margin,transform] duration-200 ease-out ${
                isDraftTall || isKeyboardOpen ? 'mb-3.5 scale-[0.86]' : 'mb-6 sm:mb-7'
              }`}
            >
              <button
                type="button"
                onClick={() => setShowAvatarSheet(true)}
                aria-label="更换 AI 助手头像"
                title="点击更换 AI 助手头像"
                className="group inline-flex items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-[#2383E2]"
              >
                <AgentAvatarBadge
                  icon={activeAgent?.icon}
                  size={compact ? 68 : 76}
                  mood="idle"
                  interactive
                  className="shrink-0"
                />
              </button>
            </div>
          )}

        <div
          ref={composerSurfaceRef}
          data-expanded={composerExpanded ? '' : undefined}
          data-muse-blank={isBlank ? '' : undefined}
          data-composer-tall={composerTall ? '' : undefined}
          data-glass-static=""
          data-ui-composer
          onTouchStart={(e) => {
            // Isolate touch scrolling inside long drafts from parent pull-to-dismiss gestures
            e.stopPropagation();
          }}
          onClick={(e) => {
            const target = e.target as Element | null;
            if (!target?.closest('button, a, input, textarea')) {
              focusComposer();
            }
          }}
          className={`notion-glass notion-composer pointer-events-auto w-full mx-auto cursor-text ${
            isBlank ? 'max-w-[660px]' : 'max-w-[720px]'
          }`}
        >
          {/* Removable Context Scope & Attachments Row */}
          {(scope.pageIds.length > 0 || scope.selection || attachments.length > 0 || uploadingCount > 0 || Boolean(pendingDraftYoutubeId)) && (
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

              {attachments.map((att) => {
                const isYoutube = isYoutubeTranscriptFileName(att.name);
                const label = isYoutube ? displayYoutubeAttachmentName(att.name) : att.name;
                return (
                  <span
                    key={att.id}
                    className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[12.5px] ${
                      isYoutube
                        ? 'max-w-[240px] bg-[#FF0033]/[0.08] dark:bg-[#FF4E45]/[0.14] text-[#191919] dark:text-[#EBEBEB]'
                        : 'max-w-[180px] bg-[#F4F4F3] dark:bg-[#323230]'
                    }`}
                  >
                    {isYoutube ? (
                      <Youtube className="w-3.5 h-3.5 shrink-0 text-[#E62117] dark:text-[#FF5A52]" />
                    ) : (
                      <Paperclip className="w-3 h-3 shrink-0" />
                    )}
                    <span className="truncate">{label}</span>
                    {(att.parseStatus === 'uploaded' || att.parseStatus === 'parsing') && (
                      <span aria-label="附件解析中" title="解析中，完成后才能发送">解析中…</span>
                    )}
                    {att.parseStatus === 'failed' && <>
                      <button type="button" className="shrink-0 text-amber-700 dark:text-amber-300" aria-label={`查看 ${label} 解析失败原因`}
                        onClick={() => onNotify(att.parseError || '没有提取到正文，请换用带文字的文件')}>解析失败</button>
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
                    </>}
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                      aria-label={`移除附件 ${label}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                );
              })}

              {pendingDraftYoutubeId && (
                <button
                  type="button"
                  disabled={extractingYoutubeUrl}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleQuickExtractYoutubeUrl(pendingDraftYoutubeId)}
                  className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-[#FF0033]/10 hover:bg-[#FF0033]/15 text-[12.5px] font-medium text-[#D91B1B] dark:text-[#FF6B63] transition-colors disabled:opacity-60"
                >
                  {extractingYoutubeUrl ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <Youtube className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{extractingYoutubeUrl ? '正在提取 YouTube 原文…' : '立即提取 YouTube 原文'}</span>
                </button>
              )}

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
            enterKeyHint={
              typeof window !== 'undefined' &&
              window.matchMedia?.('(pointer: coarse)').matches &&
              window.innerWidth < 768
                ? 'enter'
                : 'send'
            }
            placeholder={
              isBlank
                ? youtubeEnabled
                  ? '输入视频关键词、粘贴 YouTube 链接，或直接提问'
                  : ''
                : youtubeEnabled
                ? composerExpanded
                  ? '探讨视频内容、粘贴 YouTube 链接，或点视频图标搜索'
                  : '继续探讨或粘贴 YouTube 链接…'
                : isDialogueAgent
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
            onScroll={(e) => syncTextareaMask(e.currentTarget)}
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
              const composing = isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229;
              if (e.key === 'Enter' && !composing) {
                if (e.metaKey || e.ctrlKey) {
                  e.preventDefault();
                  void handleSend();
                  return;
                }
                const isTouchPhone =
                  typeof window !== 'undefined' &&
                  window.matchMedia?.('(pointer: coarse)').matches &&
                  window.innerWidth < 768;
                if (!e.shiftKey && !isTouchPhone) {
                  e.preventDefault();
                  void handleSend();
                }
              }
            }}
            className={`notion-composer-input w-full bg-transparent resize-none text-[16px] leading-[1.55] py-0.5 px-0.5 text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#9B9A97] dark:placeholder:text-[#8A8883] focus:outline-none ${
              composerExpanded ? '' : 'whitespace-nowrap overflow-hidden text-ellipsis'
            }`}
          />

          {/* Row 2: Left (+, @, YouTube for deep-read agent, Expand/Collapse when long) & Right (Model Selector, Notion Blue Send/Stop) */}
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
            {youtubeEnabled && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setShowYoutubePicker(true)}
                aria-label="搜索或导入 YouTube 视频原文"
                title="搜索或导入 YouTube 视频原文"
                className="notion-composer-reference w-8 h-8 rounded-full flex items-center justify-center text-[#D91B1B] dark:text-[#FF5A52] hover:bg-[#FF0033]/10 transition-colors"
              >
                <Youtube className="w-[18px] h-[18px]" />
              </button>
            )}
            {canExpandComposer && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setComposerTall((v) => !v);
                  focusComposer();
                }}
                aria-label={composerTall ? '收起输入框' : '展开输入框'}
                title={composerTall ? '收起输入框' : '展开输入框'}
                className={`notion-composer-reference w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
                  composerTall
                    ? 'text-[#2383E2] bg-[#2383E2]/10'
                    : 'text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08]'
                }`}
              >
                {composerTall ? <Minimize2 className="w-[15px] h-[15px]" /> : <Maximize2 className="w-[15px] h-[15px]" />}
              </button>
            )}
          </div>

          <div className="notion-composer-send flex items-center gap-1 min-w-0">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setShowModelSheet((open) => !open)}
              ref={modelButtonRef}
              aria-haspopup="dialog"
              aria-expanded={showModelSheet}
              aria-label="选择 AI 模型"
              className="h-8 px-2 rounded-full flex items-center gap-1 text-[13.5px] text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] whitespace-nowrap"
            >
              {selectedModel && <ModelIcon model={selectedModel} size={17} />}
              <span className="max-w-[115px] truncate">
                {selectedModel ? selectedModel.label : modelRef || '选择模型'}
              </span>
              {effectiveEffort !== 'auto' && <span className="text-[11px] text-[#8E8D89]">{EFFORT_LABELS[effectiveEffort]}</span>}
              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
            </button>

            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={isStreaming ? handleStop : () => void handleSend()}
              disabled={!isStreaming && ((!input.trim() && !hasYoutubeAttachment) || attachmentsBusy || extractingYoutubeUrl)}
              aria-label={isStreaming ? '停止生成' : attachmentsBusy || extractingYoutubeUrl ? '处理中，稍后发送' : '发送消息'}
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

        {/* Inline error banner directly beneath centered Muse composer when blank */}
        {errorBanner && isBlank && (
          <div
            role="alert"
            className="pointer-events-auto mt-3 w-full max-w-[660px] px-3.5 py-2.5 rounded-xl bg-red-500/12 backdrop-blur-md border border-red-500/25 text-red-500 text-[13.5px] flex items-center justify-between gap-2"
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
        </div>
      </div>

      {/* Chat Overflow Menu (···) */}
      <ActionSheet open={showChatMenu} title="对话选项" onClose={() => setShowChatMenu(false)}>
        <div className="space-y-0.5 px-1 pb-1">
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
              disabled={isStreaming || isCompacting}
              onClick={() => {
                setShowChatMenu(false);
                void handleCompact();
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Layers className="w-[18px] h-[18px] text-[#787774]" />
              <span>{isCompacting ? '正在整理上下文' : '整理较早上下文'}</span>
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
            const agHasYoutube = isYoutubeEnabledForAgent(ag);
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
                  <AgentAvatarBadge icon={ag.icon} size={28} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[15px] font-medium truncate">{ag.name}</span>
                    {agHasYoutube && (
                      <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-[#FF0033]/10 text-[#D91B1B] dark:text-[#FF6B63] text-[10.5px] font-medium leading-none">
                        YouTube
                      </span>
                    )}
                  </div>
                  <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] truncate">
                    {ag.description || (agIsDialogue ? '只聊天；需要时把内容存成新笔记，不会改已有页面' : '可以搜索、新建、修改和整理你的所有页面')}
                  </div>
                </div>
                {ag.id === agentId && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
              </button>
            );
          })}

          <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />
          <button
            type="button"
            onClick={() => {
              setShowAgentSheet(false);
              setShowAvatarSheet(true);
            }}
            className="w-full p-2.5 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span className="w-9 h-9 rounded-full bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
              <NotionAiAvatar avatar={effectiveAiAvatar} size={28} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="text-[15px] font-medium truncate">更换 AI 助手头像</div>
              <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] truncate">
                当前：{getAiAvatarMeta(effectiveAiAvatar).name} · 9 款灵动形象可选
              </div>
            </div>
          </button>
        </div>
      </ActionSheet>

      {/* Quick AI Avatar Picker Sheet */}
      <AiAvatarPickerSheet
        open={showAvatarSheet}
        value={effectiveAiAvatar}
        onSelect={handleSelectAiAvatar}
        onClose={() => setShowAvatarSheet(false)}
      />

      {showModelSheet && <ModelMenu anchor={modelButtonRef.current} providers={providers} value={modelRef} effort={effectiveEffort}
        onClose={() => setShowModelSheet(false)}
        onOpenSettings={onOpenSettings ? () => { setShowModelSheet(false); onOpenSettings(); } : undefined}
        onModel={(id) => {
          if (id !== modelRef && messages.length > 8) onNotify('已切换模型。已有摘要会继续复用，新模型的缓存和单价可能不同。');
          setModelRef(id); setReasoningEffort('auto'); setShowModelSheet(false);
          if (activeThreadId) void api.updateThread(activeThreadId, { modelRef: id, reasoningEffort: 'auto' }).catch((error) => onNotify(error instanceof Error ? error.message : '模型设置未保存'));
        }}
        onEffort={(effort) => {
          setReasoningEffort(effort);
          if (activeThreadId) void api.updateThread(activeThreadId, { reasoningEffort: effort }).catch((error) => onNotify(error instanceof Error ? error.message : '思考强度未保存'));
        }}
      />}

      {/* @ Context Page Picker Sheet */}
      <ActionSheet
        open={showPagePicker}
        title="引用页面"
        subtitle="AI 会参考选中页面的内容"
        onClose={() => setShowPagePicker(false)}
      >
        <div className="space-y-0.5 p-1">
          {showPagePicker && pages.map((p) => {
            const selected = scope.pageIds.includes(p.id);
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => toggleScopePage(p.id)}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-2 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <PageIcon icon={p.icon} />
                  <span className="text-[15px] truncate">{p.title || '无标题'}</span>
                </div>
                {selected && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
              </button>
            );
          })}
        </div>
      </ActionSheet>

      {youtubeEnabled && (
        <YoutubePickerSheet
          open={showYoutubePicker}
          onClose={() => setShowYoutubePicker(false)}
          attachedVideoIds={attachedYoutubeIds}
          onImported={handleYoutubeImported}
        />
      )}
    </div>
  );
};
