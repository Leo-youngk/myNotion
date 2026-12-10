import type { AiRunProgress } from '../types/workspace';

export type RunConnection = 'connecting' | 'connected' | 'reconnecting' | 'paused';
const PHASE_LABELS: Record<AiRunProgress['phase'], string> = {
  queued: '任务已收到，等待开始',
  preparing: '正在准备回复',
  attachments: '正在准备附件内容',
  context: '正在整理本次参考内容',
  connecting: '正在连接模型',
  waiting: '正在等待模型响应',
  compacting: '正在整理较早上下文',
  searching: '正在搜索互联网资料',
  reading: '正在阅读网页原文',
  thinking: '模型正在思考',
  tools: '正在执行工作区任务',
  saving: '正在写入工作区笔记',
  responding: '正在回答',
  finishing: '正在保存回复',
};

/** Facts from server stages and the transport; elapsed time never invents a completion percentage. */
export function describeRunProgress(input: {
  progress?: AiRunProgress; connection?: RunConnection; startedAt?: string; now: number;
  activeToolLabel?: string; completedSteps: number; hasContent: boolean; thinking?: boolean;
}) {
  const started = Date.parse(input.startedAt || '');
  const elapsedSeconds = Number.isFinite(started) ? Math.max(0, Math.floor((input.now - started) / 1000)) : 0;
  const phase = input.progress?.phase ?? (input.thinking ? 'thinking' : input.hasContent ? 'responding' : 'queued');
  const reconnecting = input.connection === 'reconnecting' || input.connection === 'paused';
  const label = reconnecting ? '正在恢复连接' : input.activeToolLabel || PHASE_LABELS[phase];
  let detail = input.completedSteps ? `已完成 ${input.completedSteps} 个步骤` : '任务会在后台继续';
  if (reconnecting) detail = '正在取回同一任务的进度，无需重新发送';
  else if (phase === 'searching') detail = '正在检索最新公开来源与一手资料';
  else if (phase === 'reading') detail = '正在抓取并核对网页完整正文';
  else if (phase === 'saving') detail = '正在将整理结果写入工作区';
  else if (elapsedSeconds >= 30 && ['connecting', 'waiting', 'thinking'].includes(phase)) detail = '这次响应较慢，可以离开页面，稍后回来查看';
  else if (phase === 'waiting' && input.completedSteps) detail = `已完成 ${input.completedSteps} 个步骤，等待模型继续回复`;
  else if (phase === 'connecting' || phase === 'waiting') detail = input.completedSteps ? `已完成 ${input.completedSteps} 个步骤` : '已发送请求，等待模型返回内容';
  return { label, detail, elapsedSeconds, phase };
}
