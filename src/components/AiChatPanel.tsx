import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  Clock,
  Copy,
  ExternalLink,
  Feather,
  FileInput,
  FileText,
  FolderKanban,
  Globe,
  Layers,
  Loader2,
  Maximize2,
  Menu,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Paperclip,
  Plus,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Sparkles,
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
  OutputStyle,
  ReasoningEffort,
  Page,
  PersonalAgent,
  ProviderMetadata,
  RulePreset,
  ToolReceipt,
  WebSearchMode,
  WebSearchSettingsSummary,
  WebSourceCitation,
  WorkspaceProject,
  YoutubeTranscriptImportResult,
} from '../types/workspace';
import { api, ApiError, subscribeRunEvents } from '../lib/api';
import { deviceTimeZone } from '../lib/aiStream';
import type { RunConnection } from '../lib/aiProgress';
import { offlineStore } from '../lib/offlineStore';
import { registerUpdatePreparation } from '../lib/pwaUpdates';
import { PageIcon } from './PageIcon';
import { computeVisibleMessageWindow, mergeThreadMessages, threadCache } from '../lib/workspaceCache';
import {
  AgentAvatarBadge,
  NotionAiAvatar,
  NotionComposeIcon,
  useGlobalAiAvatar,
  type NotionAiMood,
} from './NotionIcons';
import { ClaudeMark } from './ClaudeMark';
import { ClaudeGhostIcon, ClaudeMenuIcon } from './ClaudeIcons';
import {
  DEFAULT_STYLE_ID,
  STYLE_WRITE_MODE_LABELS,
  WRITE_POLICY_LABELS,
  resolveOutputStyle,
} from '../lib/workspaceRules';
import { getAiAvatarMeta, setGlobalAiAvatar, type AiAvatarId } from '../lib/aiAvatar';
import { AiAvatarPickerSheet } from './AiAvatarPicker';
import { AiThinkingActivity } from './AiThinkingActivity';
import { UiMessageContext } from '../lib/generatedUiContext';
import { uiMessageAsMarkdown } from '../lib/generatedUi';
import { StreamingMarkdown } from './Markdown';
import { INSERT_MARKDOWN_EVENT } from '../editor/pagesRegistry';
import { parseMarkdownToBlocks, sanitizeHref } from '../lib/workspaceLogic';
import { useStableCallback } from '../lib/hooks';
import { generateUuid } from '../lib/uuid';
import { useKeyboardOpen } from '../lib/viewport';
import { useComposerPlacement } from '../hooks/useComposerPlacement';
import { useStickToBottom } from '../hooks/useStickToBottom';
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

const WEB_SEARCH_MODE_LABELS: Record<WebSearchMode, { short: string; label: string; hint: string }> = {
  auto: { short: '自动联网', label: '自动联网', hint: '需要时自动搜索最新资料' },
  force: { short: '强制联网', label: '强制联网', hint: '本轮优先检索互联网来源' },
  deep_research: { short: '深度研究', label: '深度研究', hint: '多轮搜索、阅读原文并交叉核验' },
  off: { short: '关闭联网', label: '关闭联网', hint: '仅用模型能力与个人工作区' },
};

function collectMessageCitations(msg: ChatMessage): WebSourceCitation[] {
  const seen = new Map<string, WebSourceCitation>();
  const add = (c: WebSourceCitation) => {
    if (!c?.url) return;
    const prev = seen.get(c.url);
    if (!prev) {
      seen.set(c.url, c);
    } else if (c.readFull && !prev.readFull) {
      seen.set(c.url, { ...prev, ...c, readFull: true });
    }
  };
  for (const c of msg.citations || []) add(c);
  for (const r of msg.toolReceipts || []) {
    for (const c of r.citations || []) add(c);
  }
  return Array.from(seen.values());
}

function appendCitationsMarkdown(body: string, citations: WebSourceCitation[]): string {
  if (!citations.length) return body;
  const lines = citations.map((c) => {
    const safeUrl = sanitizeHref(c.url);
    const title = (c.title || c.domain || c.url).replace(/[\[\]]/g, '');
    const meta = [c.domain, c.publishedDate].filter(Boolean).join(' · ');
    return safeUrl ? `- [${title}](${safeUrl})${meta ? ` (${meta})` : ''}` : `- ${title}`;
  });
  return `${body.trimEnd()}\n\n### 参考来源\n${lines.join('\n')}`;
}

