import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRunProgress } from './aiProgress';

test('long waits show elapsed time without inventing reasoning or completion progress', () => {
  const waiting = describeRunProgress({ progress: { phase: 'waiting', since: '2026-12-07T00:00:00Z' }, startedAt: '2026-12-07T00:00:00Z', now: Date.parse('2026-12-07T00:00:42Z'), completedSteps: 0, hasContent: false });
  assert.equal(waiting.label, '正在等待模型响应'); assert.equal(waiting.elapsedSeconds, 42);
  assert.match(waiting.detail, /响应较慢/); assert.ok(!waiting.label.includes('思考')); assert.ok(!JSON.stringify(waiting).includes('%'));
  const reconnecting = describeRunProgress({ ...waiting, connection: 'reconnecting', now: 0, completedSteps: 2, hasContent: true });
  assert.equal(reconnecting.label, '正在恢复连接'); assert.match(reconnecting.detail, /同一任务/);
});

test('completed steps and summary work have concrete labels and invalid clocks never show NaN', () => {
  const result = describeRunProgress({ progress: { phase: 'compacting', since: 'invalid' }, startedAt: 'invalid', now: Date.now(), completedSteps: 3, hasContent: false });
  assert.equal(result.label, '正在整理较早上下文'); assert.equal(result.elapsedSeconds, 0); assert.equal(result.detail, '已完成 3 个步骤');
});
