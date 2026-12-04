/** Burst callers share a refresh; a mutation during it guarantees a trailing refresh. */
export class CoalescedTask {
  private running: Promise<void> | null = null;
  private pending = false;

  run(task: () => Promise<void>): Promise<void> {
    this.pending = true;
    return this.running ??= Promise.resolve().then(() => this.drain(task));
  }

  private async drain(task: () => Promise<void>) {
    try {
      do {
        this.pending = false;
        await task();
      } while (this.pending);
    } finally { this.running = null; }
  }
}
