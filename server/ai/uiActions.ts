import { uiSpecsInMessage, validUiDate, type UiPlanItem } from '../../src/lib/generatedUi';
import type { WorkspaceStore } from '../db/store';
import { executeWorkspaceTool } from './tools';
import { createHash } from 'node:crypto';
import type { ToolReceipt } from '../../src/types/workspace';
const inFlight = new WeakMap<WorkspaceStore, Map<string, Promise<ToolReceipt>>>();

export async function applyUiAction(store: WorkspaceStore, body: unknown) {
  const key = body && typeof body === 'object' ? JSON.stringify([(body as Record<string, unknown>).messageId, (body as Record<string, unknown>).cardId]) : 'invalid';
  let actions = inFlight.get(store);
  if (!actions) { actions = new Map(); inFlight.set(store, actions); }
  const existing = actions.get(key);
  if (existing) return existing;
  const action = executeUiAction(store, body);
  actions.set(key, action);
  try { return await action; } finally { actions.delete(key); }
}
async function executeUiAction(store: WorkspaceStore, body: unknown) {
  if (!body || typeof body !== 'object') throw new Error('请求无效');
  const input = body as Record<string, unknown>;
  const msg = typeof input.messageId === 'string' ? store.getMessage(input.messageId) : undefined;
  if (!msg || msg.role !== 'assistant' || msg.status !== 'complete' || msg.supersededBy) throw new Error('请等待回复完成后再操作');
  const specs = uiSpecsInMessage(msg.content).filter(s => s.id === input.cardId);
  if (specs.length !== 1) throw new Error('找不到此交互内容');
  const spec = specs[0];
  if (store.listRuns().some(r => r.threadId === msg.threadId && (r.state === 'queued' || r.state === 'running'))) throw new Error('请等待当前回复完成后再操作');
  const previous = msg.toolReceipts?.find(r => r.uiCardId === spec.id);
  if (previous && !input.undo) return previous;
  if (previous?.status === 'cancelled' && input.undo) return previous;
  const persist = (receipt: import('../../src/types/workspace').ToolReceipt) => {
    receipt.uiCardId = spec.id;
    store.atomic(() => {
      const latest = store.getMessage(msg.id)!;
      store.updateMessage(msg.id, { toolReceipts: [...(latest.toolReceipts || []).filter(r => r.opId !== receipt.opId && r.uiCardId !== spec.id), receipt] });
      for (const run of store.listRuns().filter(r => r.assistantMessageId === msg.id)) store.saveRun({ ...run, receipts: [...run.receipts.filter(r => r.opId !== receipt.opId && r.uiCardId !== spec.id), receipt] });
    }, { source: 'user' });
    return receipt;
  };
  if (input.undo) {
    if (!previous || previous.status !== 'success' || !previous.reversible) throw new Error('此操作不能撤销');
    const result = await executeWorkspaceTool(store, 'undo_operation', { operation_id: previous.opId }, { runId: 'ui-' + msg.id, toolCallId: spec.id + '-undo', userInstruction: '撤销刚才的保存或分组', source: 'user' });
    if (result.receipt.status !== 'success') throw new Error(result.receipt.summary);
    return persist({ ...result.receipt, uiState: previous.uiState, status: 'cancelled', reversible: false, summary: '已撤销' });
  }
  let tool = 'create_page'; let args: Record<string, unknown>;
  if (spec.type === 'pages') {
    if (!Array.isArray(input.pageIds) || !input.pageIds.length || input.pageIds.length > 50 || !input.pageIds.every(id => typeof id === 'string' && spec.pageIds.includes(id))) throw new Error('请选择此集合中的页面');
    const parent = input.parentId;
    if (typeof parent !== 'string' || (parent && (!store.getPage(parent) || store.getPage(parent)?.deletedAt))) throw new Error('目标页面不存在');
    const revisions = input.revisions as Record<string, unknown> | undefined;
    tool = 'reorganize_pages'; args = { moves: [...new Set(input.pageIds)].map(id => {
      if (!Number.isSafeInteger(revisions?.[id])) throw new Error('页面版本无效，请刷新后再试');
      return { page_id: id, parent_id: parent || null, base_revision: revisions![id] };
    }) };
  } else if (spec.type === 'plan') {
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50 || !input.items.every(i => i && typeof i === 'object' && typeof i.text === 'string' && i.text.trim() && i.text.length <= 500 && spec.items.some(t => t.id === i.id) && (!i.date || validUiDate(i.date))) || new Set(input.items.map(i => i.id)).size !== input.items.length) throw new Error('请检查计划内容和日期');
    args = { title: spec.title, blocks: (input.items as UiPlanItem[]).map(i => ({ type: 'todo', content: (i.date ? i.date + ' · ' : '') + i.text.trim(), props: { checked: false } })) };
  } else {
    args = { title: spec.title, blocks: spec.columns.flatMap(c => [{ type: 'heading_3', content: c.title }, ...c.points.map(p => ({ type: 'bullet_list', content: p }))]) };
  }
  // Human button presses use the same version checks, idempotency, receipts and undo as workspace tools.
  const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 20);
  const result = await executeWorkspaceTool(store, tool, args, { runId: 'ui-' + msg.id, toolCallId: spec.id + '-' + fingerprint, userInstruction: '用户点击保存或整理选中的内容', source: 'user', threadId: msg.threadId });
  if (result.receipt.status !== 'success') throw new Error(result.receipt.summary);
  result.receipt.uiState = { items: spec.type === 'plan' ? (input.items as UiPlanItem[]).map(i => ({ id: i.id, text: i.text.trim(), ...(i.date ? { date: i.date } : {}) })) : [], pageIds: spec.type === 'pages' ? [...new Set(input.pageIds as string[])] : [], parentId: spec.type === 'pages' ? input.parentId as string : '' };
  return persist(result.receipt);
}
