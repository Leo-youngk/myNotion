import type { AiRunProgress, ToolReceipt } from '../types/workspace';

export type RunConnection = 'connecting' | 'connected' | 'reconnecting' | 'paused';
const PHASE_LABELS: Record<AiRunProgress['phase'], string> = {
  queued: '已收到，马上开始',
  preparing: '正在准备',
  attachments: '正在读取附件',
  context: '正在整理参考内容',
  connecting: '正在连接模型',
  waiting: '等待模型响应',
  compacting: '正在整理较早的对话',
  searching: '正在联网搜索',
  reading: '正在阅读网页',
  thinking: '正在思考',
  tools: '正在处理',
  saving: '正在写入笔记',
  responding: '正在回答',
  finishing: '正在保存回复',
};

/** Seconds before the elapsed time is shown: a fast answer never flashes "0 秒". */
export const ELAPSED_VISIBLE_AFTER_S = 3;

/**
 * Facts from server stages, tool events and the transport. Elapsed time never invents a completion percentage, and
 * nothing here describes a step the server did not report.
 */
export function describeRunProgress(input: {
  progress?: AiRunProgress; connection?: RunConnection; startedAt?: string; now: number;
  activeToolLabel?: string; activeToolName?: string | null; activeToolDetail?: string | null;
  /** The most recent finished step of this run. */
  lastReceipt?: ToolReceipt;
  completedSteps: number; hasContent: boolean; thinking?: boolean;
  /** A tool is running and the timeline names it: the label is the stage, never a finished step's result. */
  toolRunning?: boolean;
}) {
  const started = Date.parse(input.startedAt || '');
  const elapsedSeconds = Number.isFinite(started) ? Math.max(0, Math.floor((input.now - started) / 1000)) : 0;
  const phase = input.progress?.phase ?? (input.thinking ? 'thinking' : input.hasContent ? 'responding' : 'queued');
  const reconnecting = input.connection === 'reconnecting' || input.connection === 'paused';
  const detailOf = (tool?: string | null, target?: string | null) =>
    !target ? '' : tool === 'web_search' ? `检索“${target}”` : tool === 'web_fetch' ? target : '';

  let label = input.activeToolLabel || PHASE_LABELS[phase];
  let detail = input.completedSteps ? `已完成 ${input.completedSteps} 个步骤` : '离开页面也会在后台继续';
  const last = input.lastReceipt;
  const sourcesFound = last?.toolName === 'web_search' && last.status === 'success' ? last.citations?.length ?? 0 : 0;

  if (reconnecting) {
    label = '正在恢复连接';
    detail = '正在取回同一个任务的进度，无需重新发送';
  } else if (input.activeToolLabel) {
    detail = detailOf(input.activeToolName, input.activeToolDetail) || detail;
  } else if (sourcesFound && !input.hasContent && !input.toolRunning && ['waiting', 'connecting', 'thinking', 'tools', 'searching', 'reading'].includes(phase)) {
    // The search finished and the model is working with its results.
    label = `已找到 ${sourcesFound} 个来源`;
    const domains = [...new Set((last?.citations || []).map((cite) => cite.domain).filter(Boolean))].slice(0, 3);
    detail = domains.length ? `正在根据 ${domains.join('、')} 等来源组织回答` : '正在根据来源组织回答';
  } else if (phase === 'searching') detail = '只发送检索关键词，不发送你的笔记';
  else if (phase === 'reading') detail = '正在读取网页原文';
  else if (phase === 'saving') detail = '正在把结果写入工作区';
  else if (elapsedSeconds >= 30 && ['connecting', 'waiting', 'thinking'].includes(phase)) detail = '这次响应较慢，可以离开页面，稍后回来查看';
  else if (phase === 'waiting' && input.completedSteps) detail = `已完成 ${input.completedSteps} 个步骤，等待模型继续`;
  else if (phase === 'connecting' || phase === 'waiting') detail = input.completedSteps ? `已完成 ${input.completedSteps} 个步骤` : '请求已发送，等待模型返回内容';
  return { label, detail, elapsedSeconds, phase, showElapsed: elapsedSeconds >= ELAPSED_VISIBLE_AFTER_S };
}
