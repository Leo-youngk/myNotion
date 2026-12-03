/** Preserve SSE frames/IDs while coalescing network chunks and respecting reader backpressure. */
export class SseTransport {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private queue: string[] = [];
  private queuedChars = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closing = false;
  private disposed = false;
  private cleanups: (() => void)[] = [];
  private encoder = new TextEncoder();

  constructor(signal?: AbortSignal) {
    this.stream = new ReadableStream({
      start: (controller) => { this.controller = controller; },
      pull: () => this.flush(),
      cancel: () => this.dispose(),
    });
    if (signal) {
      const abort = () => { try { this.controller.close(); } catch { /* disconnected */ } this.dispose(); };
      signal.addEventListener('abort', abort, { once: true });
      this.onClose(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    }
  }

  onClose(cleanup: () => void): void {
    if (this.disposed) cleanup(); else this.cleanups.push(cleanup);
  }

  send(frame: string, immediate = false): void {
    if (this.disposed || this.closing) return;
    this.queue.push(frame);
    this.queuedChars += frame.length;
    // A stalled subscriber reconnects using the existing sequence/snapshot mechanism.
    if (this.queuedChars > 4_000_000 && this.queue.length > 1) {
      this.controller.error(new Error('SSE subscriber is too slow; reconnect to resume'));
      this.dispose();
      return;
    }
    if (immediate) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, 8);
  }

  close(): void {
    if (this.disposed) return;
    this.closing = true;
    this.flush();
  }

  private flush(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.queue.length && (this.controller.desiredSize ?? 0) > 0) {
      let count = 0, chars = 0;
      do { chars += this.queue[count++].length; } while (count < this.queue.length && chars < 64_000);
      const frame = this.queue.splice(0, count).join('');
      this.queuedChars -= frame.length;
      try { this.controller.enqueue(this.encoder.encode(frame)); } catch { this.dispose(); return; }
    }
    if (this.closing && !this.queue.length) {
      try { this.controller.close(); } catch { /* disconnected */ }
      this.dispose();
    }
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.timer);
    this.queue = [];
    this.queuedChars = 0;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
}