const SourcesSection = memo(function SourcesSection({ citations }: { citations: WebSourceCitation[] }) {
  const [expanded, setExpanded] = useState(false);
  if (!citations.length) return null;
  const readCount = citations.filter((c) => c.readFull).length;

  return (
    <div className="pt-0.5" data-web-citations="">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full bg-black/[0.04] dark:bg-white/[0.06] hover:bg-black/[0.07] dark:hover:bg-white/[0.1] text-[12.5px] text-[#5A5956] dark:text-[#ABA9A4] transition-colors"
      >
        <Globe className="w-3.5 h-3.5 shrink-0" />
        <span>
          参考来源 · {citations.length}
          {readCount > 0 ? `（已读原文 ${readCount}）` : ''}
        </span>
        <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {expanded && (
        <div className="mt-2 rounded-[14px] border border-black/[0.075] dark:border-white/[0.09] bg-black/[0.02] dark:bg-white/[0.03] divide-y divide-black/[0.05] dark:divide-white/[0.06] overflow-hidden">
          {citations.map((c) => {
            const safeUrl = sanitizeHref(c.url);
            return (
              <a
                key={c.id || c.url}
                href={safeUrl || '#'}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  if (!safeUrl) e.preventDefault();
                }}
                className="flex items-start justify-between gap-3 px-3 py-2.5 hover:bg-black/[0.03] dark:hover:bg-white/[0.045] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-medium text-[#191919] dark:text-[#EBEBEB] line-clamp-1">
                    {c.title || c.domain}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[#787774] dark:text-[#9B9A97]">
                    <span className="truncate max-w-[200px]">{c.domain}</span>
                    {c.publishedDate && <span>· {c.publishedDate}</span>}
                    {c.readFull && (
                      <span className="text-[#2E7D52] dark:text-[#66C28F] font-medium">· 已读原文</span>
                    )}
                  </div>
                  {c.snippet && (
                    <div className="mt-1 text-[12px] text-[#787774] dark:text-[#9B9A97] line-clamp-2">
                      {c.snippet}
                    </div>
                  )}
                </div>
                <ExternalLink className="w-3.5 h-3.5 shrink-0 mt-1 text-[#A5A4A0]" />
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
});

const CompactedMessage = memo(function CompactedMessage({ msg }: { msg: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="p-3.5 rounded-2xl bg-[#F4F4F3] dark:bg-[#242422] border border-black/[0.06] dark:border-white/[0.07] text-[13.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[#787774] dark:text-[#ABA9A4]">{msg.content}</span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="shrink-0 text-[12.5px] text-[var(--accent-brand)] hover:underline"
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
      <div className="notion-chat-text max-w-[84%] rounded-[18px] px-4 py-2.5 bg-[#EFECE6] dark:bg-[#333330] text-[#141413] dark:text-[#ECEBE6] whitespace-pre-wrap break-words">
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

      {(() => {
        const citations = collectMessageCitations(msg);
        return citations.length > 0 ? <SourcesSection citations={citations} /> : null;
      })()}

      {msg.status === 'complete' && msg.content && (
        <div className="flex items-center gap-1 -ml-1.5 text-[#9B9A97]">
          <button
            type="button"
            onClick={() =>
              onCopy(appendCitationsMarkdown(uiMessageAsMarkdown(msg.content), collectMessageCitations(msg)))
            }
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
              onClick={() =>
                onInsert(appendCitationsMarkdown(uiMessageAsMarkdown(msg.content), collectMessageCitations(msg)))
              }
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
              className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--accent-brand)] hover:underline"
            >
              去设置
            </button>
          )}
          {(onContinue || onRegenerate) && (
            <button
              type="button"
              onClick={onContinue || onRegenerate}
              className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--accent-brand)] hover:underline"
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

export interface PendingQuickAction {
  dispatchId: string;
  presetId: string;
  pageId: string;
  pageTitle?: string;
  nonce: number;
}

interface QueuedDispatch {
  label: string;
  prompt: string;
  scopeOverride?: ContextScope;
  presetIdOverride?: string | null;
}

interface AiChatPanelProps {
  threadId: string | null; // null = fresh blank composer (not persisted until first send)
  initialScope: ContextScope;
  initialAgentId: string;
  initialModelRef?: string | null;
  initialWebSearchMode?: WebSearchMode | null;
  defaultModelRef: string;
  webSearchSettings?: WebSearchSettingsSummary;
  pages: Page[];
  agents: PersonalAgent[];
  providers: ProviderMetadata[];
  projects?: WorkspaceProject[];
  activeProjectId?: string | null;
  onChangeProject?: (projectId: string | null) => void;
  onOpenProject?: (projectId: string) => void;
  rulePresets?: RulePreset[];
  initialPresetId?: string | null;
  outputStyles?: OutputStyle[];
  initialStyleId?: string | null;
  onOpenRulesHub?: () => void;
  onOpenSidebar?: () => void;
  showSidebarToggle?: boolean;
  onToggleSplitNote?: () => void;
  hasSplitNoteOpen?: boolean;
  pendingQuickAction?: PendingQuickAction | null;
  onQuickActionConsumed?: (dispatchId: string) => void;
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
  /** Optional initial prompt submitted from the Chats list bottom pill bar. */
  pendingInitialPrompt?: { dispatchId: string; text: string; nonce: number } | null;
  onInitialPromptConsumed?: (dispatchId: string) => void;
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
  initialModelRef = null,
  initialWebSearchMode = null,
  defaultModelRef,
  webSearchSettings,
  pages,
  agents,
  providers,
  projects = [],
  activeProjectId = null,
  onChangeProject,
  onOpenProject,
  rulePresets = [],
  initialPresetId = null,
  outputStyles = [],
  initialStyleId = null,
  onOpenRulesHub,
  onOpenSidebar,
  showSidebarToggle = false,
  onToggleSplitNote,
  hasSplitNoteOpen = false,
  pendingQuickAction = null,
  onQuickActionConsumed,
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
  pendingInitialPrompt = null,
  onInitialPromptConsumed,
}) => {
  const globalAiAvatar = useGlobalAiAvatar();
  const effectiveAiAvatar = propAiAvatar ?? globalAiAvatar;
  const initialCachedThread = threadId ? threadCache.getSync(threadId) : undefined;
  const [activeThreadId, setActiveThreadId] = useState<string | null>(threadId);
  const [messages, setMessages] = useState<ChatMessage[]>(() => initialCachedThread?.messages ?? []);
  const [loadingThread, setLoadingThread] = useState<boolean>(() => Boolean(threadId && !initialCachedThread));
  const [loadThreadError, setLoadThreadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [visibleCount, setVisibleCount] = useState(28);
  const [input, setInput] = useState(() => initialCachedThread?.draft || '');
  const [agentId, setAgentId] = useState(() => initialCachedThread?.agentId || initialAgentId);
  const [modelRef, setModelRef] = useState(() => initialCachedThread?.modelRef || initialModelRef || defaultModelRef);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => initialCachedThread?.reasoningEffort ?? 'auto');
  const [projectId, setProjectId] = useState<string | null>(() => initialCachedThread?.projectId ?? activeProjectId ?? null);
  const [styleId, setStyleId] = useState<string>(() => initialCachedThread?.styleId || initialStyleId || DEFAULT_STYLE_ID);
  const [activePresetId, setActivePresetId] = useState<string | null>(() => initialCachedThread?.activePresetId ?? initialPresetId ?? null);
  const [webSearchMode, setWebSearchMode] = useState<WebSearchMode>(
    () => initialCachedThread?.webSearchMode ?? initialWebSearchMode ?? webSearchSettings?.defaultMode ?? 'auto',
  );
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
  const [queuedDispatch, setQueuedDispatch] = useState<QueuedDispatch | null>(null);

  // Sheets & adaptive dual-state composer
  const [showAgentSheet, setShowAgentSheet] = useState(false);
  const [showAvatarSheet, setShowAvatarSheet] = useState(false);
  const [showModelSheet, setShowModelSheet] = useState(false);
  const [showWebSearchSheet, setShowWebSearchSheet] = useState(false);
  const [showPagePicker, setShowPagePicker] = useState(false);
  const [showPresetSheet, setShowPresetSheet] = useState(false);
  const [showStyleSheet, setShowStyleSheet] = useState(false);
  const [showYoutubePicker, setShowYoutubePicker] = useState(false);
  const [extractingYoutubeUrl, setExtractingYoutubeUrl] = useState(false);
  const [showChatMenu, setShowChatMenu] = useState(false);
  const [showPlusSheet, setShowPlusSheet] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const handledDispatchIdsRef = useRef(new Set<string>());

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
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const activeThreadIdRef = useRef<string | null>(threadId);
  /** Thread + reloadNonce the sync effect last loaded (or handleSend minted); null so the first run always loads. */
  const syncedThreadIdRef = useRef<string | null>(null);
  const syncedReloadNonceRef = useRef<number>(0);
  const threadEpochRef = useRef<number>(0);
  const initialDefaultsRef = useRef({
    initialAgentId,
    initialScope,
    initialModelRef,
    initialWebSearchMode,
    defaultModelRef,
    defaultWebSearchMode: webSearchSettings?.defaultMode ?? ('auto' as WebSearchMode),
    activeProjectId,
    initialStyleId,
    initialPresetId,
  });
  initialDefaultsRef.current = {
    initialAgentId,
    initialScope,
    initialModelRef,
    initialWebSearchMode,
    defaultModelRef,
    defaultWebSearchMode: webSearchSettings?.defaultMode ?? ('auto' as WebSearchMode),
    activeProjectId,
    initialStyleId,
    initialPresetId,
  };
  const liveMetaRef = useRef({ agentId, modelRef, reasoningEffort, scope, projectId, styleId, activePresetId, webSearchMode });
  liveMetaRef.current = { agentId, modelRef, reasoningEffort, scope, projectId, styleId, activePresetId, webSearchMode };
  const [latestRun, setLatestRun] = useState<AiRunSnapshot | null>(null);
  const mounted = useRef(true);
  const pendingRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const executedClientActions = useRef(new Set<string>());
  const [draftHydrated, setDraftHydrated] = useState<string | null>(null);
  const draftKey = 'chat-draft:' + (activeThreadId ?? 'blank:' + (projectId ?? 'global') + ':' + initialScope.pageIds.join(','));
  const draftTouched = useRef(false);
  const chatPanelRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const composerSurfaceRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useStickToBottom();
  const isAwayFromBottom = stickToBottom.isAwayFromBottom;
  const needsInitialBottomScrollRef = useRef<boolean>(Boolean(threadId));
  const initialFetchSettledRef = useRef<boolean>(!threadId);
  const userInteractedScrollRef = useRef(false);
  const scrollToBottomOnSendRef = useRef(false);
  const initialScrollRafRef = useRef<number | null>(null);
  const messageScrollRef = useRef<HTMLElement | null>(null);
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const pendingPrependScrollRef = useRef<{ prevHeight: number; prevTop: number; anchor?: { id: string; offset: number } } | null>(null);
  const modalPullActiveRef = useRef(false);

  const syncScrollState = useCallback(
    (el: HTMLElement | null) => {
      stickToBottom.sync(el, false);
    },
    [stickToBottom],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'instant') => {
      stickToBottom.scrollToBottom(messageScrollRef.current, behavior);
    },
    [stickToBottom],
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const headerTouchStartY = useRef<number | null>(null);
  const isKeyboardOpen = useKeyboardOpen();
  const [composerTall, setComposerTall] = useState(false);
  const [canExpandComposer, setCanExpandComposer] = useState(false);
  const [isDraftTall, setIsDraftTall] = useState(false);
  // Coalesce received tokens once per frame; visual interpolation is local to the reply renderer.
  const deltaBufferRef = useRef<{ id: string; text: string } | null>(null);
  const deltaRafRef = useRef<number | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const presentedLiveIds = useRef(new Set<string>());

  const flushDeltas = () => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    const buf = deltaBufferRef.current;
    deltaBufferRef.current = null;
    if (!buf || !buf.text) return;
    setMessages((prev) =>
      prev.map((m) => (m.id === buf.id ? { ...m, content: m.content + buf.text, status: 'streaming' } : m))
    );
  };

  const flushOnHide = useStableCallback(() => { if (document.hidden) flushDeltas(); });
  useEffect(() => { document.addEventListener('visibilitychange', flushOnHide); return () => document.removeEventListener('visibilitychange', flushOnHide); }, [flushOnHide]);

  const queueDelta = (messageId: string, delta: string) => {
    presentedLiveIds.current.add(messageId);
    const buf = deltaBufferRef.current;
    if (buf && buf.id === messageId) buf.text += delta;
    else {
      flushDeltas();
      deltaBufferRef.current = { id: messageId, text: delta };
    }
    if (document.hidden) { flushDeltas(); return; }
    if (deltaRafRef.current !== null) return;
    deltaRafRef.current = window.requestAnimationFrame(() => {
      deltaRafRef.current = null;
      flushDeltas();
    });
  };

  const allModels = useMemo<ModelOption[]>(
    () => providers.flatMap((p) => p.models),
    [providers]
  );
  /** Only services with a key can actually answer; the model sheet lists just these. */
  const connectedProviders = useMemo(() => providers.filter((p) => p.configured && p.models.length > 0), [providers]);
  const hasConnectedProvider = connectedProviders.length > 0;
  useEffect(() => {
    if (!activeThreadId && !draftTouched.current) {
      const targetModel = initialModelRef || defaultModelRef;
      if (targetModel) setModelRef(targetModel);
    }
  }, [initialModelRef, defaultModelRef, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId) setAgentId(initialAgentId);
  }, [initialAgentId, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId) setProjectId(activeProjectId ?? null);
  }, [activeProjectId, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId && initialPresetId !== undefined) setActivePresetId(initialPresetId ?? null);
  }, [initialPresetId, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId && initialStyleId) setStyleId(initialStyleId);
  }, [initialStyleId, activeThreadId]);
  useEffect(() => {
    if (!activeThreadId) {
      setWebSearchMode(initialWebSearchMode ?? webSearchSettings?.defaultMode ?? 'auto');
    }
  }, [initialWebSearchMode, webSearchSettings?.defaultMode, activeThreadId]);
  const activeProject = useMemo(
    () => (projectId ? projects.find((p) => p.id === projectId) || null : null),
    [projects, projectId],
  );
  const activePreset = useMemo(
    () => (activePresetId ? rulePresets.find((p) => p.id === activePresetId) || null : null),
    [rulePresets, activePresetId],
  );
  const activeStyle = useMemo(
    () => resolveOutputStyle(outputStyles, styleId || activeProject?.defaultStyleId || DEFAULT_STYLE_ID),
    [outputStyles, styleId, activeProject?.defaultStyleId],
  );
  const selectedModel = allModels.find((m) => m.id === modelRef) || null;
  const effectiveEffort = selectedModel && supportsReasoningEffort(selectedModel.modelName, selectedModel.protocol, reasoningEffort) ? reasoningEffort : 'auto';
  const activeAgent = agents.find((a) => a.id === agentId) || agents[0];
  const isDialogueAgent =
    activeAgent?.capabilityProfile === 'dialogue_notes' || activeAgent?.id === 'agent-deep-chat';
  const youtubeEnabled = true;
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
    const ids = extractYoutubeVideoIdsFromText(input, 2);
    return ids.find((id) => !attachedYoutubeIds.has(id)) ?? null;
  }, [input, attachedYoutubeIds]);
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
        reasoningEffort: liveMetaRef.current.reasoningEffort,
        scope: liveMetaRef.current.scope,
        projectId: liveMetaRef.current.projectId,
        styleId: liveMetaRef.current.styleId,
        activePresetId: liveMetaRef.current.activePresetId,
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
    // Persist any buffered deltas and scroll position from the previous active thread before switching away.
    const prevThreadId = activeThreadIdRef.current;
    if (prevThreadId && prevThreadId !== threadId) {
      stickToBottom.saveThreadPosition(prevThreadId, messageScrollRef.current);
    }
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
    activeRunIdRef.current = null;
    if (deltaRafRef.current !== null) window.cancelAnimationFrame(deltaRafRef.current);
    deltaRafRef.current = null;
    deltaBufferRef.current = null;
    if (initialScrollRafRef.current !== null) window.cancelAnimationFrame(initialScrollRafRef.current);
    initialScrollRafRef.current = null;
    pendingRequest.current = null;
    pendingPrependScrollRef.current = null;
    stickToBottom.resetToSticky();
    needsInitialBottomScrollRef.current = Boolean(threadId);
    initialFetchSettledRef.current = !threadId;
    userInteractedScrollRef.current = false;
    scrollToBottomOnSendRef.current = false;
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
      setMessages([]);
      setInput('');
      setAttachments([]);
      setAgentId(defaults.initialAgentId);
      setScope(defaults.initialScope);
      setModelRef(defaults.initialModelRef || defaults.defaultModelRef);
      setReasoningEffort('auto');
      setProjectId(defaults.activeProjectId ?? null);
      setStyleId(defaults.initialStyleId || DEFAULT_STYLE_ID);
      setActivePresetId(defaults.initialPresetId ?? null);
      setWebSearchMode(defaults.initialWebSearchMode ?? defaults.defaultWebSearchMode ?? 'auto');
      return;
    }

    // Frame-0 synchronous memory hit prevents any blank flash when reopening a thread.
    const memCached = threadCache.getSync(threadId);
    if (memCached) {
      applyLoadedThread(memCached, false);
      setLoadingThread(false);
      if (memCached.latestRun && (memCached.latestRun.state === 'queued' || memCached.latestRun.state === 'running')) {
        applyRun(memCached.latestRun, false);
        connectRun(memCached.latestRun.runId);
      }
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
        if (run.state === 'queued' || run.state === 'running') {
          if (activeRunIdRef.current !== run.runId || !unsubscribeRef.current) {
            connectRun(run.runId);
          }
        }
      } catch (err) {
        if (cancelled) return;
        setLoadingThread(false);
        if (!hasLocal) {
          setLoadThreadError(err instanceof Error ? err.message : '加载对话记录失败，请检查网络连接');
        }
      } finally {
        if (!cancelled) {
          initialFetchSettledRef.current = true;
          if (needsInitialBottomScrollRef.current && !userInteractedScrollRef.current) {
            if (initialScrollRafRef.current !== null) window.cancelAnimationFrame(initialScrollRafRef.current);
            initialScrollRafRef.current = window.requestAnimationFrame(() => {
              initialScrollRafRef.current = null;
              if (!userInteractedScrollRef.current) {
                scrollToBottom('instant');
              }
              needsInitialBottomScrollRef.current = false;
            });
          } else {
            needsInitialBottomScrollRef.current = false;
          }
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
    setReasoningEffort(t.reasoningEffort ?? 'auto');
    setScope(t.scope || { mode: 'workspace', pageIds: [] });
    setProjectId(t.projectId ?? null);
    setStyleId(t.styleId || DEFAULT_STYLE_ID);
    setActivePresetId(t.activePresetId ?? null);
    setWebSearchMode(t.webSearchMode ?? initialDefaultsRef.current.defaultWebSearchMode ?? 'auto');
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
      return;
    }
    const delta = el.scrollHeight - pending.prevHeight;
    if (delta > 0) {
      el.scrollTop = pending.prevTop + delta;
    }
  }, [visibleCount]);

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
      if (needsInitialBottomScrollRef.current && !userInteractedScrollRef.current && !pendingPrependScrollRef.current) {
        if (!stickToBottom.restoreThreadPosition(activeThreadIdRef.current, feed)) {
          feed.scrollTop = feed.scrollHeight;
        }
      } else if (!pendingPrependScrollRef.current) {
        stickToBottom.followIfSticky(feed);
      }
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
      if (tid && messagesRef.current.length > 0) {
        const pending = deltaBufferRef.current;
        const snapshotMsgs = pending && pending.text
          ? messagesRef.current.map((m) => (m.id === pending.id ? { ...m, content: m.content + pending.text } : m))
          : messagesRef.current;
        persistLiveThread(tid, snapshotMsgs);
      }
      unsubscribeRef.current?.();
      if (deltaRafRef.current !== null) window.cancelAnimationFrame(deltaRafRef.current);
      if (initialScrollRafRef.current !== null) window.cancelAnimationFrame(initialScrollRafRef.current);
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
      if (thread.id === activeThreadIdRef.current) {
        setModelRef(thread.modelRef);
        setReasoningEffort(thread.reasoningEffort ?? 'auto');
        setScope(thread.scope);
        if (thread.projectId !== undefined) setProjectId(thread.projectId ?? null);
        if (thread.styleId !== undefined) setStyleId(thread.styleId || DEFAULT_STYLE_ID);
        if (thread.activePresetId !== undefined) setActivePresetId(thread.activePresetId ?? null);
        if (thread.webSearchMode !== undefined) setWebSearchMode(thread.webSearchMode ?? 'auto');
      }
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
      onNotify(`已提取「${result.video.title}」原文（${charLabel} · ${secLabel}）`);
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
    setMessages(items => { const target = items.find(m => m.id === messageId); if (!target) return items; const next = items.map(m => m.id === messageId ? { ...m, toolReceipts: [...(m.toolReceipts || []).filter(r => r.opId !== receipt.opId && (!receipt.uiCardId || r.uiCardId !== receipt.uiCardId)), receipt] } : m); persistLiveThread(target.threadId, next); return next; });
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
    setLatestRun(run);
    setRunProgress(run.progress);
    const inProgress = run.state === 'queued' || run.state === 'running';
    if (inProgress) presentedLiveIds.current.add(run.assistantMessageId);
    activeRunIdRef.current = inProgress ? run.runId : null;
    if (!inProgress) unsubscribeRef.current = null;
    setActiveRunId(inProgress ? run.runId : null);
    setIsStreaming(inProgress);
    setErrorBanner(null);
    const status = inProgress ? 'streaming' : run.state === 'completed' ? 'complete' : run.state === 'error' ? 'error' : 'interrupted';
    const next: ChatMessage = {
      id: run.assistantMessageId, threadId: run.threadId, role: 'assistant', content: run.text, status,
      error: run.error, modelRef: run.modelRef, toolReceipts: run.receipts, citations: run.citations,
      createdAt: run.startedAt, usage: run.usage, contextInfo: run.contextInfo,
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
    activeRunIdRef.current = runId;
    setActiveRunId(runId);
    setIsStreaming(true);
    setRunProgress(undefined);
    setRunConnection('connecting');
    setActiveToolName(null);
    setThinking(undefined);
    unsubscribeRef.current = subscribeRunEvents(runId, 0, (event) => {
      setErrorBanner(null);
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
      if (event.type === 'progress' && event.progress) {
        setRunProgress(event.progress);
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
      }
    }, (error) => setErrorBanner(friendlyRunError(error.message)), setRunConnection);
  });

  // When returning from another app, re-check the thread's latest run if no SSE subscription is active
  // (e.g., if the user switched away during initial load or before connectRun attached).
  const resyncThreadOnForeground = useStableCallback(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const tid = activeThreadIdRef.current;
    if (!tid || unsubscribeRef.current || sendingRef.current) return;
    const epoch = threadEpochRef.current;
    void api.getThreadRun(tid).then(({ run }) => {
      if (!mounted.current || threadEpochRef.current !== epoch || !run) return;
      const inProgress = run.state === 'queued' || run.state === 'running';
      if (inProgress) {
        applyRun(run, false);
        if (activeRunIdRef.current !== run.runId || !unsubscribeRef.current) {
          connectRun(run.runId);
        }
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
    options: {
      regenerateOf?: string;
      origin?: AiRunOrigin;
      scopeOverride?: ContextScope;
      presetIdOverride?: string | null;
    } = {},
  ): Promise<boolean> => {
    const isComposerSend = retryPrompt === undefined;
    const effectiveScope = options.scopeOverride ?? scope;
    const effectivePresetId = options.presetIdOverride !== undefined ? options.presetIdOverride : activePresetId;
    const effectivePreset = effectivePresetId ? rulePresets.find((p) => p.id === effectivePresetId) || null : null;
    const rawPrompt = (retryPrompt ?? input).trim();
    const prompt =
      rawPrompt ||
      (isComposerSend && hasYoutubeAttachment
        ? '请深度解读这个 YouTube 视频的核心内容'
        : isComposerSend && effectivePreset && (effectiveScope.pageIds.length > 0 || attachments.length > 0)
        ? `请严格按照「${effectivePreset.name}」规则处理当前引用的内容。`
        : '');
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
        scope: effectiveScope,
        projectId: projectId ?? null,
        styleId: activeStyle.id,
        presetId: effectivePresetId ?? null,
        webSearchMode,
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
        void offlineStore.write(draftKey, { text: input, attachments, scope: effectiveScope, request: pendingRequest.current }).catch(() => {});
      }
      userId = regenerateOf ? '' : 'msg-user-' + requestId;
      assistantId = 'msg-assistant-' + requestId;
      presentedLiveIds.current.add(assistantId);
      const now = new Date().toISOString();
      captureComposerPlacement();
      scrollToBottomOnSendRef.current = true;
      userInteractedScrollRef.current = true;
      needsInitialBottomScrollRef.current = false;
      setIsStreaming(true);
      setMessages((items) => [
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
      // A background run still needs to appear in history if navigation unmounted this panel.
      onWorkspaceMutated();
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
        setComposerTall(false);
        // Keep the active textarea and keyboard alive through the first-send placement transition.
        setComposerFocused(document.activeElement === textareaRef.current);
        void offlineStore.remove(draftKey).catch(() => {});
      }
      onThreadChanged(started.threadId);
      connectRun(started.runId);
      return true;
    } catch (error) {
      if (!mounted.current || threadEpochRef.current !== sendEpoch) return false;
      setIsStreaming(false);
      activeRunIdRef.current = null;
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
                ...(res.message ? { content: res.message.content } : {}),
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
    if (!activeThreadId || messages.length <= 2 || isCompacting || isStreaming) return;
    setIsCompacting(true);
    compactingStartedAt.current = new Date().toISOString();
    const token = Symbol(); compactingToken.current = token;
    const epoch = threadEpochRef.current;
    try {
      const compacted = await api.compactThread(activeThreadId);
      threadCache.replaceExact(compacted);
      if (epoch === threadEpochRef.current) setMessages(compacted.messages);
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

  const handleSelectPreset = (nextPresetId: string | null) => {
    const prev = activePresetId;
    setActivePresetId(nextPresetId);
    if (activeThreadId) {
      void api.updateThread(activeThreadId, { activePresetId: nextPresetId }).catch((err) => {
        setActivePresetId(prev);
        onNotify(err instanceof Error ? err.message : '保存固定规则失败');
      });
    }
  };

  const handleSelectStyle = (nextStyleId: string) => {
    const prev = styleId;
    setStyleId(nextStyleId);
    if (activeThreadId) {
      void api.updateThread(activeThreadId, { styleId: nextStyleId }).catch((err) => {
        setStyleId(prev);
        onNotify(err instanceof Error ? err.message : '保存回复风格失败');
      });
    }
  };

  const handleSelectWebSearchMode = (nextMode: WebSearchMode) => {
    const prev = webSearchMode;
    setWebSearchMode(nextMode);
    if (activeThreadId) {
      void api.updateThread(activeThreadId, { webSearchMode: nextMode }).catch((err) => {
        setWebSearchMode(prev);
        onNotify(err instanceof Error ? err.message : '保存联网模式失败');
      });
    }
  };

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  useEffect(() => {
    if (!pendingQuickAction) return;
    if (handledDispatchIdsRef.current.has(pendingQuickAction.dispatchId)) return;
    handledDispatchIdsRef.current.add(pendingQuickAction.dispatchId);
    onQuickActionConsumed?.(pendingQuickAction.dispatchId);

    const preset = rulePresets.find((p) => p.id === pendingQuickAction.presetId);
    if (!preset) return;
    const nextScope: ContextScope = {
      mode: 'page',
      pageIds: scope.pageIds.includes(pendingQuickAction.pageId)
        ? scope.pageIds
        : [pendingQuickAction.pageId, ...scope.pageIds],
    };
    setScope(nextScope);
    setActivePresetId(preset.id);
    if (activeThreadId) {
      void api.updateThread(activeThreadId, { activePresetId: preset.id, scope: nextScope }).catch((err) => {
        onNotify(err instanceof Error ? err.message : '更新引用范围失败');
      });
    }
    const pageTitle = pendingQuickAction.pageTitle || pageMap.get(pendingQuickAction.pageId)?.title || '当前笔记';
    const promptText = `请严格按照「${preset.name}」规则处理笔记《${pageTitle}》。`;
    if (isStreaming || sendingRef.current) {
      setQueuedDispatch({
        label: `快捷指令：${preset.name}`,
        prompt: promptText,
        scopeOverride: nextScope,
        presetIdOverride: preset.id,
      });
      onNotify(`「${preset.name}」已排队，当前回复完成后自动执行`);
      return;
    }
    void handleSendRef.current(promptText, undefined, {
      origin: 'composer',
      scopeOverride: nextScope,
      presetIdOverride: preset.id,
    });
  }, [pendingQuickAction, onQuickActionConsumed, rulePresets, scope.pageIds, activeThreadId, pageMap, isStreaming, onNotify]);

  useEffect(() => {
    if (!pendingInitialPrompt) return;
    if (handledDispatchIdsRef.current.has(pendingInitialPrompt.dispatchId)) return;
    handledDispatchIdsRef.current.add(pendingInitialPrompt.dispatchId);
    onInitialPromptConsumed?.(pendingInitialPrompt.dispatchId);

    const text = pendingInitialPrompt.text.trim();
    if (!text) return;
    if (isStreaming || sendingRef.current) {
      setQueuedDispatch({
        label: text.slice(0, 24),
        prompt: text,
      });
      onNotify('消息已排队，当前回复完成后自动发送');
      return;
    }
    void handleSendRef.current(text, undefined, { origin: 'composer' });
  }, [pendingInitialPrompt, onInitialPromptConsumed, isStreaming, onNotify]);

  useEffect(() => {
    if (!queuedDispatch || isStreaming || sendingRef.current) return;
    const next = queuedDispatch;
    setQueuedDispatch(null);
    void handleSendRef.current(next.prompt, undefined, {
      origin: 'composer',
      scopeOverride: next.scopeOverride,
      presetIdOverride: next.presetIdOverride,
    });
  }, [queuedDispatch, isStreaming]);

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

  const hasComposerChips =
    Boolean(activePreset) ||
    activeStyle.id !== DEFAULT_STYLE_ID ||
    webSearchMode !== 'auto' ||
    scope.pageIds.length > 0 ||
    Boolean(scope.selection) ||
    attachments.length > 0 ||
    uploadingCount > 0 ||
    Boolean(pendingDraftYoutubeId);

  const composerExpanded =
    hasComposerChips ||
    isDraftTall ||
    input.includes('\n') ||
    input.length > 36;

  const isReadOnlyGhost = activeStyle.writeMode === 'read_only';
  const toggleGhostReadOnly = () => {
    if (isReadOnlyGhost) {
      handleSelectStyle(DEFAULT_STYLE_ID);
      onNotify('已恢复默认模式');
    } else {
      const readOnlyStyle = outputStyles.find((s) => s.writeMode === 'read_only');
      if (readOnlyStyle) {
        handleSelectStyle(readOnlyStyle.id);
        onNotify('已开启只读对话（不修改笔记）');
      } else {
        setShowStyleSheet(true);
      }
    }
  };

  const captureComposerPlacement = useComposerPlacement(composerSurfaceRef, false, isKeyboardOpen);

  const lastVisibleMessageId = visibleMessages[visibleMessages.length - 1]?.id ?? null;

  // Default to the bottom when entering or switching to a thread, and after sending a new message.
  useLayoutEffect(() => {
    const el = messageScrollRef.current;
    if (!el || visibleMessages.length === 0 || pendingPrependScrollRef.current) return;
    if (scrollToBottomOnSendRef.current) {
      scrollToBottomOnSendRef.current = false;
      scrollToBottom('instant');
      return;
    }
    if (needsInitialBottomScrollRef.current && !userInteractedScrollRef.current) {
      if (!stickToBottom.restoreThreadPosition(activeThreadId, el)) {
        scrollToBottom('instant');
      }
      if (initialScrollRafRef.current !== null) window.cancelAnimationFrame(initialScrollRafRef.current);
      initialScrollRafRef.current = window.requestAnimationFrame(() => {
        initialScrollRafRef.current = null;
        if (!userInteractedScrollRef.current) {
          if (!stickToBottom.restoreThreadPosition(activeThreadId, messageScrollRef.current)) {
            scrollToBottom('instant');
          }
        }
        if (initialFetchSettledRef.current) {
          needsInitialBottomScrollRef.current = false;
        }
      });
      return;
    }
    stickToBottom.followIfSticky(el);
  }, [activeThreadId, reloadNonce, visibleMessages.length, lastVisibleMessageId, scrollToBottom, stickToBottom]);

  useEffect(() => {
    const el = messageScrollRef.current;
    if (streamingMsg?.content && el) {
      stickToBottom.followIfSticky(el);
    }
  }, [streamingMsg?.content, stickToBottom]);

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

      {/* Authentic iOS 26 Claude Floating Circular Top Bar */}
      <header
        data-ui-header
        data-glass-skip=""
        className="pointer-events-none absolute inset-x-0 top-0 z-20 px-4 sm:px-6 pb-2 flex items-center justify-between gap-2 touch-pan-y"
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
        <div className="pointer-events-auto flex items-center gap-2 min-w-0">
          {onOpenSidebar ? (
            showSidebarToggle && (
              <button
                type="button"
                onClick={onOpenSidebar}
                aria-label="打开菜单"
                title="打开菜单"
                className="claude-circle-btn shrink-0"
              >
                <ClaudeMenuIcon />
              </button>
            )
          ) : isModal ? (
            <button
              type="button"
              onClick={onOpenHistory}
              aria-label="打开对话历史"
              title="对话历史"
              className="claude-circle-btn shrink-0"
            >
              <Clock className="w-[18px] h-[18px]" strokeWidth={1.85} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              aria-label="返回"
              title="返回"
              className="claude-circle-btn shrink-0"
            >
              <ChevronLeft className="w-[19px] h-[19px]" strokeWidth={1.9} />
            </button>
          )}

          {activeProject && (
            <button
              type="button"
              onClick={() => onOpenProject?.(activeProject.id)}
              className="h-[38px] px-3.5 rounded-full bg-[var(--surface-composer)] border border-[var(--border-hairline)] shadow-[0_2px_10px_rgba(0,0,0,0.04)] inline-flex items-center text-[13.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-tile)] transition-colors min-w-0 max-w-[180px]"
              title={`返回项目「${activeProject.name}」`}
            >
              <span className="truncate">{activeProject.name}</span>
            </button>
          )}
        </div>

        <div className="pointer-events-auto flex items-center gap-2 shrink-0">
          {onToggleSplitNote && (
            <button
              type="button"
              onClick={onToggleSplitNote}
              aria-label={hasSplitNoteOpen ? '收起分屏笔记' : '打开分屏笔记'}
              title={hasSplitNoteOpen ? '收起分屏笔记' : '打开分屏笔记'}
              className={`hidden lg:inline-flex claude-circle-btn ${
                hasSplitNoteOpen ? '!bg-[var(--ink-cta)] !text-[var(--ink-cta-text)] !border-transparent' : ''
              }`}
            >
              <PanelRight className="w-[17px] h-[17px]" strokeWidth={1.8} />
            </button>
          )}

          {onOpenSidebar ? (
            isBlank ? (
              <button
                type="button"
                onClick={toggleGhostReadOnly}
                aria-label={isReadOnlyGhost ? '关闭只读模式' : '开启只读对话（不改笔记）'}
                title={isReadOnlyGhost ? '已开启只读模式（点击关闭）' : '只读对话（不改笔记）'}
                className={`claude-circle-btn ${
                  isReadOnlyGhost ? '!bg-[var(--ink-cta)] !text-[var(--ink-cta-text)] !border-transparent' : ''
                }`}
              >
                <ClaudeGhostIcon />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setShowChatMenu(true)}
                aria-label="更多选项"
                title="更多选项"
                className="claude-circle-btn"
              >
                <MoreHorizontal className="w-[19px] h-[19px]" />
              </button>
            )
          ) : (
            <button
              type="button"
              onClick={isModal ? onClose : onNewChat}
              aria-label={isModal ? '收起 AI 面板' : '新建对话'}
              title={isModal ? '关闭' : '新建对话'}
              className="claude-circle-btn"
            >
              <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
            </button>
          )}
        </div>
      </header>

      {/* Main Message Canvas */}
      <main
        ref={messageScrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.handleScroll(el);
          if (!needsInitialBottomScrollRef.current && el.scrollTop < 120 && messageWindow.hiddenCount > 0) {
            loadOlderMessages();
          }
        }}
        onTouchStart={(e) => {
          stickToBottom.handleTouchStart(e.touches[0]?.clientY);
          if (modalPullHandlers && (messageScrollRef.current?.scrollTop ?? 0) <= 2) {
            modalPullActiveRef.current = true;
            modalPullHandlers.onTouchStart(e);
          } else {
            modalPullActiveRef.current = false;
          }
        }}
        onTouchMove={(e) => {
          userInteractedScrollRef.current = true;
          needsInitialBottomScrollRef.current = false;
          stickToBottom.handleTouchMove(e.touches[0]?.clientY, messageScrollRef.current);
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
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            userInteractedScrollRef.current = true;
            needsInitialBottomScrollRef.current = false;
          }
        }}
        className="notion-scroll flex-1 flex flex-col px-4 sm:px-6"
        onWheel={(e) => {
          userInteractedScrollRef.current = true;
          needsInitialBottomScrollRef.current = false;
          stickToBottom.handleWheel(e.deltaY, messageScrollRef.current);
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
          /* Authentic Claude Empty State (Screenshot 1): Centered Starburst + Single Prompt Line */
          <div className="flex-1 flex flex-col items-center justify-center pb-24 text-center select-none">
            <ClaudeMark className="w-[46px] h-[46px] text-[var(--accent-brand)]" />
            <h1 className="mt-4 text-[24px] sm:text-[26px] font-normal tracking-[-0.015em] text-[var(--text-primary)]">
              {activeProject ? activeProject.name : '来动动脑筋'}
            </h1>
          </div>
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
                className="font-medium text-[var(--accent-brand)]"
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
          onClick={() => {
            userInteractedScrollRef.current = true;
            needsInitialBottomScrollRef.current = false;
            scrollToBottom('smooth');
          }}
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
      {/* Authentic Claude Bottom Floating Pill Composer (Always anchored cleanly at bottom) */}
      <div
        ref={composerDockRef}
        data-glass-skip=""
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-4 sm:px-6 pt-3 pb-2.5 lg:pb-4 bg-gradient-to-t from-[var(--surface-home)] via-[var(--surface-home)]/90 to-transparent"
      >
        <div className="w-full max-w-[680px] mx-auto">
          {errorBanner && isBlank && (
            <div
              role="alert"
              className="pointer-events-auto mb-2.5 px-3.5 py-2.5 rounded-2xl bg-red-500/10 border border-red-500/20 text-red-500 text-[13.5px] flex items-center justify-between gap-2"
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
                    className="font-medium text-[var(--accent-brand)]"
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

          {queuedDispatch && (
            <div
              role="status"
              className="pointer-events-auto mb-2 px-3.5 py-2 rounded-2xl bg-[var(--surface-composer)] border border-[var(--border-hairline)] text-[13px] text-[var(--text-secondary)] flex items-center justify-between gap-2 shadow-sm"
            >
              <span className="truncate">已排队 · 完成后自动发送「{queuedDispatch.label}」</span>
              <button
                type="button"
                onClick={() => setQueuedDispatch(null)}
                className="shrink-0 text-[12.5px] font-medium text-[var(--accent-brand)] hover:underline"
              >
                取消
              </button>
            </div>
          )}

          <div
            ref={composerSurfaceRef}
            data-expanded={composerExpanded ? '' : undefined}
            data-composer-tall={composerTall ? '' : undefined}
            data-ui-composer
            onTouchStart={(e) => {
              e.stopPropagation();
            }}
            onClick={(e) => {
              const target = e.target as Element | null;
              if (!target?.closest('button, a, input, textarea')) {
                focusComposer();
              }
            }}
            className="notion-composer pointer-events-auto w-full cursor-text"
          >
            {/* Active Rule/Style, Context Scope & Attachment Chips (Only when present) */}
            {hasComposerChips && (
              <div className="notion-composer-chips flex flex-wrap items-center gap-1.5">
                {webSearchMode !== 'auto' && (
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-[var(--accent-soft)] text-[12.5px] font-medium text-[var(--accent-brand)]">
                    <Globe className="w-3 h-3 shrink-0" />
                    <span>{WEB_SEARCH_MODE_LABELS[webSearchMode].short}</span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectWebSearchMode('auto')}
                      aria-label="恢复自动联网"
                      className="ml-0.5 opacity-75 hover:opacity-100"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
                {activePreset && (
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-[var(--accent-soft)] text-[12.5px] font-medium text-[var(--accent-brand)]">
                    <span className="truncate max-w-[160px]">{activePreset.name}</span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectPreset(null)}
                      aria-label="取消当前规则"
                      className="ml-0.5 opacity-75 hover:opacity-100"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
                {activeStyle.id !== DEFAULT_STYLE_ID && (
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-[var(--surface-tile)] text-[12.5px] text-[var(--text-secondary)]">
                    <span>{activeStyle.name}</span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectStyle(DEFAULT_STYLE_ID)}
                      aria-label="恢复默认风格"
                      className="ml-0.5 opacity-70 hover:opacity-100"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
                {scope.pageIds.map((pid) => {
                  const p = pageMap.get(pid);
                  return (
                    <span
                      key={pid}
                      className="inline-flex items-center gap-1 max-w-[200px] h-7 px-2.5 rounded-full bg-[var(--surface-tile)] text-[12.5px] text-[var(--text-primary)]"
                    >
                      <FileText className="w-3 h-3 shrink-0 text-[var(--text-tertiary)]" />
                      <span className="truncate">{p?.title || '引用页面'}</span>
                      <button
                        type="button"
                        onClick={() => toggleScopePage(pid)}
                        aria-label={`移除引用 ${p?.title || ''}`}
                        className="shrink-0 ml-0.5 text-[var(--text-tertiary)] hover:text-inherit"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  );
                })}

                {scope.selection && (
                  <span className="inline-flex items-center gap-1 max-w-[220px] h-7 px-2.5 rounded-full bg-[var(--accent-soft)] text-[12.5px] text-[var(--accent-brand)]">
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
                      className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-full text-[12.5px] ${
                        isYoutube
                          ? 'max-w-[240px] bg-[#FF0033]/[0.08] dark:bg-[#FF4E45]/[0.14] text-[var(--text-primary)]'
                          : 'max-w-[180px] bg-[var(--surface-tile)]'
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
                    className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full bg-[#FF0033]/10 hover:bg-[#FF0033]/15 text-[12.5px] font-medium text-[#D91B1B] dark:text-[#FF6B63] transition-colors disabled:opacity-60"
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
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-[var(--surface-tile)] text-[12.5px] text-[var(--text-secondary)]">
                    <Paperclip className="w-3 h-3 shrink-0" />
                    <span>上传中…</span>
                  </span>
                )}
              </div>
            )}

            {/* Single-Row Resting Pill (Matches Screenshot 1) vs Multi-Line Expanded Pill */}
            {!composerExpanded ? (
              <div className="flex items-center gap-2 min-h-[36px]">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setShowPlusSheet(true)}
                  aria-label="添加文件、引用或规则"
                  className="w-[34px] h-[34px] rounded-full bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] text-[var(--text-primary)] flex items-center justify-center shrink-0 transition-colors"
                >
                  <Plus className="w-[18px] h-[18px]" strokeWidth={1.9} />
                </button>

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
                  placeholder={activeProject ? `向 ${activeProject.name} 提问` : '向 Claude 提问'}
                  aria-label="向 Claude 提问"
                  onFocus={() => setComposerFocused(true)}
                  onBlur={() => setComposerFocused(false)}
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
                  className="notion-composer-input flex-1 min-w-0 bg-transparent resize-none text-[15.5px] leading-[1.45] py-1 text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none whitespace-nowrap overflow-hidden"
                />

                <div className="flex items-center shrink-0">
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={isStreaming ? handleStop : () => void handleSend()}
                    disabled={
                      !isStreaming &&
                      ((!input.trim() && !hasYoutubeAttachment) || attachmentsBusy || extractingYoutubeUrl)
                    }
                    aria-label={isStreaming ? '停止生成' : '发送消息'}
                    data-running={isStreaming ? '' : undefined}
                    className="notion-composer-submit w-[36px] h-[36px] rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-35 flex items-center justify-center active:scale-95 transition-all"
                  >
                    {isStreaming ? (
                      <Square className="w-[11px] h-[11px] fill-current rounded-[2px]" strokeWidth={0} />
                    ) : (
                      <ArrowUp className="w-[17px] h-[17px]" strokeWidth={2.3} />
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <>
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
                    activePreset
                      ? `输入内容，将按「${activePreset.name}」执行…`
                      : activeProject
                      ? `向 ${activeProject.name} 提问`
                      : '向 Claude 提问'
                  }
                  aria-label="向 Claude 提问"
                  onFocus={() => setComposerFocused(true)}
                  onBlur={() => setComposerFocused(false)}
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
                  className="notion-composer-input w-full bg-transparent resize-none text-[15.5px] leading-[1.5] py-0.5 text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
                />

                <div className="notion-composer-toolbar">
                  <div className="notion-composer-add">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setShowPlusSheet(true)}
                      aria-label="添加文件或引用"
                      className="w-[32px] h-[32px] rounded-full bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] text-[var(--text-primary)] flex items-center justify-center transition-colors"
                    >
                      <Plus className="w-[17px] h-[17px]" strokeWidth={1.9} />
                    </button>
                    {canExpandComposer && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setComposerTall((v) => !v);
                          focusComposer();
                        }}
                        aria-label={composerTall ? '收起输入框' : '展开输入框'}
                        className="w-[32px] h-[32px] rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] transition-colors"
                      >
                        {composerTall ? <Minimize2 className="w-[15px] h-[15px]" /> : <Maximize2 className="w-[15px] h-[15px]" />}
                      </button>
                    )}
                  </div>

                  <div className="notion-composer-send">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setShowModelSheet((open) => !open)}
                      ref={modelButtonRef}
                      aria-haspopup="dialog"
                      aria-expanded={showModelSheet}
                      aria-label="选择 AI 模型"
                      className="h-8 px-2 rounded-full flex items-center gap-1 text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] whitespace-nowrap transition-colors"
                    >
                      <span className="max-w-[110px] truncate">
                        {selectedModel ? selectedModel.label : modelRef || '选择模型'}
                      </span>
                      {effectiveEffort !== 'auto' && <span className="text-[11px] text-[var(--text-tertiary)]">{EFFORT_LABELS[effectiveEffort]}</span>}
                      <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
                    </button>

                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={isStreaming ? handleStop : () => void handleSend()}
                      disabled={
                        !isStreaming &&
                        ((!input.trim() && !hasYoutubeAttachment && !(activePreset && (scope.pageIds.length > 0 || attachments.length > 0))) ||
                          attachmentsBusy ||
                          extractingYoutubeUrl)
                      }
                      aria-label={isStreaming ? '停止生成' : '发送消息'}
                      data-running={isStreaming ? '' : undefined}
                      className="notion-composer-submit w-[34px] h-[34px] rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-35 flex items-center justify-center active:scale-95 transition-all"
                    >
                      {isStreaming ? (
                        <Square className="w-[11px] h-[11px] fill-current rounded-[2px]" strokeWidth={0} />
                      ) : (
                        <ArrowUp className="w-[16px] h-[16px]" strokeWidth={2.3} />
                      )}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Composer `+` Native Action Sheet (Ultra-clean: 4 direct actions) */}
      <ActionSheet open={showPlusSheet} title="添加内容" onClose={() => setShowPlusSheet(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          <button
            type="button"
            onClick={() => {
              setShowPlusSheet(false);
              fileInputRef.current?.click();
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <Paperclip className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
            <span>上传文件或图片</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowPlusSheet(false);
              setShowPagePicker(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <AtSign className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
            <span>引用工作区笔记</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowPlusSheet(false);
              setShowYoutubePicker(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-[#D91B1B] dark:text-[#FF5A52] hover:bg-[#FF0033]/8"
          >
            <Youtube className="w-[18px] h-[18px]" />
            <span>导入 YouTube 视频</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowPlusSheet(false);
              setShowWebSearchSheet(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center justify-between gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <div className="flex items-center gap-3">
              <Globe className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>联网搜索</span>
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] truncate max-w-[140px]">
              {webSearchSettings?.configured === false ? '未配置' : WEB_SEARCH_MODE_LABELS[webSearchMode].short}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowPlusSheet(false);
              setShowModelSheet(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center justify-between gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <div className="flex items-center gap-3">
              {selectedModel ? <ModelIcon model={selectedModel} size={18} /> : <Layers className="w-[18px] h-[18px] text-[var(--text-secondary)]" />}
              <span>切换模型</span>
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] truncate max-w-[140px]">
              {selectedModel ? selectedModel.label : modelRef || '默认'}
            </span>
          </button>
        </div>
      </ActionSheet>

      {/* Chat Overflow Menu (···) */}
      <ActionSheet open={showChatMenu} title="选项" onClose={() => setShowChatMenu(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          {!isBlank && (
            <button
              type="button"
              onClick={() => {
                setShowChatMenu(false);
                onNewChat();
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
            >
              <Plus className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>新对话</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              toggleGhostReadOnly();
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <div className="flex items-center gap-3">
              <ClaudeGhostIcon className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>只读对话（不改笔记）</span>
            </div>
            {isReadOnlyGhost && <Check className="w-4 h-4 text-[var(--accent-brand)]" />}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              setShowWebSearchSheet(true);
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <div className="flex items-center gap-3">
              <Globe className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>联网搜索</span>
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] truncate max-w-[140px]">
              {webSearchSettings?.configured === false ? '未配置' : WEB_SEARCH_MODE_LABELS[webSearchMode].short}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              setShowChatMenu(false);
              setShowModelSheet(true);
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
          >
            <div className="flex items-center gap-3">
              {selectedModel ? <ModelIcon model={selectedModel} size={18} /> : <Layers className="w-[18px] h-[18px] text-[var(--text-secondary)]" />}
              <span>切换模型</span>
            </div>
            <span className="text-[13px] text-[var(--text-tertiary)] truncate max-w-[140px]">
              {selectedModel ? selectedModel.label : modelRef || '默认'}
            </span>
          </button>
          {messages.length > 2 && activeThreadId && (
            <button
              type="button"
              disabled={isStreaming || isCompacting}
              onClick={() => {
                setShowChatMenu(false);
                void handleCompact();
              }}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
            >
              <Layers className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>{isCompacting ? '正在整理上下文…' : '整理较早上下文'}</span>
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Web Search Mode Sheet */}
      <ActionSheet
        open={showWebSearchSheet}
        title="联网搜索"
        subtitle={
          webSearchSettings?.configured === false
            ? '尚未配置 Exa API Key，前往设置配置后生效'
            : '适用于所有已连接模型，且与笔记写入权限独立'
        }
        onClose={() => setShowWebSearchSheet(false)}
      >
        <div className="space-y-0.5 px-1 pb-1">
          {(['auto', 'force', 'deep_research', 'off'] as WebSearchMode[]).map((modeId) => {
            const meta = WEB_SEARCH_MODE_LABELS[modeId];
            const selected = webSearchMode === modeId;
            return (
              <button
                key={modeId}
                type="button"
                onClick={() => {
                  handleSelectWebSearchMode(modeId);
                  setShowWebSearchSheet(false);
                }}
                className="w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{meta.label}</div>
                  <div className="text-[12.5px] text-[var(--text-tertiary)]">{meta.hint}</div>
                </div>
                {selected && <Check className="w-4 h-4 shrink-0 text-[var(--accent-brand)]" />}
              </button>
            );
          })}
          {onOpenSettings && (
            <>
              <div className="my-1 border-t border-[var(--border-hairline)]" />
              <button
                type="button"
                onClick={() => {
                  setShowWebSearchSheet(false);
                  onOpenSettings();
                }}
                className="w-full min-h-[42px] px-3 rounded-xl flex items-center justify-between text-[14px] text-[var(--accent-brand)] hover:bg-[var(--surface-hover)]"
              >
                <span>{webSearchSettings?.configured ? '管理联网搜索配置与预算' : '前往设置配置 Exa API Key'}</span>
                <span>→</span>
              </button>
            </>
          )}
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
                  const prevAgentId = agentId;
                  setAgentId(ag.id);
                  setShowAgentSheet(false);
                  if (activeThreadId) {
                    void api.updateThread(activeThreadId, { agentId: ag.id }).catch((err) => {
                      setAgentId(prevAgentId);
                      onNotify(err instanceof Error ? err.message : '保存 AI 助手设置失败');
                    });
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
                {ag.id === agentId && <Check className="w-4 h-4 shrink-0 text-[var(--accent-brand)]" />}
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

      {/* Rule Preset Picker Sheet */}
      <ActionSheet
        open={showPresetSheet}
        title="固定规则"
        onClose={() => setShowPresetSheet(false)}
      >
        <div className="space-y-0.5 px-1 pb-1">
          {activePresetId && (
            <button
              type="button"
              onClick={() => {
                handleSelectPreset(null);
                setShowPresetSheet(false);
              }}
              className="w-full min-h-[40px] px-3 rounded-lg flex items-center justify-between text-[13.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              <span>不使用规则</span>
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {rulePresets.map((preset) => {
            const selected = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  handleSelectPreset(selected ? null : preset.id);
                  setShowPresetSheet(false);
                  focusComposer();
                }}
                className="w-full px-3 py-2.5 rounded-lg flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors"
              >
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] font-medium text-[var(--text-primary)] truncate">{preset.name}</div>
                  <div className="text-[12.5px] text-[var(--text-tertiary)] truncate">
                    {preset.description || preset.promptInstruction}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[12px] text-[var(--text-tertiary)]">
                    {WRITE_POLICY_LABELS[preset.writePolicy].short}
                  </span>
                  {selected && <Check className="w-4 h-4 text-[var(--accent-brand)]" />}
                </div>
              </button>
            );
          })}
          {onOpenRulesHub && (
            <>
              <div className="my-1 border-t border-[var(--border-hairline)]" />
              <button
                type="button"
                onClick={() => {
                  setShowPresetSheet(false);
                  onOpenRulesHub();
                }}
                className="w-full min-h-[40px] px-3 rounded-lg flex items-center justify-between text-[13.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <span>管理规则</span>
                <span className="text-[var(--text-tertiary)]">→</span>
              </button>
            </>
          )}
        </div>
      </ActionSheet>

      {/* Output Style Picker Sheet */}
      <ActionSheet
        open={showStyleSheet}
        title="回复风格"
        onClose={() => setShowStyleSheet(false)}
      >
        <div className="space-y-0.5 px-1 pb-1">
          {outputStyles.map((style) => {
            const selected = activeStyle.id === style.id;
            return (
              <button
                key={style.id}
                type="button"
                onClick={() => {
                  handleSelectStyle(style.id);
                  setShowStyleSheet(false);
                }}
                className="w-full px-3 py-2.5 rounded-lg flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors"
              >
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] font-medium text-[var(--text-primary)] truncate">{style.name}</div>
                  <div className="text-[12.5px] text-[var(--text-tertiary)] truncate">
                    {style.description || style.instructions}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[12px] text-[var(--text-tertiary)]">
                    {STYLE_WRITE_MODE_LABELS[style.writeMode].short}
                  </span>
                  {selected && <Check className="w-4 h-4 text-[var(--accent-brand)]" />}
                </div>
              </button>
            );
          })}
          {onOpenRulesHub && (
            <>
              <div className="my-1 border-t border-[var(--border-hairline)]" />
              <button
                type="button"
                onClick={() => {
                  setShowStyleSheet(false);
                  onOpenRulesHub();
                }}
                className="w-full min-h-[40px] px-3 rounded-lg flex items-center justify-between text-[13.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
              >
                <span>自定义风格</span>
                <span className="text-[var(--text-tertiary)]">→</span>
              </button>
            </>
          )}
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
                  <PageIcon icon={p.icon} />
                  <span className="text-[15px] truncate">{p.title || '无标题'}</span>
                </div>
                {selected && <Check className="w-4 h-4 shrink-0 text-[var(--accent-brand)]" />}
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
