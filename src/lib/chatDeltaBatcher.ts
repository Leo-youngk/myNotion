/**
 * Coalesces streamed text deltas so React state is committed at most once per `minIntervalMs`
 * (and at most once per animation frame). The reply renderer interpolates the visible text per
 * frame on its own (`useSmoothStreamingText`), so the source can update at ~25 Hz without a visible
 * difference while the whole panel stops re-rendering at display rate (up to 120 Hz on ProMotion).
 *
 * The first delta after an idle period is delivered on the next frame (no added latency).
 * `flush()` is synchronous and is what terminal events, thread switches and visibility changes use,
 * so throttling can never delay or lose text.
 */
export interface BatcherClock {
  now(): number;
  raf(cb: () => void): number;
  cancelRaf(id: number): void;
}

export const STREAM_FLUSH_MIN_MS = 40;

export class DeltaBatcher {
  private buffer: { id: string; text: string } | null = null;
  private frame: number | null = null;
  private lastFlushAt = -Infinity;

  constructor(
    private readonly onFlush: (messageId: string, text: string) => void,
    private readonly clock: BatcherClock,
    private readonly minIntervalMs = STREAM_FLUSH_MIN_MS,
  ) {}

  push(messageId: string, delta: string) {
    if (this.buffer && this.buffer.id === messageId) this.buffer.text += delta;
    else {
      this.flush();
      this.buffer = { id: messageId, text: delta };
    }
    this.schedule();
  }

  /** Delivers everything buffered right now. */
  flush() {
    if (this.frame !== null) { this.clock.cancelRaf(this.frame); this.frame = null; }
    const buffer = this.buffer;
    this.buffer = null;
    if (!buffer || !buffer.text) return;
    this.lastFlushAt = this.clock.now();
    this.onFlush(buffer.id, buffer.text);
  }

  /** Drops buffered text and pending frames (the thread it belonged to is gone). */
  cancel() {
    if (this.frame !== null) { this.clock.cancelRaf(this.frame); this.frame = null; }
    this.buffer = null;
  }

  private schedule() {
    if (this.frame !== null || !this.buffer) return;
    this.frame = this.clock.raf(() => {
      this.frame = null;
      if (!this.buffer) return;
      if (this.clock.now() - this.lastFlushAt < this.minIntervalMs) { this.schedule(); return; }
      this.flush();
    });
  }
}
