import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  FilePlus,
  FileText,
  FolderInput,
  Paperclip,
  PencilLine,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import type { ToolReceipt } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';
import { NotionAiAvatar, type NotionAiMood } from './NotionIcons';

interface AiThinkingActivityProps {
  isStreaming: boolean;
  hasContent: boolean;
  activeToolName: string | null;
  receipts: ToolReceipt[];
  elapsedMs?: number;
  hasBoundPages: boolean;
  onOpenPage: (pageId: string) => void;
  onUndoReceipt: (receipt: ToolReceipt) => void;
  onConfirmTool: (receipt: ToolReceipt, approve: boolean) => void;
}

const THINKING_PHASES_WORKSPACE = [
  '正在理解你的问题…',
  '正在梳理相关笔记与上下文…',
  '正在构思回答结构…',
  '正在组织清晰表达…',
];

const THINKING_PHASES_PAGE = [
  '正在精读当前页面上下文…',
  '正在提取关键信息与结构…',
  '正在构思回答与修改方案…',
  '正在组织清晰表达…',
];

const TOOL_STATUS_LABELS: Record<string, { active: string; icon: React.ReactNode }> = {
  search_workspace: {
    active: '正在检索你的工作区笔记与对话…',
    icon: <Search className="w-3.5 h-3.5" />,
  },
  get_page: {
    active: '正在读取相关页面内容…',
    icon: <FileText className="w-3.5 h-3.5" />,
  },
  get_blocks: {
    active: '正在读取页面内容块…',
    icon: <FileText className="w-3.5 h-3.5" />,
  },
  create_page: {
    active: '正在为你创建新页面…',
    icon: <FilePlus className="w-3.5 h-3.5" />,
  },
  patch_blocks: {
    active: '正在整理结构并写入页面…',
    icon: <PencilLine className="w-3.5 h-3.5" />,
  },
  move_page: {
    active: '正在调整页面层级位置…',
    icon: <FolderInput className="w-3.5 h-3.5" />,
  },
  list_children: {
    active: '正在浏览页面目录层级…',
    icon: <FolderInput className="w-3.5 h-3.5" />,
  },
  trash_page: {
    active: '正在准备删除确认卡片…',
    icon: <Trash2 className="w-3.5 h-3.5" />,
  },
  read_attachment: {
    active: '正在解析附件内容…',
    icon: <Paperclip className="w-3.5 h-3.5" />,
  },
};

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function getToolIcon(toolName: string): React.ReactNode {
  return TOOL_STATUS_LABELS[toolName]?.icon || <FileText className="w-3.5 h-3.5" />;
}

/**
 * Notion AI / Agent transparent thinking & execution activity indicator.
 * Combines:
 * - Expressive animated Notion AI face ("Nosy")
 * - Sweeping shimmer status line with smooth phase crossfade (zero layout jitter)
 * - Live step-by-step workspace tool trace timeline & elapsed timer
 * - Auto-collapsing summary accordion after completion while keeping write-receipt cards actionable
 */
