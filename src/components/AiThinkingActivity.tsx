import React, { useEffect, useId, useState } from 'react';
import { AiActivityIndicator } from './AiActivityIndicator';
import { PageIcon } from './PageIcon';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  RotateCcw,
} from 'lucide-react';
import type { ToolReceipt } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';
import type { AiRunProgress } from '../types/workspace';
import { describeRunProgress, type RunConnection } from '../lib/aiProgress';

/**
 * The text a choice button will send as the user's next message. The reply behind a button is written by the model, and a run started from
 * a card executes reversible actions (trash, rewrite with undo) without a second confirmation, so the button must show what the tap sends
 * whenever that differs from its label. Returns '' when the label already is the message.
 */
export function choiceSentText(option: { label: string; reply: string }): string {
  const reply = option.reply.trim();
  return reply && reply !== option.label.trim() ? reply : '';
}

interface AiThinkingActivityProps {
  isStreaming: boolean;
  hasContent: boolean;
  activeToolName: string | null;
  /** What the running tool works on (search query, site), from the tool_start event. */
  activeToolDetail?: string | null;
  receipts: ToolReceipt[];
  elapsedMs?: number;
  hasBoundPages: boolean;
  onOpenPage: (pageId: string) => void;
  onUndoReceipt: (receipt: ToolReceipt) => void;
  onConfirmTool: (receipt: ToolReceipt, approve: boolean) => void | Promise<void>;
  onSelectChoice?: (reply: string) => void | boolean | Promise<boolean | void>;
  choicesInteractive?: boolean;
  /** Elapsed ms from the latest 'thinking' heartbeat while the model reasons; undefined when not reasoning. */
  thinkingElapsedMs?: number;
  progress?: AiRunProgress;
  connection?: RunConnection;
  runStartedAt?: string;
  /** Pending confirmation cards on this reply can no longer be confirmed (older than 30 min or a newer reply exists). */
  confirmationsExpired?: boolean;
  /** 'trace' renders thinking + step timeline above text; 'cards' renders created/edited page & choice cards below text (Video 01:01) */
  section?: 'trace' | 'cards' | 'all';
}

const TOOL_STATUS_LABELS: Record<string, string> = {
  search_workspace: '正在搜索工作区',
  list_pages: '正在查看工作区目录',
  get_page: '正在读取页面',
  batch_get_pages: '正在批量读取页面',
  get_blocks: '正在读取页面内容',
  list_children: '正在浏览子页面',
  find_duplicate_pages: '正在排查重复页面',
  find_broken_references: '正在检查失效引用',
  list_trash: '正在查看回收站',
  list_recent: '正在查看最近访问',
  create_page: '正在创建页面',
  duplicate_page: '正在复制页面',
  update_page: '正在更新页面属性',
  move_page: '正在移动页面',
  reorganize_pages: '正在整理页面层级',
  patch_blocks: '正在写入页面内容',
  trash_page: '正在移入回收站',
  batch_trash_pages: '正在批量移入回收站',
  permanently_delete_page: '正在永久删除页面',
  empty_trash: '正在清空回收站',
  restore_page: '正在恢复页面',
  list_page_revisions: '正在读取版本记录',
  read_page_revision: '正在读取历史版本',
  restore_page_revision: '正在恢复历史版本',
  list_tool_operations: '正在查询操作记录',
  undo_operation: '正在撤销操作',
  list_threads: '正在查看历史对话',
  get_thread: '正在读取对话内容',
  update_thread: '正在更新对话设置',
  delete_threads: '正在删除对话',
  list_agents: '正在查看 AI 助手',
  save_agent: '正在保存 AI 助手',
  delete_agent: '正在删除 AI 助手',
  list_attachments: '正在查看附件列表',
  read_attachment: '正在读取附件正文',
  attachment_references: '正在查询附件引用',
  insert_attachment: '正在插入附件',
  delete_attachment: '正在移除附件',
  get_settings: '正在读取应用设置',
  update_settings: '正在更新应用设置',
  import_markdown: '正在导入文档',
  export_workspace: '正在准备导出工作区',
  export_page: '正在准备导出页面',
  restore_backup: '正在恢复工作区备份',
  navigate_workspace: '正在跳转页面',
  ask_user_choices: '正在生成选项',
  search_youtube_videos: '正在搜索 YouTube 视频',
  get_youtube_transcript: '正在提取 YouTube 原文',
  web_search: '正在联网搜索',
  web_fetch: '正在阅读网页',
  workspace_batch: '正在批量执行工作区任务',
};

