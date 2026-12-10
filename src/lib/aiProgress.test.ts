import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRunProgress } from './aiProgress';
import type { ToolReceipt } from '../types/workspace';

test('long waits show elapsed time without inventing reasoning or completion progress', () => {
  const waiting = describeRunProgress({ progress: { phase: 'waiting', since: '2026-12-07T00:00:00Z' }, startedAt: '2026-12-07T00:00:00Z', now: Date.parse('2026-12-07T00:00:42Z'), completedSteps: 0, hasContent: false });
  assert.equal(waiting.label, '等待模型响应'); assert.equal(waiting.elapsedSeconds, 42); assert.equal(waiting.showElapsed, true);
  assert.match(waiting.detail, /响应较慢/); assert.ok(!waiting.label.includes('思考')); assert.ok(!JSON.stringify(waiting).includes('%'));
  const reconnecting = describeRunProgress({ ...waiting, connection: 'reconnecting', now: 0, completedSteps: 2, hasContent: true });
  assert.equal(reconnecting.label, '正在恢复连接'); assert.match(reconnecting.detail, /同一个任务/);
});

test('completed steps and summary work have concrete labels and invalid clocks never show NaN', () => {
  const result = describeRunProgress({ progress: { phase: 'compacting', since: 'invalid' }, startedAt: 'invalid', now: Date.now(), completedSteps: 3, hasContent: false });
  assert.equal(result.label, '正在整理较早的对话'); assert.equal(result.elapsedSeconds, 0); assert.equal(result.detail, '已完成 3 个步骤');
  assert.equal(result.showElapsed, false, 'a fast reply never flashes "0 秒"');
});

test('search steps show the real query, the site being read and the sources found', () => {
  const base = { startedAt: '2026-12-07T00:00:00Z', now: Date.parse('2026-12-07T00:00:05Z'), completedSteps: 0, hasContent: false };
  const searching = describeRunProgress({ ...base, progress: { phase: 'searching', since: base.startedAt }, activeToolLabel: '正在联网搜索', activeToolName: 'web_search', activeToolDetail: 'Cloudflare Workers 定价' });
  assert.equal(searching.label, '正在联网搜索'); assert.equal(searching.detail, '检索“Cloudflare Workers 定价”');
  const reading = describeRunProgress({ ...base, progress: { phase: 'reading', since: base.startedAt }, activeToolLabel: '正在阅读网页', activeToolName: 'web_fetch', activeToolDetail: 'developers.cloudflare.com' });
  assert.equal(reading.detail, 'developers.cloudflare.com');
  const receipt: ToolReceipt = { opId: 'o', toolName: 'web_search', status: 'success', summary: '已搜索',
    citations: [{ id: 'a', title: 'A', url: 'https://a.com', domain: 'a.com', accessedAt: '' }, { id: 'b', title: 'B', url: 'https://b.com', domain: 'b.com', accessedAt: '' }] };
  const found = describeRunProgress({ ...base, progress: { phase: 'waiting', since: base.startedAt }, lastReceipt: receipt, completedSteps: 1 });
  assert.equal(found.label, '已找到 2 个来源'); assert.match(found.detail, /a\.com、b\.com/);
  // Once text streams, the label is the answer itself, not the search.
  const answering = describeRunProgress({ ...base, progress: { phase: 'responding', since: base.startedAt }, lastReceipt: receipt, completedSteps: 1, hasContent: true });
  assert.equal(answering.label, '正在回答');
  // A failed search does not claim sources.
  const failed = describeRunProgress({ ...base, progress: { phase: 'waiting', since: base.startedAt }, lastReceipt: { ...receipt, status: 'error' }, completedSteps: 0 });
  assert.equal(failed.label, '等待模型响应');
});