export const AiThinkingActivity: React.FC<AiThinkingActivityProps> = ({
  isStreaming,
  hasContent,
  activeToolName,
  receipts,
  elapsedMs,
  hasBoundPages,
  onOpenPage,
  onUndoReceipt,
  onConfirmTool,
}) => {
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [traceExpanded, setTraceExpanded] = useState(false);

  const phases = hasBoundPages ? THINKING_PHASES_PAGE : THINKING_PHASES_WORKSPACE;

  // Cycle gentle truthful micro-phases while waiting before first token & between tools
  useEffect(() => {
    if (!isStreaming || hasContent || activeToolName) {
      setPhaseIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setPhaseIdx((prev) => (prev < phases.length - 1 ? prev + 1 : prev));
    }, 2200);
    return () => window.clearInterval(timer);
  }, [isStreaming, hasContent, activeToolName, phases.length]);

  const activeLabel = activeToolName
    ? TOOL_STATUS_LABELS[activeToolName]?.active || `正在执行 ${activeToolName}…`
    : hasContent
    ? '正在撰写回复…'
    : phases[phaseIdx];

  const avatarMood: NotionAiMood = !isStreaming
    ? 'idle'
    : activeToolName
    ? 'searching'
    : hasContent
    ? 'writing'
    : 'thinking';

  // Separate actionable write/confirm cards (always visible) from read-only trace steps
  const writeOrConfirmReceipts = receipts.filter(
    (r) =>
      r.status === 'pending_confirmation' ||
      r.status === 'error' ||
      ['create_page', 'patch_blocks', 'move_page', 'trash_page'].includes(r.toolName)
  );
  const readReceipts = receipts.filter((r) => !writeOrConfirmReceipts.includes(r));

  const showActiveBar = isStreaming && (!hasContent || Boolean(activeToolName));
  const showCompletedTraceHeader =
    !isStreaming && (readReceipts.length > 0 || (elapsedMs !== undefined && elapsedMs >= 600));

  if (!showActiveBar && !showCompletedTraceHeader && writeOrConfirmReceipts.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      {/* 1. Live Notion AI Thinking / Searching Header */}
      <AnimatePresence initial={false}>
        {showActiveBar && (
          <motion.div
            key="live-thinking-bar"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={NOTION_SPRINGS.disclosure}
            className="rounded-2xl px-3.5 py-2.5 bg-[#F7F7F5] dark:bg-[#232321] border border-black/[0.06] dark:border-white/[0.07]"
          >
            <div className="flex items-center gap-2.5">
              <div className="relative shrink-0 flex items-center justify-center">
                <NotionAiAvatar size={26} mood={avatarMood} />
                <span className="pointer-events-none absolute -inset-1 rounded-full border border-black/[0.08] dark:border-white/[0.12] animate-ping opacity-25" />
              </div>

              <div className="flex-1 min-w-0 h-5 relative overflow-hidden flex items-center">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={activeLabel}
                    initial={{ opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -5 }}
                    transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                    className="notion-shimmer-text text-[14px] font-medium truncate block"
                  >
                    {activeLabel}
                  </motion.span>
                </AnimatePresence>
              </div>

              {elapsedMs !== undefined && elapsedMs > 0 && (
                <span className="shrink-0 text-[12px] text-[#777773] dark:text-[#8E8C87] tabular-nums">
                  {formatElapsed(elapsedMs)}
                </span>
              )}
            </div>

            {/* Live step timeline while tools are executing */}
            {(readReceipts.length > 0 || activeToolName) && (
              <div className="mt-2.5 ml-3 pl-3.5 border-l border-black/[0.09] dark:border-white/[0.10] space-y-1.5">
                {readReceipts.map((rec) => (
                  <motion.div
                    key={rec.opId}
                    initial={{ opacity: 0, x: -4 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={NOTION_SPRINGS.disclosure}
                    className="flex items-center gap-2 text-[12.5px] text-[#777773] dark:text-[#ABA9A4]"
                  >
                    <span className="w-4 h-4 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                      <Check className="w-2.5 h-2.5" strokeWidth={2.5} />
                    </span>
                    <span className="truncate flex-1">{rec.summary}</span>
                    {rec.pageId && (
                      <button
                        type="button"
                        onClick={() => onOpenPage(rec.pageId!)}
                        className="shrink-0 text-[12px] text-[#2383E2] hover:underline"
                      >
                        查看
                      </button>
                    )}
                  </motion.div>
                ))}

                {activeToolName && (
                  <div className="flex items-center gap-2 text-[12.5px] text-[#272725] dark:text-[#EBEBEB]">
                    <span className="w-4 h-4 rounded-full bg-black/[0.07] dark:bg-white/[0.12] flex items-center justify-center shrink-0 animate-pulse">
                      {getToolIcon(activeToolName)}
                    </span>
                    <span className="truncate opacity-85">
                      {TOOL_STATUS_LABELS[activeToolName]?.active || activeToolName}
                    </span>
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. Completed Collapsible Reasoning & Source Trace (LobeChat / Notion Agent style) */}
      {showCompletedTraceHeader && (
        <div>
          <button
            type="button"
            onClick={() => setTraceExpanded((v) => !v)}
            aria-expanded={traceExpanded}
            className="notion-press inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12.5px] text-[#777773] dark:text-[#8E8C87] hover:text-[#272725] dark:hover:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <NotionAiAvatar size={16} mood="idle" className="opacity-90" />
            <span>
              {readReceipts.length > 0
                ? `已查阅 ${readReceipts.length} 项工作区来源`
                : '已思考'}
              {elapsedMs && elapsedMs >= 500 ? ` · ${formatElapsed(elapsedMs)}` : ''}
            </span>
            {readReceipts.length > 0 && (
              <ChevronRight
                className={`w-3.5 h-3.5 transition-transform duration-200 ease-out ${
                  traceExpanded ? 'rotate-90' : 'rotate-0'
                }`}
              />
            )}
          </button>

          <AnimatePresence initial={false}>
            {traceExpanded && readReceipts.length > 0 && (
              <motion.div
                key="completed-trace-list"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={NOTION_SPRINGS.disclosure}
                className="overflow-hidden"
              >
                <div className="mt-1.5 ml-3 pl-3 border-l border-black/[0.09] dark:border-white/[0.10] space-y-1.5 py-1">
                  {readReceipts.map((rec) => (
                    <div
                      key={rec.opId}
                      className="flex items-center justify-between gap-2 text-[12.5px] text-[#777773] dark:text-[#ABA9A4]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="shrink-0 opacity-75">{getToolIcon(rec.toolName)}</span>
                        <span className="truncate">{rec.summary}</span>
                      </div>
                      {rec.pageId && (
                        <button
                          type="button"
                          onClick={() => onOpenPage(rec.pageId!)}
                          className="shrink-0 text-[12px] text-[#2383E2] hover:underline"
                        >
                          打开《{rec.pageTitle || '页面'}》
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* 3. Always-visible Actionable Page Write & Confirmation Receipts */}
      {writeOrConfirmReceipts.length > 0 && (
        <div className="space-y-2">
          {writeOrConfirmReceipts.map((rec) => (
            <motion.div
              key={rec.opId}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={NOTION_SPRINGS.disclosure}
              className="p-3 rounded-2xl bg-[#F4F4F3] dark:bg-[#242422] border border-black/[0.07] dark:border-white/[0.08] flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[14px] shrink-0">
                    {rec.status === 'error' ? (
                      <AlertCircle className="w-4 h-4 text-amber-500" />
                    ) : (
                      rec.pageIcon || '📄'
                    )}
                  </span>
                  <span className="text-[13.5px] font-medium truncate">{rec.summary}</span>
                </div>
                {rec.revision !== undefined && (
                  <span className="text-[11.5px] text-[#777773] dark:text-[#8E8C87] tabular-nums shrink-0">
                    r{rec.revision}
                  </span>
                )}
              </div>

              {rec.status === 'success' && rec.pageId && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenPage(rec.pageId!)}
                    className="notion-press h-8 px-3 rounded-lg text-[13px] font-medium bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919]"
                  >
                    打开《{rec.pageTitle || '页面'}》
                  </button>
                  {rec.previousRevision !== undefined && (
                    <button
                      type="button"
                      onClick={() => onUndoReceipt(rec)}
                      className="notion-press h-8 px-3 rounded-lg text-[13px] text-[#777773] dark:text-[#ABA9A4] bg-black/[0.05] dark:bg-white/[0.07] inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>撤销写入</span>
                    </button>
                  )}
                </div>
              )}

              {rec.status === 'pending_confirmation' && (
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => onConfirmTool(rec, true)}
                    className="notion-press h-8 px-3.5 rounded-lg text-[13px] font-medium bg-red-600 text-white"
                  >
                    确认执行
                  </button>
                  <button
                    type="button"
                    onClick={() => onConfirmTool(rec, false)}
                    className="notion-press h-8 px-3.5 rounded-lg text-[13px] bg-black/[0.06] dark:bg-white/[0.08]"
                  >
                    取消
                  </button>
                </div>
              )}
            </motion.div>
          ))}
        </div>
      )}
    </div>
  );
};
