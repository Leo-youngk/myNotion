import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileInput,
  FileText,
  Layers,
  Paperclip,
  Plus,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import type {
  ChatMessage,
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
import { offlineStore } from '../lib/offlineStore';
import { NotionAiAvatar, NotionComposeIcon, type NotionAiMood } from './NotionIcons';
import { AiThinkingActivity } from './AiThinkingActivity';
import { Markdown } from './Markdown';
import { INSERT_MARKDOWN_EVENT, PAGE_UPDATED_EVENT } from '../editor/pagesRegistry';
import { parseMarkdownToBlocks } from '../lib/workspaceLogic';
import { ActionSheet } from './ActionSheet';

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
}) => {
  const [activeThreadId, setActiveThreadId] = useState<string | null>(threadId);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [agentId, setAgentId] = useState(initialAgentId);
  const [modelRef, setModelRef] = useState(defaultModelRef);
  const [scope, setScope] = useState<ContextScope>(initialScope);
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  const [activeElapsedMs, setActiveElapsedMs] = useState(0);
  const [msgDurations, setMsgDurations] = useState<Record<string, number>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [expandedCompacted, setExpandedCompacted] = useState<Record<string, boolean>>({});

  // Sheets
  const [showAgentSheet, setShowAgentSheet] = useState(false);
  const [showModelSheet, setShowModelSheet] = useState(false);
  const [showPagePicker, setShowPagePicker] = useState(false);

  const isComposingRef = useRef(false);
  const sendingRef = useRef(false);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const activeThreadIdRef = useRef<string | null>(threadId);
  const initialDefaultsRef = useRef({ initialAgentId, initialScope, defaultModelRef });
  initialDefaultsRef.current = { initialAgentId, initialScope, defaultModelRef };
  const runStartRef = useRef<number | null>(null);
  const activeAsstIdRef = useRef<string | null>(null);
  const messageScrollRef = useRef<HTMLElement | null>(null);
  const stickToBottomRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const headerTouchStartY = useRef<number | null>(null);

  const allModels = useMemo<ModelOption[]>(
    () => providers.flatMap((p) => p.models),
    [providers]
  );
  const selectedModel = allModels.find((m) => m.id === modelRef) || null;
  const activeAgent = agents.find((a) => a.id === agentId) || agents[0];
  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);

  // Live elapsed timer during streaming
  useEffect(() => {
    if (!isStreaming) return;
    if (runStartRef.current === null) {
      runStartRef.current = Date.now();
    }
    const timer = window.setInterval(() => {
      if (runStartRef.current !== null) {
        setActiveElapsedMs(Date.now() - runStartRef.current);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [isStreaming]);

  // Sync when switching threadId from outside (ignore echo when handleSend just minted this threadId)
  useEffect(() => {
    if (threadId !== null && threadId === activeThreadIdRef.current) {
      return;
    }

    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
    runStartRef.current = null;
    activeAsstIdRef.current = null;
    activeThreadIdRef.current = threadId;
    setActiveThreadId(threadId);
    setIsStreaming(false);
    setActiveRunId(null);
    setActiveToolName(null);
    setActiveElapsedMs(0);
    setErrorBanner(null);

    const defaults = initialDefaultsRef.current;

    if (!threadId) {
      setMessages([]);
      setInput('');
      setAttachments([]);
      setAgentId(defaults.initialAgentId);
      setScope(defaults.initialScope);
      setModelRef(defaults.defaultModelRef);
      return;
    }

    let cancelled = false;
    const loadThread = async () => {
      const cached = await offlineStore.getThread(threadId);
      if (!cancelled && cached) {
        applyLoadedThread(cached);
      }
      try {
        const fresh = await api.getThread(threadId);
        if (cancelled) return;
        applyLoadedThread(fresh);
        await offlineStore.setThread(fresh);
        api.touchRecent('thread', threadId).catch(() => {});
      } catch {
        // use cached if offline
      }
    };
    void loadThread();

    return () => {
      cancelled = true;
    };
  }, [threadId]);

  const applyLoadedThread = (t: ChatThreadWithMessages) => {
    setMessages(t.messages);
    setAgentId(t.agentId || initialAgentId);
    setModelRef(t.modelRef || defaultModelRef);
    setScope(t.scope || { mode: 'workspace', pageIds: [] });
    setInput(t.draft || '');
  };

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = messageScrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [messages, isStreaming]);

  useEffect(() => {
    return () => {
      unsubscribeRef.current?.();
      if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const scheduleDraftSave = (nextText: string) => {
    if (!activeThreadId) return;
    if (draftTimerRef.current) window.clearTimeout(draftTimerRef.current);
    const tid = activeThreadId;
    draftTimerRef.current = window.setTimeout(() => {
      api.updateThread(tid, { draft: nextText }).catch(() => {});
    }, 420);
  };

  // Auto-resize composer textarea up to 5 rows (PDF p.7: 自动增长到 5 行后内部滚动)
  const adjustTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    const maxHeight = 128; // ~5 lines
    el.style.height = `${Math.min(maxHeight, Math.max(32, el.scrollHeight))}px`;
  };

  const handleAttachFile = async (file: File) => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const uploaded = await api.uploadAttachment({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64Data: String(reader.result || ''),
        });
        setAttachments((prev) => [
          ...prev,
          {
            id: uploaded.id,
            name: uploaded.fileName,
            mimeType: uploaded.mimeType,
            size: uploaded.size,
            url: uploaded.url,
            extractedText: uploaded.extractedText,
          },
        ]);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '附件上传失败');
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSend = async (retryPrompt?: string) => {
    const promptText = (retryPrompt ?? input).trim();
    if (!promptText || isStreaming || sendingRef.current) return;
    if (!modelRef) {
      setShowModelSheet(true);
      setErrorBanner('请先选择一个模型后再发送');
      return;
    }

    sendingRef.current = true;
    stickToBottomRef.current = true;
    setErrorBanner(null);
    const pendingAttachments = attachments.slice();
    if (!retryPrompt) {
      setInput('');
      setAttachments([]);
      if (textareaRef.current) textareaRef.current.style.height = '32px';
    }

    // Optimistic messages
    const tempUserId = `local-u-${Date.now()}`;
    const tempAsstId = `local-a-${Date.now()}`;
    const nowIso = new Date().toISOString();

    setMessages((prev) => [
      ...prev,
      {
        id: tempUserId,
        threadId: activeThreadId || 'pending',
        role: 'user',
        content: promptText,
        status: 'complete',
        attachments: pendingAttachments,
        createdAt: nowIso,
      },
      {
        id: tempAsstId,
        threadId: activeThreadId || 'pending',
        role: 'assistant',
        content: '',
        status: 'streaming',
        modelRef,
        toolReceipts: [],
        createdAt: nowIso,
      },
    ]);
    runStartRef.current = Date.now();
    activeAsstIdRef.current = tempAsstId;
    setActiveElapsedMs(0);
    setIsStreaming(true);

    try {
      const started = await api.startAiRun({
        threadId: activeThreadId,
        prompt: promptText,
        modelRef,
        agentId,
        scope,
        attachments: pendingAttachments,
      });

      activeThreadIdRef.current = started.threadId;
      setActiveThreadId(started.threadId);
      setActiveRunId(started.runId);
      activeAsstIdRef.current = started.assistantMessageId;
      onThreadChanged(started.threadId);

      // Update temp IDs to real persisted message IDs
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempUserId
            ? { ...m, id: started.userMessageId, threadId: started.threadId }
            : m.id === tempAsstId
            ? { ...m, id: started.assistantMessageId, threadId: started.threadId }
            : m
        )
      );

      let lastSeq = 0;
      unsubscribeRef.current?.();
      unsubscribeRef.current = subscribeRunEvents(
        started.runId,
        0,
        (ev) => {
          lastSeq = Math.max(lastSeq, ev.seq);
          if (ev.type === 'delta' && ev.delta) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === started.assistantMessageId
                  ? { ...m, content: m.content + ev.delta, status: 'streaming' }
                  : m
              )
            );
          } else if (ev.type === 'tool_start' && ev.toolName) {
            setActiveToolName(ev.toolName);
          } else if ((ev.type === 'tool_result' || ev.type === 'confirmation_required') && ev.receipt) {
            setActiveToolName(null);
            const rec = ev.receipt;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === started.assistantMessageId
                  ? { ...m, toolReceipts: [...(m.toolReceipts || []), rec] }
                  : m
              )
            );
            if (rec.status === 'success' && ['create_page', 'patch_blocks', 'move_page', 'trash_page'].includes(rec.toolName)) {
              onWorkspaceMutated();
              if (rec.pageId && rec.toolName === 'patch_blocks') {
                window.dispatchEvent(new CustomEvent(PAGE_UPDATED_EVENT, { detail: rec.pageId }));
              }
            }
          } else if (ev.type === 'finish') {
            if (runStartRef.current !== null) {
              const elapsed = Date.now() - runStartRef.current;
              setMsgDurations((prev) => ({ ...prev, [started.assistantMessageId]: elapsed }));
              runStartRef.current = null;
            }
            activeAsstIdRef.current = null;
            setIsStreaming(false);
            setActiveRunId(null);
            setActiveToolName(null);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === started.assistantMessageId && m.status === 'streaming'
                  ? { ...m, status: 'complete' }
                  : m
              )
            );
            onWorkspaceMutated();
          } else if (ev.type === 'error') {
            if (runStartRef.current !== null) {
              const elapsed = Date.now() - runStartRef.current;
              setMsgDurations((prev) => ({ ...prev, [started.assistantMessageId]: elapsed }));
              runStartRef.current = null;
            }
            activeAsstIdRef.current = null;
            setIsStreaming(false);
            setActiveRunId(null);
            setActiveToolName(null);
            setErrorBanner(ev.error || 'AI 回复失败');
            setMessages((prev) =>
              prev.map((m) =>
                m.id === started.assistantMessageId
                  ? { ...m, status: 'error', error: ev.error || 'AI 回复失败' }
                  : m
              )
            );
          }
        },
        (streamErr) => {
          if (runStartRef.current !== null) {
            const elapsed = Date.now() - runStartRef.current;
            setMsgDurations((prev) => ({ ...prev, [started.assistantMessageId]: elapsed }));
            runStartRef.current = null;
          }
          activeAsstIdRef.current = null;
          setIsStreaming(false);
          setActiveToolName(null);
          setErrorBanner(streamErr.message);
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '发送失败';
      runStartRef.current = null;
      activeAsstIdRef.current = null;
      setIsStreaming(false);
      setActiveRunId(null);
      setErrorBanner(msg);
      // Restore user input on failure (PDF p.5: 失败可恢复，不清空用户输入)
      if (!retryPrompt) setInput(promptText);
      setMessages((prev) => prev.filter((m) => m.id !== tempUserId && m.id !== tempAsstId));
    } finally {
      sendingRef.current = false;
    }
  };

  const handleStop = async () => {
    if (!activeRunId) return;
    try {
      await api.cancelAiRun(activeRunId);
    } catch {
      // ignore
    }
    unsubscribeRef.current?.();
    if (runStartRef.current !== null && activeAsstIdRef.current) {
      const elapsed = Date.now() - runStartRef.current;
      const stoppedId = activeAsstIdRef.current;
      setMsgDurations((prev) => ({ ...prev, [stoppedId]: elapsed }));
      runStartRef.current = null;
    }
    activeAsstIdRef.current = null;
    setIsStreaming(false);
    setActiveRunId(null);
    setActiveToolName(null);
    setMessages((prev) =>
      prev.map((m) => (m.status === 'streaming' ? { ...m, status: 'interrupted' } : m))
    );
  };

  const handleUndoToolReceipt = async (receipt: ToolReceipt) => {
    if (!receipt.pageId || !receipt.previousRevision) return;
    try {
      await api.restorePageRevision(receipt.pageId, receipt.previousRevision);
      onWorkspaceMutated();
      window.dispatchEvent(new CustomEvent(PAGE_UPDATED_EVENT, { detail: receipt.pageId }));
      onNotify(`已撤销 AI 写入，恢复至版本 r${receipt.previousRevision}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '撤销失败');
    }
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
      const parsed = parseMarkdownToBlocks(markdown, () => `blk-${Math.random().toString(36).slice(2, 10)}`);
      let after: string | undefined = current.blocks[current.blocks.length - 1]?.id;
      const operations = parsed.blocks.map((b) => {
        const op = { type: 'insert' as const, afterBlockId: after, block: { id: b.id, parentBlockId: null, type: b.type, content: b.content, props: b.props } };
        after = b.id;
        return op;
      });
      if (operations.length === 0) return;
      await api.applyPageOps(targetPageId, { operations, summary: '插入 AI 回复' });
      onWorkspaceMutated();
      onNotify('已插入到页面末尾');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '插入失败');
    }
  };

  const handleConfirmTool = async (messageId: string, receipt: ToolReceipt, approve: boolean) => {
    try {
      const res = await api.confirmToolAction({
        messageId,
        opId: receipt.opId,
        approve,
        toolName: receipt.toolName,
        args: receipt.pendingArgs || {},
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                toolReceipts: (m.toolReceipts || []).map((r) =>
                  r.opId === receipt.opId ? res.receipt : r
                ),
              }
            : m
        )
      );
      if (approve) {
        onWorkspaceMutated();
        onNotify('已执行确认操作');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '确认操作失败');
    }
  };

  const handleCompact = async () => {
    if (!activeThreadId || messages.length <= 2) return;
    try {
      const compacted = await api.compactThread(activeThreadId);
      setMessages(compacted.messages);
      onNotify('已压缩上下文，原始记录仍可展开查看');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '压缩失败');
    }
  };

  const toggleScopePage = (pid: string) => {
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

  const isBlank = messages.length === 0;
  const streamingMsg = isStreaming ? messages.find((m) => m.status === 'streaming') : undefined;
  const headerMood: NotionAiMood = !isStreaming
    ? 'idle'
    : activeToolName
    ? 'searching'
    : streamingMsg?.content
    ? 'writing'
    : 'thinking';

  return (
    <div className="flex-1 flex flex-col h-full min-h-0 bg-[#FFFFFF] dark:bg-[#191919] text-[#272725] dark:text-[#EBEBEB]">
      {/* Hidden file input for attachments */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.pdf,.md,.txt,.json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleAttachFile(f);
          e.target.value = '';
        }}
      />

      {/* Top Bar (PDF p.1 & p.5: History/Close left, Dead-Center Agent avatar+name, New Chat right; swipe-down dismiss) */}
      <header
        className="shrink-0 px-4 pb-2 grid grid-cols-[1fr_auto_1fr] items-start touch-pan-y"
        style={{ paddingTop: compact ? '8px' : 'calc(var(--safe-top) + 10px)' }}
        onTouchStart={(e) => {
          headerTouchStartY.current = e.touches[0]?.clientY ?? null;
        }}
        onTouchEnd={(e) => {
          const startY = headerTouchStartY.current;
          headerTouchStartY.current = null;
          const endY = e.changedTouches[0]?.clientY;
          if (startY !== null && endY !== undefined && endY - startY > 68) {
            onClose();
          }
        }}
      >
        <div className="flex items-center gap-1.5 justify-start">
          <button
            type="button"
            onClick={onOpenHistory}
            aria-label="打开对话历史"
            title="对话历史"
            className="notion-press w-10 h-10 rounded-full bg-[#F4F4F3] dark:bg-[#262624] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#272725] dark:text-[#EBEBEB]"
          >
            <Clock className="w-[18px] h-[18px]" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 AI 面板"
            title="返回"
            className="notion-press w-10 h-10 rounded-full bg-[#F4F4F3] dark:bg-[#262624] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#777773] dark:text-[#ABA9A4]"
          >
            <X className="w-[18px] h-[18px]" />
          </button>
        </div>

        {/* Center Agent Identity (Dead-center large avatar when blank, compact when chatting) */}
        <button
          type="button"
          onClick={() => setShowAgentSheet(true)}
          aria-label="切换个人代理"
          className={`flex items-center justify-center gap-1.5 transition-all ${
            isBlank ? 'flex-col mt-1' : 'flex-row h-10 px-3 rounded-full hover:bg-black/[0.04] dark:hover:bg-white/[0.06]'
          }`}
        >
          {activeAgent?.icon === 'notion-ai' ? (
            <NotionAiAvatar size={isBlank ? 50 : 24} mood={headerMood} />
          ) : (
            <span
              className={`rounded-full bg-[#F4F4F3] dark:bg-[#2B2B29] flex items-center justify-center ${
                isBlank ? 'w-12 h-12 text-[22px]' : 'w-6 h-6 text-[13px]'
              }`}
            >
              {activeAgent?.icon || '✦'}
            </span>
          )}
          <span
            className={`inline-flex items-center gap-0.5 font-medium text-[#777773] dark:text-[#ABA9A4] whitespace-nowrap ${
              isBlank
                ? 'mt-1.5 px-3 py-1 rounded-full bg-[#F4F4F3] dark:bg-[#262624] text-[13.5px]'
                : 'text-[14.5px] text-[#272725] dark:text-[#EBEBEB]'
            }`}
          >
            <span>{activeAgent?.name || '个人 AI'}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </span>
        </button>

        <div className="flex items-center gap-1.5 justify-end">
          {messages.length > 2 && activeThreadId && (
            <button
              type="button"
              onClick={handleCompact}
              aria-label="压缩对话上下文"
              title="压缩上下文"
              className="notion-press w-10 h-10 rounded-full bg-[#F4F4F3] dark:bg-[#262624] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#777773] dark:text-[#ABA9A4]"
            >
              <Layers className="w-[17px] h-[17px]" />
            </button>
          )}
          <button
            type="button"
            onClick={onNewChat}
            aria-label="新建对话"
            title="新建对话"
            className="notion-press w-10 h-10 rounded-full bg-[#F4F4F3] dark:bg-[#262624] border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-center text-[#272725] dark:text-[#EBEBEB]"
          >
            <NotionComposeIcon className="w-[18px] h-[18px]" />
          </button>
        </div>
      </header>

      {/* Main Message Canvas — Blank means truly BLANK ("空白即空白" per PDF p.5) */}
      <main
        ref={messageScrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          stickToBottomRef.current = distFromBottom < 80;
        }}
        className="notion-scroll flex-1 px-4 sm:px-6 py-4"
      >
        {!isBlank && (
          <div className="max-w-[720px] mx-auto space-y-5 pb-4">
            {messages.map((msg) => {
              if (msg.role === 'system' && msg.compactedMessages) {
                const isExpanded = Boolean(expandedCompacted[msg.id]);
                return (
                  <div
                    key={msg.id}
                    className="p-3.5 rounded-2xl bg-[#F4F4F3] dark:bg-[#242422] border border-black/[0.06] dark:border-white/[0.07] text-[13.5px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[#777773] dark:text-[#ABA9A4]">{msg.content}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedCompacted((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                        }
                        className="shrink-0 text-[12.5px] text-[#2383E2] hover:underline"
                      >
                        {isExpanded ? '收起原始记录' : '展开原始记录'}
                      </button>
                    </div>
                    {isExpanded && (
                      <div className="mt-3 pt-3 border-t border-black/[0.06] dark:border-white/[0.07] space-y-2 text-[13px] text-[#777773] dark:text-[#ABA9A4]">
                        {msg.compactedMessages.map((old) => (
                          <div key={old.id}>
                            <span className="font-medium">
                              {old.role === 'user' ? '我：' : 'AI：'}
                            </span>
                            <span className="whitespace-pre-wrap">{old.content}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              }

              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-[20px] px-4 py-2.5 bg-[#F4F4F3] dark:bg-[#2B2B29] text-[15.5px] leading-[1.55] whitespace-pre-wrap break-words">
                      {msg.attachments && msg.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-2">
                          {msg.attachments.map((att) => (
                            <span
                              key={att.id}
                              className="inline-flex items-center gap-1 text-[12px] text-[#777773] dark:text-[#ABA9A4]"
                            >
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
              }

              const isMsgStreaming = msg.status === 'streaming';
              const elapsedForMsg = isMsgStreaming ? activeElapsedMs : msgDurations[msg.id];

              return (
                <div key={msg.id} className="space-y-2.5">
                  <AiThinkingActivity
                    isStreaming={isMsgStreaming}
                    hasContent={Boolean(msg.content)}
                    activeToolName={isMsgStreaming ? activeToolName : null}
                    receipts={msg.toolReceipts || []}
                    elapsedMs={elapsedForMsg}
                    hasBoundPages={scope.pageIds.length > 0 || Boolean(scope.selection)}
                    onOpenPage={onOpenPage}
                    onUndoReceipt={handleUndoToolReceipt}
                    onConfirmTool={(rec, approve) => handleConfirmTool(msg.id, rec, approve)}
                  />

                  {/* Assistant Text Body */}
                  {msg.content && (
                    <div className="text-[15.5px] leading-[1.65] text-[#37352F] dark:text-[#E6E6E4] break-words">
                      <Markdown text={msg.content} onOpenPage={onOpenPage} />
                      {isMsgStreaming && <span className="notion-stream-caret" aria-hidden="true" />}
                    </div>
                  )}

                  {msg.status === 'complete' && msg.content && (
                    <div className="flex items-center gap-1 -ml-1.5 text-[#9B9A97]">
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(msg.content).catch(() => {});
                          onNotify('已复制');
                        }}
                        className="h-7 px-1.5 rounded-md inline-flex items-center gap-1 text-[12.5px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] hover:text-[#37352F] dark:hover:text-[#E6E6E4]"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>复制</span>
                      </button>
                      {scope.pageIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleInsertIntoPage(msg.content)}
                          className="h-7 px-1.5 rounded-md inline-flex items-center gap-1 text-[12.5px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] hover:text-[#37352F] dark:hover:text-[#E6E6E4]"
                        >
                          <FileInput className="w-3.5 h-3.5" />
                          <span>插入到页面</span>
                        </button>
                      )}
                    </div>
                  )}

                  {(msg.status === 'error' || msg.status === 'interrupted') && (
                    <div className="flex items-center gap-3 pt-1">
                      <span className="text-[13px] text-amber-600 dark:text-amber-400">
                        {msg.error || (msg.status === 'interrupted' ? '已中断生成，已保留收到内容' : '生成失败')}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const lastUser = [...messages].reverse().find((m) => m.role === 'user');
                          if (lastUser) void handleSend(lastUser.content);
                        }}
                        className="inline-flex items-center gap-1 text-[13px] font-medium text-[#2383E2] hover:underline"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>重试</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={scrollEndRef} />
          </div>
        )}
      </main>

      {/* Error banner above composer */}
      {errorBanner && (
        <div className="shrink-0 mx-4 mb-2 px-3.5 py-2.5 rounded-xl bg-red-500/12 border border-red-500/25 text-red-500 text-[13.5px] flex items-center justify-between gap-2">
          <span className="truncate">{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            aria-label="关闭错误提示"
            className="shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Bottom 2-Row Composer (PDF p.5 & p.7: min-h 88px, rounded-3xl, 8-12px margin above keyboard) */}
      <div
        className="shrink-0 px-3 sm:px-5 pt-1"
        style={{ paddingBottom: 'calc(var(--safe-bottom) + 10px)' }}
      >
        <div className="max-w-[720px] mx-auto rounded-[24px] bg-[#F4F4F3] dark:bg-[#262624] border border-black/[0.08] dark:border-white/[0.10] px-3.5 pt-3 pb-2.5 min-h-[92px] flex flex-col justify-between gap-2">
          {/* Removable Context Scope & Attachments Row */}
          {(scope.pageIds.length > 0 || scope.selection || attachments.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 pb-1">
              {scope.pageIds.map((pid) => {
                const p = pageMap.get(pid);
                return (
                  <span
                    key={pid}
                    className="inline-flex items-center gap-1 max-w-[200px] h-7 px-2.5 rounded-lg bg-black/[0.06] dark:bg-white/[0.08] text-[12.5px] text-[#272725] dark:text-[#EBEBEB]"
                  >
                    <FileText className="w-3 h-3 shrink-0 text-[#777773]" />
                    <span className="truncate">{p?.title || '引用页面'}</span>
                    <button
                      type="button"
                      onClick={() => toggleScopePage(pid)}
                      aria-label={`移除引用 ${p?.title || ''}`}
                      className="shrink-0 ml-0.5 text-[#777773] hover:text-inherit"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                );
              })}

              {scope.selection && (
                <span className="inline-flex items-center gap-1 max-w-[220px] h-7 px-2.5 rounded-lg bg-[#2383E2]/15 text-[12.5px] text-[#2383E2]">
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
                  className="inline-flex items-center gap-1 max-w-[180px] h-7 px-2.5 rounded-lg bg-black/[0.06] dark:bg-white/[0.08] text-[12.5px]"
                >
                  <Paperclip className="w-3 h-3 shrink-0" />
                  <span className="truncate">{att.name}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    aria-label={`移除附件 ${att.name}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Row 1: Text Input */}
          <textarea
            ref={textareaRef}
            value={input}
            rows={1}
            placeholder="万事问 AI"
            aria-label="向 AI 输入指令"
            onChange={(e) => {
              const val = e.target.value;
              setInput(val);
              adjustTextarea(e.target);
              scheduleDraftSave(val);
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !isComposingRef.current) {
                e.preventDefault();
                void handleSend();
              }
            }}
            className="w-full bg-transparent resize-none text-[16px] leading-[1.45] text-[#272725] dark:text-[#EBEBEB] placeholder:text-[#777773] dark:placeholder:text-[#8A8883] focus:outline-none max-h-[128px]"
          />

          {/* Row 2: Left (+, @) & Right (Model Selector, Send/Stop) */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                aria-label="上传附件或图片"
                className="w-9 h-9 rounded-full flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              >
                <Plus className="w-[19px] h-[19px]" />
              </button>
              <button
                type="button"
                onClick={() => setShowPagePicker(true)}
                aria-label="引用工作区页面"
                className="w-9 h-9 rounded-full flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              >
                <AtSign className="w-[18px] h-[18px]" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowModelSheet(true)}
                aria-label="选择 AI 模型"
                className="h-9 px-2.5 rounded-full flex items-center gap-1 text-[13.5px] text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] whitespace-nowrap"
              >
                <span className="max-w-[140px] truncate">
                  {selectedModel ? selectedModel.label : '选模型'}
                </span>
                <ChevronDown className="w-3.5 h-3.5 shrink-0" />
              </button>

              {isStreaming ? (
                <button
                  type="button"
                  onClick={handleStop}
                  aria-label="停止生成"
                  className="notion-press w-9 h-9 rounded-full bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] flex items-center justify-center"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!input.trim()}
                  aria-label="发送消息"
                  className="notion-press w-9 h-9 rounded-full bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] disabled:opacity-25 flex items-center justify-center"
                >
                  <ArrowUp className="w-[18px] h-[18px]" strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Agent Switcher Sheet */}
      <ActionSheet open={showAgentSheet} title="选择个人代理" onClose={() => setShowAgentSheet(false)}>
        <div className="space-y-1 p-1">
          {agents.map((ag) => (
            <button
              key={ag.id}
              type="button"
              onClick={() => {
                setAgentId(ag.id);
                setShowAgentSheet(false);
              }}
              className="w-full p-2.5 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <span className="w-9 h-9 rounded-full bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
                {ag.icon === 'notion-ai' ? <NotionAiAvatar size={26} /> : ag.icon}
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-[15px] font-medium truncate">{ag.name}</div>
                <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] truncate">{ag.description}</div>
              </div>
              {ag.id === agentId && <Check className="w-4 h-4 shrink-0 text-[#2383E2]" />}
            </button>
          ))}
        </div>
      </ActionSheet>

      {/* Model Selector Sheet (All 4 protocols, remembers per-thread, zero silent fallback) */}
      <ActionSheet
        open={showModelSheet}
        title="选择模型"
        subtitle="选择后仅记住当前对话线程，不会跨线程强制路由或静默切换"
        onClose={() => setShowModelSheet(false)}
      >
        <div className="space-y-4 p-1.5">
          {providers.map((prov) => (
            <div key={prov.id}>
              <div className="px-2 pb-1 flex items-center justify-between text-[12.5px] text-[#777773] dark:text-[#8E8C87]">
                <span className="font-medium">{prov.name}</span>
                <span>{prov.configured ? '服务端已就绪' : '待配置密钥'}</span>
              </div>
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
                        <div className="text-[12px] text-[#777773] dark:text-[#8E8C87]">
                          {m.capabilities.streaming ? '流式' : '非流式'} · {m.capabilities.tools ? '可读写页面' : '仅聊天'} · {Math.round(m.capabilities.contextWindow / 1000)}K 上下文
                        </div>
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
        title="绑定上下文页面"
        subtitle="选中的页面内容将作为本次对话的直接上下文"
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
