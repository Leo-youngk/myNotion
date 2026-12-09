import test from 'node:test';
import assert from 'node:assert/strict';
import type { AiRunSnapshot } from '../types/workspace';
import { RunCursor, RunSubscriptionSlot, isRunInProgress, keepLongerRunText } from './chatRunState';

const T0 = '2026-12-08T00:00:00.000Z';
const run = (over: Partial<AiRunSnapshot> & { seq: number; text: string }): AiRunSnapshot => ({
  runId: 'run-1', requestId: 'req-1', threadId: 't1', userMessageId: 'u', assistantMessageId: 'a', modelRef: 'm',
  state: 'running', receipts: [], startedAt: T0, updatedAt: T0, ...over,
});

test('snapshots only move forward by seq, from any transport', () => {
  const cursor = new RunCursor();
  assert.equal(cursor.acceptSnapshot(run({ seq: 1, text: '第一段。' })), true);
  assert.equal(cursor.acceptSnapshot(run({ seq: 5, text: '第一段。第二段。' })), true);
  assert.equal(cursor.acceptSnapshot(run({ seq: 3, text: '第一段。' })), false, 'slower HTTP read computed at seq 3');
  assert.equal(cursor.seq, 5);
  assert.equal(cursor.acceptSnapshot(run({ seq: 5, text: '第一段。第二段。' })), true, 'same seq is idempotent');
});

test('a delta is applied once and only after the snapshot that already contains older deltas', () => {
  const cursor = new RunCursor();
  cursor.follow('run-1', 't1');
  assert.equal(cursor.acceptSnapshot(run({ seq: 5, text: 'ABCDE' })), true);
  assert.equal(cursor.acceptDelta('run-1', 4), false, 'already inside the snapshot');
  assert.equal(cursor.acceptDelta('run-1', 5), false);
  assert.equal(cursor.acceptDelta('run-1', 6), true);
  assert.equal(cursor.acceptDelta('run-1', 6), false, 'duplicate after a reconnect');
  assert.equal(cursor.acceptDelta('other-run', 7), false, 'delta of a run this panel does not follow');
});

test('terminal absorbs: nothing in progress, older or from the same run can reopen it', () => {
  const cursor = new RunCursor();
  assert.equal(cursor.acceptSnapshot(run({ seq: 9, text: '完成。', state: 'completed' })), true);
  assert.equal(cursor.terminal, true);
  assert.equal(cursor.acceptSnapshot(run({ seq: 4, text: '完', state: 'running' })), false);
  assert.equal(cursor.acceptSnapshot(run({ seq: 12, text: '完成。继续', state: 'running' })), false);
  assert.equal(cursor.acceptDelta('run-1', 13), false);
  assert.equal(cursor.acceptSnapshot(run({ seq: 9, text: '完成。', state: 'completed' })), true, 'terminal refresh is idempotent');
  assert.equal(cursor.acceptSnapshot(run({ seq: 3, text: '旧', state: 'error' })), false, 'older terminal is stale');
});

test('a terminal snapshot is authoritative even if the persisted live seq looks higher', () => {
  const cursor = new RunCursor();
  cursor.acceptSnapshot(run({ seq: 40, text: '很长的已显示文本' }));
  assert.equal(cursor.acceptSnapshot(run({ seq: 12, text: '很长的已显示文本', state: 'interrupted' })), true, 'otherwise the UI could stay "streaming" forever');
  assert.equal(cursor.live, false);
});

test('a run that is still in progress is not replaced by a stale snapshot of another run', () => {
  const cursor = new RunCursor();
  cursor.follow('run-2', 't1'); // the user just sent a new message
  assert.equal(cursor.acceptSnapshot(run({ runId: 'run-1', seq: 9, text: '上一轮', state: 'completed' })), false, 'late HTTP answer about the previous run');
  assert.equal(cursor.runId, 'run-2');
  assert.equal(cursor.acceptSnapshot(run({ runId: 'run-2', seq: 1, text: '' })), true);
  // Once its start time is known, an older run's in-progress snapshot cannot take over either.
  assert.equal(cursor.acceptSnapshot(run({ runId: 'run-1', seq: 3, text: 'x', startedAt: '2026-12-07T00:00:00.000Z' })), false);
});

