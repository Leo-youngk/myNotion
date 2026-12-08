import test from 'node:test';
import assert from 'node:assert/strict';
import { DeltaBatcher, STREAM_FLUSH_MIN_MS, type BatcherClock } from './chatDeltaBatcher';

/** A display with a fixed refresh rate; `run(ms)` advances time frame by frame. */
function fakeDisplay(hz: number) {
  const frameMs = 1000 / hz;
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const clock: BatcherClock = {
    now: () => now,
    raf: (cb) => { const id = nextId++; pending.set(id, cb); return id; },
    cancelRaf: (id) => { pending.delete(id); },
  };
  return {
    clock,
    get now() { return now; },
    /** Advance one frame; `tick` runs first (network data arriving between frames). */
    frame(tick?: () => void) {
      now += frameMs;
      tick?.();
      const callbacks = [...pending.values()];
      pending.clear();
      callbacks.forEach((cb) => cb());
    },
  };
}

test('the first delta after idle is delivered on the very next frame', () => {
  const display = fakeDisplay(60);
  const flushed: [string, string][] = [];
  const batcher = new DeltaBatcher((id, text) => flushed.push([id, text]), display.clock);
  batcher.push('m1', '你好');
  assert.deepEqual(flushed, []);
  display.frame();
  assert.deepEqual(flushed, [['m1', '你好']]);
});

test('a stream commits at most once per interval whatever the display rate, and never loses text', () => {
  for (const hz of [60, 120]) {
    const display = fakeDisplay(hz);
    const flushedAt: number[] = [];
    let received = '';
    const batcher = new DeltaBatcher((_id, text) => { received += text; flushedAt.push(display.now); }, display.clock);
    let sent = '';
    // 30 tokens per second of 5 characters for 3 seconds.
    const frames = 3 * hz;
    for (let i = 0; i < frames; i++) {
      display.frame(() => {
        if (i % Math.round(hz / 30) === 0) { const token = `词${i}。`; sent += token; batcher.push('m1', token); }
      });
    }
    batcher.flush();
    assert.equal(received, sent, 'every character is delivered');
    for (let i = 1; i < flushedAt.length - 1; i++) {
      assert.ok(flushedAt[i] - flushedAt[i - 1] >= STREAM_FLUSH_MIN_MS - 1e-6, `commits ${hz} Hz: gap ${flushedAt[i] - flushedAt[i - 1]} ms`);
    }
    // 90 tokens in 3 s: before this change every token commit was per frame (>= 90 commits at 30 tokens/s,
    // up to 360 for a model that streams every frame); now at most one per interval.
    assert.ok(flushedAt.length <= Math.ceil(3000 / STREAM_FLUSH_MIN_MS) + 1, `${hz} Hz: ${flushedAt.length} commits`);
  }
});

test('flush() is synchronous and cancel() drops what belonged to the old thread', () => {
  const display = fakeDisplay(60);
  const flushed: string[] = [];
  const batcher = new DeltaBatcher((_id, text) => flushed.push(text), display.clock);
  batcher.push('m1', 'a');
  batcher.push('m1', 'b');
  batcher.flush();
  assert.deepEqual(flushed, ['ab']);
  batcher.push('m1', 'c');
  batcher.cancel();
  display.frame();
  display.frame();
  assert.deepEqual(flushed, ['ab']);
});

test('switching to another message flushes the previous one first, in order', () => {
  const display = fakeDisplay(60);
  const flushed: [string, string][] = [];
  const batcher = new DeltaBatcher((id, text) => flushed.push([id, text]), display.clock);
  batcher.push('m1', 'x');
  batcher.push('m2', 'y');
  batcher.flush();
  assert.deepEqual(flushed, [['m1', 'x'], ['m2', 'y']]);
});
