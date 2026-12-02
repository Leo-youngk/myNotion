import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  ChevronRight,
  RotateCcw,
} from 'lucide-react';
import type { ToolReceipt } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';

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
  /** 'trace' renders thinking + step timeline above text; 'cards' renders created/edited page cards below text (Video 01:01) */
  section?: 'trace' | 'cards' | 'all';
}

const THINKING_PHASES_WORKSPACE = [
  '正在思考',
  '正在梳理工作区上下文',
  '正在组织回答',
];

const THINKING_PHASES_PAGE = [
  '正在思考',
  '正在阅读当前页面',
  '正在组织回答',
];

const TOOL_STATUS_LABELS: Record<string, string> = {
  search_workspace: '正在搜索工作区',
  get_page: '正在读取页面',
  get_blocks: '正在读取页面内容',
  create_page: '正在创建页面',
  patch_blocks: '正在写入页面',
  move_page: '正在移动页面',
  list_children: '正在浏览目录',
  trash_page: '正在准备确认操作',
  read_attachment: '正在解析附件',
};

function formatElapsedZh(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  return `耗时 ${sec} 秒`;
}

/**
 * Native Notion AI Minimalist Thinking & Agent Step Timeline (Video 00:14, 00:33-01:02).
 * - Zero heavy background card box or pulsing ping rings
 * - Pure airy shimmer status line + expandable vertical hairline timeline
 * - Clean post-reply page receipt cards with "查看" button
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
  section = 'all',
}) => {
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [traceExpanded, setTraceExpanded] = useState(false);

  const phases = hasBoundPages ? THINKING_PHASES_PAGE : THINKING_PHASES_WORKSPACE;

  useEffect(() => {
    if (!isStreaming || hasContent || activeToolName) {
      setPhaseIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setPhaseIdx((prev) => (prev < phases.length - 1 ? prev + 1 : prev));
    }, 2400);
    return () => window.clearInterval(timer);
  }, [isStreaming, hasContent, activeToolName, phases.length]);

  // Auto-expand live step list once multiple steps arrive, matching Video 00:43-00:59
  useEffect(() => {
    if (isStreaming && receipts.length >= 2) {
      setTraceExpanded(true);
    }
  }, [isStreaming, receipts.length]);

  const activeLabel = activeToolName
    ? TOOL_STATUS_LABELS[activeToolName] || `正在运行 ${activeToolName}`
    : phases[phaseIdx];

  const writeOrConfirmReceipts = receipts.filter(
    (r) =>
      r.status === 'pending_confirmation' ||
      r.status === 'error' ||
      r.workspaceChanged || r.clientAction || ['create_page', 'patch_blocks', 'move_page', 'trash_page'].includes(r.toolName)
  );
  const traceSteps = receipts;

  const showLiveTrace = isStreaming && (!hasContent || Boolean(activeToolName));
  const showCompletedTrace =
    !isStreaming && (traceSteps.length > 0 || (elapsedMs !== undefined && elapsedMs >= 900));

  const renderTrace = section === 'all' || section === 'trace';
  const renderCards = section === 'all' || section === 'cards';

  const hasTraceUi = renderTrace && (showLiveTrace || showCompletedTrace);
  const hasCardsUi = renderCards && writeOrConfirmReceipts.length > 0;

  if (!hasTraceUi && !hasCardsUi) {
    return null;
  }

  return (
    <div className="space-y-2">
      {/* 1. Minimalist Live / Completed Thinking & Step Timeline (Video 00:14, 00:33-01:00) */}
      {hasTraceUi && (
        <div>
          <button
            type="button"
            onClick={() => setTraceExpanded((v) => !v)}
            aria-expanded={traceExpanded}
            className="inline-flex items-center gap-1 py-0.5 text-[14px] text-[#8F8E8A] dark:text-[#8E8C87] hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
          >
            {showLiveTrace ? (
              <span className="notion-shimmer-text font-normal">{activeLabel}</span>
            ) : (
              <span>
                {elapsedMs !== undefined && elapsedMs >= 900
                  ? formatElapsedZh(elapsedMs)
                  : `已运行 ${traceSteps.length} 个步骤`}
              </span>
            )}
            {(traceSteps.length > 0 || showLiveTrace) && (
              <ChevronRight
                className={`w-3.5 h-3.5 text-[#A5A4A0] transition-transform duration-200 ease-out ${
                  traceExpanded ? 'rotate-90' : 'rotate-0'
                }`}
              />
            )}
          </button>

          <AnimatePresence initial={false}>
            {traceExpanded && (traceSteps.length > 0 || activeToolName) && (
              <motion.div
                key="step-timeline"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={NOTION_SPRINGS.disclosure}
                className="overflow-hidden"
              >
                <div className="mt-1.5 ml-1.5 pl-4 border-l border-black/[0.08] dark:border-white/[0.10] space-y-2 py-0.5">
                  {traceSteps.map((rec) => (
                    <div
                      key={rec.opId}
                      className="flex items-center gap-1.5 text-[13.5px] leading-[1.45] text-[#8F8E8A] dark:text-[#9B9A97]"
                    >
                      <span className="truncate">{rec.summary}</span>
                      {rec.pageId && rec.pageTitle && (
                        <button
                          type="button"
                          onClick={() => onOpenPage(rec.pageId!)}
                          className="shrink-0 inline-flex items-center gap-1 text-[#37352F] dark:text-[#E3E3E0] underline decoration-black/25 dark:decoration-white/25 underline-offset-2 hover:text-[#191919]"
                        >
                          {rec.pageIcon && <span>{rec.pageIcon}</span>}
                          <span className="max-w-[160px] truncate">{rec.pageTitle}</span>
                        </button>
                      )}
                    </div>
                  ))}

                  {showLiveTrace && activeToolName && (
                    <div className="text-[13.5px] leading-[1.45]">
                      <span className="notion-shimmer-text">
                        {TOOL_STATUS_LABELS[activeToolName] || activeToolName}
                      </span>
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* 2. Native Notion Post-Reply Page Action Card (Video 01:01-01:02) */}
      {hasCardsUi && (
        <div className="space-y-2 pt-1">
          {writeOrConfirmReceipts.map((rec) => (
            <motion.div
              key={rec.opId}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={NOTION_SPRINGS.disclosure}
              className="p-3.5 rounded-[12px] bg-[#FFFFFF] dark:bg-[#232321] border border-black/[0.09] dark:border-white/[0.10] shadow-[0_1px_4px_rgba(0,0,0,0.03)] flex flex-col gap-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {rec.status === 'error' ? (
                    <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" />
                  ) : rec.pageIcon ? (
                    <span className="text-[15px] shrink-0">{rec.pageIcon}</span>
                  ) : null}
                  <span className="text-[15px] font-medium text-[#191919] dark:text-[#EBEBEB] truncate">
                    {rec.summary}
                  </span>
                </div>
                {rec.revision !== undefined && (
                  <span className="text-[11.5px] text-[#9B9A97] tabular-nums shrink-0">
                    r{rec.revision}
                  </span>
                )}
              </div>

              {rec.status === 'success' && (rec.pageId || rec.reversible) && (
                <div className="flex items-center gap-2">
                  {rec.pageId && !['trash_page', 'permanently_delete_page', 'batch_trash_pages'].includes(rec.toolName) && (
                  <button
                    type="button"
                    onClick={() => onOpenPage(rec.pageId!)}
                    className="notion-press h-[30px] px-3 rounded-[7px] text-[13.5px] font-medium text-[#37352F] dark:text-[#EBEBEB] bg-transparent border border-black/[0.12] dark:border-white/[0.14] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                  >
                    查看
                  </button>
                  )}
                  {(rec.reversible || (rec.reversible === undefined && rec.previousRevision !== undefined)) && (
                    <button
                      type="button"
                      onClick={() => onUndoReceipt(rec)}
                      className="notion-press h-[30px] px-2.5 rounded-[7px] text-[13px] text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>撤销</span>
                    </button>
                  )}
                </div>
              )}

              {rec.status === 'pending_confirmation' && (
                <div className="flex items-center gap-2">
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
                    className="notion-press h-8 px-3.5 rounded-lg text-[13px] border border-black/[0.12] dark:border-white/[0.14]"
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
