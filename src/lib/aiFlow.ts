import type { ToolReceipt } from '../types/workspace';

/**
 * Event adapter for the AI waiting flow (docs: myNotion AI 等待状态流规范). Everything here comes from events the
 * server actually sent: `tool_start` (with the call's id once its arguments are known) and `tool_result` receipts.
 * Nothing is scripted or timed.
 */

/** A tool call that has started and has no receipt yet. `id` is the opId its receipt will carry. */
export interface LiveToolCall {
  id: string;
  toolName: string;
  detail?: string;
}

/** Adds a call, or fills in its detail. A repeated event for the same id never adds a second node. */
export function trackToolStart(
  calls: readonly LiveToolCall[],
  event: { toolCallId?: string; toolName?: string; detail?: string },
): readonly LiveToolCall[] {
  if (!event.toolCallId || !event.toolName) return calls;
  const index = calls.findIndex((call) => call.id === event.toolCallId);
  if (index < 0) return [...calls, { id: event.toolCallId, toolName: event.toolName, ...(event.detail ? { detail: event.detail } : {}) }];
  if (!event.detail || calls[index].detail === event.detail) return calls;
  const next = calls.slice();
  next[index] = { ...calls[index], detail: event.detail };
  return next;
}

/** The call's receipt arrived: it is no longer running. */
export function trackToolResult(calls: readonly LiveToolCall[], opId: string): readonly LiveToolCall[] {
  return calls.some((call) => call.id === opId) ? calls.filter((call) => call.id !== opId) : calls;
}

export type FlowStepState = 'active' | 'done' | 'error';

export interface FlowChip {
  key: string;
  label: string;
  pageId?: string;
  icon?: string | null;
}

export interface FlowStep {
  /** Position-based: steps only ever append, so a step keeps its key from "running" to "done" and never remounts. */
  key: string;
  toolName: string;
  title: string;
  state: FlowStepState;
  detail: string;
  chips: FlowChip[];
  /** Chips beyond the visible ones. */
  moreChips: number;
  /** Calls merged into this step (consecutive calls of the same tool). */
  count: number;
}

type Member =
  | { kind: 'receipt'; toolName: string; receipt: ToolReceipt }
  | { kind: 'live'; toolName: string; detail?: string };

const MAX_CHIPS = 4;

function hostOf(value: string | undefined): string {
  if (!value) return '';
  try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return value.replace(/^www\./, ''); }
}

function liveDetail(toolName: string, detail?: string): string {
  if (!detail) return '';
  return toolName === 'web_search' ? `检索“${detail}”` : detail;
}

/**
 * Timeline steps for one reply: finished calls in receipt order, then the calls still running. Consecutive calls of the
 * same tool form one step (three parallel page reads are one "读取页面" step with three page chips). Generated-UI saves
 * are user actions, not AI steps, and stay out.
 */
export function buildFlowSteps(input: {
  receipts: readonly ToolReceipt[];
  live: readonly LiveToolCall[];
  /** A tool whose name was seen in the stream before its arguments (and id) arrived. */
  pendingToolName?: string | null;
  pendingDetail?: string | null;
  titleOf: (toolName: string) => string;
}): FlowStep[] {
  const receipts = input.receipts.filter((receipt) => !receipt.uiCardId);
  const finished = new Set(receipts.map((receipt) => receipt.opId));
  const members: Member[] = receipts.map((receipt) => ({ kind: 'receipt', toolName: receipt.toolName, receipt }));
  const running = input.live.filter((call) => !finished.has(call.id));
  for (const call of running) members.push({ kind: 'live', toolName: call.toolName, detail: call.detail });
  if (!running.length && input.pendingToolName) {
    members.push({ kind: 'live', toolName: input.pendingToolName, detail: input.pendingDetail ?? undefined });
  }

  const groups: Member[][] = [];
  for (const member of members) {
    const last = groups[groups.length - 1];
    if (last && last[0].toolName === member.toolName) last.push(member);
    else groups.push([member]);
  }

  return groups.map((group, index) => {
    const toolName = group[0].toolName;
    const done = group.flatMap((member) => (member.kind === 'receipt' ? [member.receipt] : []));
    const active = group.filter((member): member is Extract<Member, { kind: 'live' }> => member.kind === 'live');
    const failed = done.filter((receipt) => receipt.status === 'error');
    const state: FlowStepState = active.length ? 'active' : done.length && failed.length === done.length ? 'error' : 'done';

    let detail = '';
    if (state === 'active') {
      const latest = [...active].reverse().find((member) => member.detail);
      detail = latest ? liveDetail(toolName, latest.detail) : done.length ? done[done.length - 1].summary : '';
    } else if (state === 'error') {
      const last = failed[failed.length - 1];
      detail = last.error || last.summary;
    } else {
      const lastOk = [...done].reverse().find((receipt) => receipt.status !== 'error') ?? done[done.length - 1];
      detail = group.length > 1 ? `共 ${group.length} 次 · ${lastOk.summary}` : lastOk.summary;
    }

    const chips: FlowChip[] = [];
    const seen = new Set<string>();
    const add = (chip: FlowChip) => { if (!chip.label || seen.has(chip.key)) return; seen.add(chip.key); chips.push(chip); };
    for (const receipt of done) {
      if (receipt.status === 'error') continue;
      if (receipt.pageId && receipt.pageTitle) add({ key: 'page:' + receipt.pageId, label: receipt.pageTitle, pageId: receipt.pageId, icon: receipt.pageIcon ?? null });
      for (const cite of receipt.citations || []) {
        const domain = cite.domain || hostOf(cite.url);
        add({ key: 'site:' + domain, label: domain });
      }
    }
    if (toolName === 'web_fetch') for (const member of active) add({ key: 'site:' + hostOf(member.detail), label: hostOf(member.detail) });

    return {
      key: 'step-' + index,
      toolName,
      title: input.titleOf(toolName),
      state,
      detail,
      chips: chips.slice(0, MAX_CHIPS),
      moreChips: Math.max(0, chips.length - MAX_CHIPS),
      count: group.length,
    };
  });
}
