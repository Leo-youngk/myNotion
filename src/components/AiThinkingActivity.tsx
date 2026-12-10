import React, { memo, useEffect, useId, useState } from 'react';
import { PageIcon } from './PageIcon';
import { AgentAvatarBadge, type NotionAiMood } from './AiAvatars';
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
import { buildFlowSteps, type FlowStep, type LiveToolCall } from '../lib/aiFlow';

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
  /** Calls that started (tool_start with an id) and have no receipt yet. */
  liveTools?: readonly LiveToolCall[];
  /** The agent's icon (`notion-ai`, `avatar:<id>` or an emoji); the waiting mark is that avatar, unchanged. */
  avatarIcon?: string | null;
  /** How the reply ended, once it has. */
  outcome?: 'complete' | 'error' | 'interrupted';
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

const stepTitle = (toolName: string) => (TOOL_STATUS_LABELS[toolName] || '正在处理工作区任务').replace(/^正在/, '');

/** Steps shown while a task runs on its own; the rest stay one tap away. */
const LIVE_STEP_WINDOW = 5;

/** The user's AI avatar as the waiting mark: the existing artwork and colours, with a slow tilt while work is running. */
const FlowMark = memo(function FlowMark({ icon, mood, live }: { icon?: string | null; mood: NotionAiMood; live: boolean }) {
  return (
    <span className="ai-flow-mark" data-live={live ? '' : undefined} data-still={live ? undefined : ''} aria-hidden="true">
      <AgentAvatarBadge icon={icon || 'notion-ai'} size={22} mood={mood} />
    </span>
  );
});

/** Three breathing dots after the stage label; a fixed footprint so the row never shifts. */
function BreathingDots({ label }: { label: string }) {
  return (
    <span role="status" aria-label={label} data-ai-activity="" className="ai-flow-dots">
      <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
    </span>
  );
}

/** Real elapsed time since the run started. Owns its one-second timer, so only this text node re-renders. */
const ElapsedTicker = memo(function ElapsedTicker({ startedAt }: { startedAt?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => { if (document.visibilityState !== 'hidden') setNow(Date.now()); };
    tick();
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  const started = Date.parse(startedAt || '');
  const seconds = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
  return <span className="ai-flow-elapsed" data-ai-elapsed="">{seconds >= 1 ? `${seconds}s` : ''}</span>;
});

/**
 * A clock that only advances at the given seconds after start (8 s: mention it continues in the background; 30 s: say
 * the reply is slow). The label never needs a per-second render.
 */
function useStageClock(startedAt: string | undefined, active: boolean, marks: readonly number[]) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const start = Date.parse(startedAt || '');
    if (!Number.isFinite(start)) return;
    const next = marks.map((s) => start + s * 1000).find((at) => at > Date.now());
    if (next === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), next - Date.now() + 25);
    return () => window.clearTimeout(timer);
  }, [startedAt, active, marks, now]);
  return active ? Math.max(now, Date.now()) : now;
}
const STAGE_MARKS = [8, 30] as const;

const sameStep = (a: FlowStep, b: FlowStep) => a.key === b.key && a.state === b.state && a.title === b.title && a.detail === b.detail
  && a.count === b.count && a.moreChips === b.moreChips && a.chips.length === b.chips.length
  && a.chips.every((chip, i) => chip.key === b.chips[i].key && chip.label === b.chips[i].label && chip.icon === b.chips[i].icon);

