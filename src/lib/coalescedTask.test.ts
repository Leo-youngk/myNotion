import test from 'node:test';
import assert from 'node:assert/strict';
import { CoalescedTask } from './coalescedTask';

test('a mutation during a refresh is observed without waiting for the next polling interval', async () => {
  const queue = new CoalescedTask();
  const releases: Array<() => void> = [];
  let calls = 0;
  const task = () => { calls++; return new Promise<void>((resolve) => releases.push(resolve)); };
  const first = queue.run(task);
  await Promise.resolve();
  assert.equal(queue.run(task), first);
  assert.equal(queue.run(task), first);
  releases.shift()!();
  await Promise.resolve();
  assert.equal(calls, 2);
  releases.shift()!();
  await first;
  const next = queue.run(task);
  await Promise.resolve();
  assert.equal(calls, 3);
  releases.shift()!();
  await next;
});

test('a failed refresh releases the queue for retry', async () => {
  const queue = new CoalescedTask();
  await assert.rejects(queue.run(() => { throw new Error('network'); }), /network/);
  let retried = false;
  await queue.run(async () => { retried = true; });
  assert.equal(retried, true);
});