test('model check: any interleaving of snapshots and deltas never shows less text and ends exactly at the final text', () => {
  const pieces = Array.from({ length: 24 }, (_, i) => `第${i + 1}句。`);
  const full = pieces.join('');
  const prefix = (n: number) => pieces.slice(0, n).join('');
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let trial = 0; trial < 300; trial++) {
    const cursor = new RunCursor();
    cursor.follow('run-1', 't1');
    let shown = '';
    const apply = (frame: { kind: 'snapshot'; n: number; done?: boolean } | { kind: 'delta'; n: number }) => {
      const before = shown;
      if (frame.kind === 'snapshot') {
        const snap = run({ seq: frame.n, text: prefix(frame.n), state: frame.done ? 'completed' : 'running' });
        if (cursor.acceptSnapshot(snap)) shown = keepLongerRunText(shown, snap.text);
      } else if (cursor.acceptDelta('run-1', frame.n)) shown += pieces[frame.n - 1];
      assert.ok(full.startsWith(shown), `shown text diverged: ${shown}`);
      assert.ok(shown.length >= before.length, 'reply text shrank');
    };
    // SSE: first a snapshot at the connection point, then in-order deltas (the server replays missed ones).
    const sseStart = 1 + Math.floor(rnd() * 10);
    const frames: Parameters<typeof apply>[0][] = [{ kind: 'snapshot', n: sseStart }];
    for (let n = sseStart + 1; n <= pieces.length; n++) frames.push({ kind: 'delta', n });
    frames.push({ kind: 'snapshot', n: pieces.length, done: true });
    // HTTP reads: arbitrary snapshot points delivered at arbitrary moments, possibly older than the SSE ones.
    const merged: typeof frames = [];
    let sseIndex = 0;
    const http = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({ kind: 'snapshot' as const, n: 1 + Math.floor(rnd() * pieces.length) }));
    while (sseIndex < frames.length || http.length) {
      if (http.length && (sseIndex >= frames.length || rnd() < 0.25)) merged.push(http.shift()!);
      else merged.push(frames[sseIndex++]);
    }
    merged.forEach(apply);
    assert.equal(shown, full, 'the final text is exactly the server text');
    assert.equal(cursor.terminal, true);
  }
});

test('keepLongerRunText only protects against an older checkpoint of the same text', () => {
  assert.equal(keepLongerRunText('开始，然后已经收到', '开始'), '开始，然后已经收到');
  assert.equal(keepLongerRunText('开始', '开始，然后'), '开始，然后');
  assert.equal(keepLongerRunText('旧的回复', '全新的回复'), '全新的回复', 'a different text is replaced, not kept');
  assert.equal(keepLongerRunText(undefined, '新'), '新');
  assert.equal(isRunInProgress('queued') && isRunInProgress('running') && !isRunInProgress('completed'), true);
});

test('subscription slot: opening replaces and closes the previous stream, close always unsubscribes, stale tokens are not current', () => {
  const slot = new RunSubscriptionSlot();
  const closed: string[] = [];
  const first = slot.open('run-A', 't-A', () => () => closed.push('A'));
  assert.equal(slot.isCurrent(first), true);
  assert.equal(slot.isOpenFor('run-A'), true);
  const second = slot.open('run-B', 't-B', () => () => closed.push('B'));
  assert.deepEqual(closed, ['A']);
  assert.equal(slot.isCurrent(first), false, 'late frames of A are ignored');
  assert.equal(slot.isCurrent(second), true);
  slot.close();
  assert.deepEqual(closed, ['A', 'B']);
  assert.equal(slot.active, false);
  slot.close();
  assert.deepEqual(closed, ['A', 'B'], 'closing twice unsubscribes once');
  assert.equal(slot.isCurrent(second), false);
});

test('subscription slot: a stream replaced while it was still starting is closed immediately', () => {
  const slot = new RunSubscriptionSlot();
  const closed: string[] = [];
  slot.open('run-A', 't', () => {
    slot.open('run-B', 't', () => () => closed.push('B'));
    return () => closed.push('A');
  });
  assert.deepEqual(closed, ['A']);
  assert.equal(slot.runId, 'run-B');
});