/** Steps are rebuilt from events on every render; a row re-renders only when its own content changed. */
const FlowStepRow = memo(function FlowStepRow({ step, reduceMotion, onOpenPage }: { step: FlowStep; reduceMotion: boolean; onOpenPage: (pageId: string) => void }) {
  return (
    <motion.li
      className="ai-flow-step"
      data-state={step.state}
      data-ai-step=""
      initial={reduceMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.18 } }}
      transition={{ duration: 0.24, ease: [0, 0, 0.2, 1] }}
    >
      <span className="ai-flow-node" aria-hidden="true" />
      <div className="ai-flow-step-row">
        <span className="ai-flow-step-title">{step.title}{step.count > 1 ? <span className="ai-flow-step-count"> ×{step.count}</span> : null}</span>
        <span className="ai-flow-step-status">
          {step.state === 'active' ? <span className="ai-flow-spinner" role="img" aria-label="进行中" />
            : step.state === 'error' ? <span>未完成</span>
              : <Check className="w-3 h-3" aria-label="已完成" />}
        </span>
      </div>
      {step.detail && <div className="ai-flow-step-detail">{step.detail}</div>}
      {step.chips.length > 0 && (
        <div className="ai-flow-chips">
          {step.chips.map((chip) => chip.pageId ? (
            <button key={chip.key} type="button" className="ai-flow-chip" onClick={() => onOpenPage(chip.pageId!)}>
              {chip.icon && <PageIcon icon={chip.icon} />}
              <span>{chip.label}</span>
            </button>
          ) : (
            <span key={chip.key} className="ai-flow-chip">{chip.label}</span>
          ))}
          {step.moreChips > 0 && <span className="ai-flow-chip ai-flow-chip-more">+{step.moreChips}</span>}
        </div>
      )}
    </motion.li>
  );
}, (prev, next) => prev.reduceMotion === next.reduceMotion && prev.onOpenPage === next.onOpenPage && sameStep(prev.step, next.step));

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
  liveTools = [],
  avatarIcon,
  outcome = 'complete',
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
  /** The user's own open/closed choice; until they make one, the timeline opens while a task runs and folds when the answer starts. */
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [traceSeen, setTraceSeen] = useState(isStreaming || receipts.length > 0 || (elapsedMs ?? 0) >= 900);
  const traceId = useId();
  const [pickedChoices, setPickedChoices] = useState<Record<string, string>>({});
  const [confirmBusyOpId, setConfirmBusyOpId] = useState<string | null>(null);
  const clock = useStageClock(runStartedAt, isStreaming && section !== 'cards', STAGE_MARKS);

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

  const reduceMotion = Boolean(useReducedMotion());
  const steps = buildFlowSteps({
    receipts, live: isStreaming ? liveTools : [], titleOf: stepTitle,
    pendingToolName: isStreaming ? activeToolName : null, pendingDetail: isStreaming ? activeToolDetail : null,
  });
  const hasSteps = steps.length > 0;
  const autoOpen = isStreaming && !hasContent && hasSteps;
  const open = hasSteps && (userOpen ?? autoOpen);
  const liveProgress = describeRunProgress({ progress, connection, startedAt: runStartedAt, now: clock,
    // With the timeline open, the running step names the tool; the header names the stage.
    activeToolLabel: activeToolName && !open ? TOOL_STATUS_LABELS[activeToolName] || '正在处理工作区任务' : undefined,
    activeToolName, activeToolDetail, lastReceipt: receipts[receipts.length - 1],
    completedSteps: receipts.filter(receipt => receipt.status === 'success').length,
    hasContent, thinking: thinkingElapsedMs !== undefined, toolRunning: steps.some((step) => step.state === 'active') });
  const activeLabel = liveProgress.label;
  const reconnecting = connection === 'reconnecting' || connection === 'paused';
  // A quick wait is just the mark, the stage and the time (spec A). A line below appears only for something real:
  // a lost connection, the sources a search found, or a wait long enough that leaving the page is worth knowing.
  const showDetail = isStreaming && (reconnecting || (!hasContent && !open && (activeLabel.startsWith('已找到') || liveProgress.elapsedSeconds >= 8)));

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
  const showLiveTrace = isStreaming;
  const showCompletedTrace =
    !isStreaming && (hasSteps || outcome !== 'complete' || (elapsedMs !== undefined && elapsedMs >= 900));

  const renderTrace = section === 'all' || section === 'trace';
  const renderCards = section === 'all' || section === 'cards';

  const hasTraceUi = renderTrace && (traceSeen || showLiveTrace || showCompletedTrace);
  const hasCardsUi = renderCards && writeOrConfirmReceipts.length > 0;

  if (!hasTraceUi && !hasCardsUi) {
    return null;
  }

  return (
    <div className="space-y-2">
      {/* 1. Waiting flow: avatar mark, stage, real elapsed time; a timeline of real tool events that folds into one line. */}
      {hasTraceUi && (() => {
        const seconds = elapsedMs !== undefined && elapsedMs >= 900 ? Math.max(1, Math.round(elapsedMs / 1000)) : 0;
        const doneLabel = (outcome === 'error' ? '未完成' : outcome === 'interrupted' ? '已停止' : '已完成')
          + (seconds ? ` · ${seconds} 秒` : hasSteps ? ` · ${steps.length} 个步骤` : '');
        const mood: NotionAiMood = !showLiveTrace ? 'idle' : hasContent ? 'writing' : 'thinking';
        const visibleSteps = userOpen === true || !isStreaming ? steps : steps.slice(-LIVE_STEP_WINDOW);
        const hiddenSteps = steps.length - visibleSteps.length;
        return (
          <div data-ai-trace="" className="ai-flow" data-live={showLiveTrace ? '' : undefined}>
            <button
              type="button"
              onClick={() => setUserOpen(!open)}
              aria-expanded={hasSteps ? open : undefined}
              aria-controls={hasSteps ? traceId : undefined}
              disabled={!hasSteps}
              className="ai-flow-head"
            >
              <FlowMark icon={avatarIcon} mood={mood} live={showLiveTrace} />
              {showLiveTrace ? (
                <>
                  <span aria-live="polite" className="ai-flow-label-wrap">
                    <AnimatePresence initial={false} mode="popLayout">
                      <motion.span
                        key={activeLabel}
                        aria-hidden="true"
                        data-ai-progress-label=""
                        className="ai-flow-label"
                        initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0, transition: { duration: 0.24, ease: [0, 0, 0.2, 1] } }}
                        exit={reduceMotion ? undefined : { opacity: 0, y: -4, transition: { duration: 0.18 } }}
                      >
                        {activeLabel}
                      </motion.span>
                    </AnimatePresence>
                    <BreathingDots label={activeLabel} />
                  </span>
                  <ElapsedTicker startedAt={runStartedAt} />
                </>
              ) : (
                <span className="ai-flow-label ai-flow-label-done tabular-nums">{doneLabel}</span>
              )}
              {hasSteps && <ChevronRight className="ai-flow-chevron" aria-hidden="true" />}
            </button>

            {showDetail && (
              <div data-ai-wait-detail="" className="ai-flow-detail">{liveProgress.detail}</div>
            )}

            {(showLiveTrace || hasSteps) && (
              <div id={traceId} className="ai-flow-panel" data-open={open ? '' : undefined} data-ai-trace-details={open ? '' : undefined}>
                <div inert={!open} aria-hidden={!open}>
                  <ol className="ai-flow-steps">
                    {hiddenSteps > 0 && <li className="ai-flow-more">已完成更早的 {hiddenSteps} 个步骤</li>}
                    <AnimatePresence initial={false}>
                      {visibleSteps.map((step) => (
                        <FlowStepRow key={step.key} step={step} reduceMotion={reduceMotion} onOpenPage={onOpenPage} />
                      ))}
                    </AnimatePresence>
                  </ol>
                </div>
              </div>
            )}
          </div>
        );
      })()}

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