const WRITE_TOOL_NAMES = new Set([
  'create_page',
  'duplicate_page',
  'update_page',
  'move_page',
  'reorganize_pages',
  'patch_blocks',
  'trash_page',
  'batch_trash_pages',
  'permanently_delete_page',
  'empty_trash',
  'restore_page',
  'restore_page_revision',
  'undo_operation',
  'update_thread',
  'delete_threads',
  'save_agent',
  'delete_agent',
  'insert_attachment',
  'delete_attachment',
  'update_settings',
  'import_markdown',
  'export_workspace',
  'export_page',
  'restore_backup',
  'navigate_workspace',
  'workspace_batch',
]);

function formatElapsedZh(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  return `耗时 ${sec} 秒`;
}

/**
 * Native Notion AI Minimalist Thinking & Agent Step Timeline (Video 00:14, 00:33-01:02).
 * - Zero heavy background card box or pulsing ping rings
 * - Pure airy shimmer status line + expandable vertical hairline timeline
 * - Clean post-reply page receipt cards, interactive choice cards, and 1-tap confirmation cards
 */
export const AiThinkingActivity: React.FC<AiThinkingActivityProps> = ({
  isStreaming,
  hasContent,
  activeToolName,
  activeToolDetail,
  receipts,
  elapsedMs,
  hasBoundPages,
  onOpenPage,
  onUndoReceipt,
  onConfirmTool,
  onSelectChoice,
  choicesInteractive = false,
  thinkingElapsedMs,
  progress, connection, runStartedAt,
  confirmationsExpired = false,
  section = 'all',
}) => {
  const [traceExpanded, setTraceExpanded] = useState(false);
  const [traceSeen, setTraceSeen] = useState(isStreaming || receipts.length > 0 || (elapsedMs ?? 0) >= 900);
  const traceId = useId();
  const [pickedChoices, setPickedChoices] = useState<Record<string, string>>({});
  const [confirmBusyOpId, setConfirmBusyOpId] = useState<string | null>(null);
  const [clock, setClock] = useState(Date.now);

  useEffect(() => {
    if (!isStreaming || section === 'cards') return;
    const tick = () => { if (document.visibilityState !== 'hidden') setClock(Date.now()); };
    tick();
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [isStreaming, section]);

  useEffect(() => {
    if (isStreaming || receipts.length > 0 || (elapsedMs ?? 0) >= 900) setTraceSeen(true);
  }, [isStreaming, receipts.length, elapsedMs]);

  // Clear confirmation busy spinner as soon as receipt leaves pending_confirmation.
  useEffect(() => {
    if (!confirmBusyOpId) return;
    const stillPending = receipts.some((r) => r.opId === confirmBusyOpId && r.status === 'pending_confirmation');
    if (!stillPending) setConfirmBusyOpId(null);
  }, [confirmBusyOpId, receipts]);

  const handleConfirmClick = (rec: ToolReceipt, approve: boolean) => {
    setConfirmBusyOpId(rec.opId);
    void Promise.resolve(onConfirmTool(rec, approve))
      .catch(() => {})
      .finally(() => {
        setConfirmBusyOpId((cur) => (cur === rec.opId ? null : cur));
      });
  };

  const handlePickChoice = (opId: string, reply: string) => {
    if (!onSelectChoice) return;
    setPickedChoices((prev) => ({ ...prev, [opId]: reply }));
    void Promise.resolve(onSelectChoice(reply))
      .then((ok) => {
        if (ok === false) {
          setPickedChoices((prev) => {
            if (prev[opId] !== reply) return prev;
            const next = { ...prev };
            delete next[opId];
            return next;
          });
        }
      })
      .catch(() => {
        setPickedChoices((prev) => {
          if (prev[opId] !== reply) return prev;
          const next = { ...prev };
          delete next[opId];
          return next;
        });
      });
  };

  const reduceMotion = useReducedMotion();
  const liveProgress = describeRunProgress({ progress, connection, startedAt: runStartedAt, now: clock,
    activeToolLabel: activeToolName ? TOOL_STATUS_LABELS[activeToolName] || '正在处理工作区任务' : undefined,
    activeToolName, activeToolDetail, lastReceipt: receipts[receipts.length - 1],
    completedSteps: receipts.filter(receipt => receipt.status === 'success').length,
    hasContent, thinking: thinkingElapsedMs !== undefined });
  const activeLabel = liveProgress.label;

  // Post-reply action cards: actual mutations, interactive choice prompts, pending/cancelled confirmations,
  // or UNRECOVERED failed WRITE operations. Read-only misses and transient retries that later succeeded
  // (e.g. revision-conflict auto-retry) stay inside the collapsible step trace cleanly.
  const writeOrConfirmReceipts = receipts.filter((r, idx) => {
    if (r.uiCardId) return false;
    if (Boolean(r.choices?.options?.length) || r.status === 'pending_confirmation' || r.status === 'cancelled') {
      return true;
    }
    if (r.workspaceChanged || r.clientAction) return true;
    if (r.status === 'error' && WRITE_TOOL_NAMES.has(r.toolName)) {
      const recoveredLater = receipts.slice(idx + 1).some(
        (later) => later.toolName === r.toolName && later.status === 'success',
      );
      return !recoveredLater;
    }
    return false;
  });
  const traceSteps = receipts;

  const showLiveTrace = isStreaming;
  const showCompletedTrace =
    !isStreaming && (traceSteps.length > 0 || (elapsedMs !== undefined && elapsedMs >= 900));

  const renderTrace = section === 'all' || section === 'trace';
  const renderCards = section === 'all' || section === 'cards';

  const hasTraceUi = renderTrace && (traceSeen || showLiveTrace || showCompletedTrace);
  const hasDetails = traceSteps.length > 0 || Boolean(activeToolName);
  const hasCardsUi = renderCards && writeOrConfirmReceipts.length > 0;

  if (!hasTraceUi && !hasCardsUi) {
    return null;
  }

  return (
    <div className="space-y-2">
      {/* 1. Minimalist Live / Completed Thinking & Step Timeline (Video 00:14, 00:33-01:00) */}
      {hasTraceUi && (
        <div data-ai-trace="">
          <button
            type="button"
            onClick={() => setTraceExpanded((v) => !v)}
            aria-expanded={hasDetails ? traceExpanded : undefined}
            aria-controls={hasDetails ? traceId : undefined}
            disabled={!hasDetails}
            className="h-6 max-w-full min-w-0 inline-flex items-center gap-1 text-[14px] leading-6 text-[#8F8E8A] dark:text-[#8E8C87] hover:text-[#191919] dark:hover:text-[#EBEBEB] transition-colors"
          >
            {showLiveTrace ? (
              <>
                <span role="status" aria-live="polite" className="min-w-0 inline-flex items-center gap-2">
                  <AiActivityIndicator label={activeLabel} />
                  <span className="relative min-w-0 overflow-hidden">
                    <AnimatePresence initial={false} mode="popLayout">
                      <motion.span
                        key={activeLabel}
                        aria-hidden="true"
                        data-ai-progress-label=""
                        className="block truncate notion-shimmer-text"
                        initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                        transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
                      >
                        {activeLabel}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                </span>
                {liveProgress.showElapsed && (
                  <span aria-hidden="true" className="shrink-0 pl-1 text-[12px] tabular-nums text-[#A5A4A0]">{liveProgress.elapsedSeconds} 秒</span>
                )}
              </>
            ) : (
              <span className="truncate tabular-nums">
                {elapsedMs !== undefined && elapsedMs >= 900
                  ? traceSteps.length > 0
                    ? `${formatElapsedZh(elapsedMs)} · ${traceSteps.length} 个步骤`
                    : formatElapsedZh(elapsedMs)
                  : traceSteps.length ? `已运行 ${traceSteps.length} 个步骤` : '已完成'}
              </span>
            )}
            {hasDetails && (
              <ChevronRight
                className={`w-3.5 h-3.5 text-[#A5A4A0] transition-transform duration-200 ease-out ${
                  traceExpanded ? 'rotate-90' : 'rotate-0'
                }`}
              />
            )}
          </button>

          {showLiveTrace && (
            <div data-ai-wait-detail="" className="h-5 max-w-full truncate text-[12px] leading-5 text-[#A5A4A0] dark:text-[#8E8C87]">
              {liveProgress.detail}
            </div>
          )}

          <AnimatePresence initial={false}>
            {traceExpanded && (traceSteps.length > 0 || activeToolName) && (
              <motion.div
                key="step-timeline"
                id={traceId}
                data-ai-trace-details=""
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={NOTION_SPRINGS.disclosure}
                className="overflow-hidden"
              >
                <div className="mt-1.5 ml-1.5 pl-4 border-l border-black/[0.08] dark:border-white/[0.10] space-y-1.5 py-0.5">
                  {traceSteps.map((rec) => (
                    <div
                      key={rec.opId}
                      className="flex items-center gap-1.5 text-[13.5px] leading-[1.45] text-[#8F8E8A] dark:text-[#9B9A97]"
                    >
                      {rec.status === 'error' && (
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500/80 shrink-0" aria-hidden="true" />
                      )}
                      <span className="truncate">{rec.summary}</span>
                      {rec.citations && rec.citations.length > 0 && (
                        <span className="shrink-0 text-[12px] text-[#A5A4A0] tabular-nums">
                          · {rec.citations.length} 个来源
                        </span>
                      )}
                      {rec.pageId && rec.pageTitle && (
                        <button
                          type="button"
                          onClick={() => onOpenPage(rec.pageId!)}
                          className="shrink-0 inline-flex items-center gap-1 text-[#37352F] dark:text-[#E3E3E0] underline decoration-black/25 dark:decoration-white/25 underline-offset-2 hover:text-[#191919]"
                        >
                          {rec.pageIcon && <PageIcon icon={rec.pageIcon} />}
                          <span className="max-w-[160px] truncate">{rec.pageTitle}</span>
                        </button>
                      )}
                    </div>
                  ))}

                  {showLiveTrace && activeToolName && (
                    <div className="text-[13.5px] leading-[1.45]">
                      <span className="notion-shimmer-text">
                        {TOOL_STATUS_LABELS[activeToolName] || '正在处理工作区任务'}
                        {activeToolDetail ? `：${activeToolDetail}` : ''}
                      </span>
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* 2. Native Notion Post-Reply Cards: Interactive Choices, Page Actions & Confirmations */}
      {hasCardsUi && (
        <div className="space-y-2 pt-1">
          {writeOrConfirmReceipts.map((rec) => {
            if (rec.choices && rec.choices.options.length > 0) {
              const picked = pickedChoices[rec.opId];
              const canPick = choicesInteractive && Boolean(onSelectChoice) && !picked;
              return (
                <motion.div
                  key={rec.opId}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={NOTION_SPRINGS.disclosure}
                  data-ai-choices-card
                  className="rounded-[14px] bg-[#FFFFFF] dark:bg-[#232321] border border-black/[0.09] dark:border-white/[0.10] shadow-[0_1px_4px_rgba(0,0,0,0.03)] overflow-hidden"
                >
                  <div className="px-3.5 pt-3 pb-2 text-[13.5px] font-medium text-[#787774] dark:text-[#9B9A97]">
                    {rec.choices.question}
                  </div>
                  <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                    {rec.choices.options.map((opt, idx) => {
                      const isPicked = picked === opt.reply;
                      const sentText = choiceSentText(opt);
                      return (
                        <button
                          key={`${rec.opId}-opt-${idx}`}
                          type="button"
                          disabled={!canPick}
                          // The tap is the user's consent to this exact text, so it is always readable in full (the card clamps it to 2 lines).
                          title={sentText ? `${opt.label}\n将发送：${sentText}` : undefined}
                          aria-label={sentText ? `${opt.label}。点击后将发送：${sentText}` : undefined}
                          onClick={() => {
                            if (!canPick) return;
                            handlePickChoice(rec.opId, opt.reply);
                          }}
                          className={`notion-row w-full min-h-[44px] px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-opacity ${
                            isPicked
                              ? 'bg-[#2383E2]/[0.08] dark:bg-[#2383E2]/[0.14]'
                              : canPick
                                ? 'hover:bg-black/[0.035] dark:hover:bg-white/[0.05] cursor-pointer'
                                : 'opacity-55 cursor-default'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="text-[14.5px] font-medium text-[#191919] dark:text-[#EBEBEB] leading-snug">
                              {opt.label}
                            </div>
                            {opt.description && (
                              <div className="text-[12.5px] text-[#787774] dark:text-[#9B9A97] mt-0.5 leading-snug">
                                {opt.description}
                              </div>
                            )}
                            {sentText && (
                              <div
                                data-ai-choice-reply
                                className="text-[12.5px] text-[#787774] dark:text-[#9B9A97] mt-0.5 leading-snug line-clamp-2 break-words"
                              >
                                <span>将发送：</span>
                                <span>{sentText}</span>
                              </div>
                            )}
                          </div>
                          {isPicked ? (
                            <Check className="w-4 h-4 text-[#2383E2] shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 text-[#B4B3AF] dark:text-[#6E6D69] shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </motion.div>
              );
            }

            if (rec.status === 'cancelled') {
              return (
                <div
                  key={rec.opId}
                  className="px-3.5 py-2.5 rounded-[12px] bg-[#F7F6F4] dark:bg-[#222220] border border-black/[0.06] dark:border-white/[0.07] text-[13.5px] text-[#787774] dark:text-[#9B9A97]"
                >
                  {rec.summary || '已取消操作'}
                </div>
              );
            }

            const isBusy = confirmBusyOpId === rec.opId;
            const isPending = rec.status === 'pending_confirmation';
            const isExpired = isPending && confirmationsExpired;
            return (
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
                      <PageIcon icon={rec.pageIcon} size={18} />
                    ) : null}
                    <span className={`text-[15px] font-medium text-[#191919] dark:text-[#EBEBEB] ${isPending ? 'whitespace-normal break-words line-clamp-3' : 'truncate'}`}>
                      {rec.summary}
                    </span>
                  </div>
                </div>

                {rec.batchSummary && (
                  <p className="text-[12.5px] text-[#787774] dark:text-[#9B9A97] tabular-nums">
                    共 {rec.batchSummary.total} 项 · 完成 {rec.batchSummary.completed} 项
                    {rec.batchSummary.failedStep !== undefined ? ` · 第 ${rec.batchSummary.failedStep + 1} 项失败` : ''}
                    {rec.batchSummary.rolledBack ? '（已原子回滚）' : ''}
                  </p>
                )}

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

                {isExpired && (
                  <p className="text-[13px] text-[#787774] dark:text-[#9B9A97]">确认已过期，未执行。如仍需要，请重新发起。</p>
                )}

                {isPending && !isExpired && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmClick(rec, true)}
                      className="notion-press h-8 px-3.5 rounded-lg text-[13px] font-medium bg-red-600 text-white disabled:opacity-50"
                    >
                      {isBusy ? '执行中…' : '确认执行'}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmClick(rec, false)}
                      className="notion-press h-8 px-3.5 rounded-lg text-[13px] border border-black/[0.12] dark:border-white/[0.14] disabled:opacity-50"
                    >
                      取消
                    </button>
                  </div>
                )}
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
};
