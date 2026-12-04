/** Join speculative and foreground reads. Invalidated requests cannot repopulate a new session. */
export class SupersededReadError extends Error {
  constructor() { super('读取已失效'); this.name = 'SupersededReadError'; }
}

export class SharedRead<T> {
  private pending = new Map<string, Promise<T>>();

  run(key: string, load: () => Promise<T>, commit: (value: T) => T): Promise<T> {
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = Promise.resolve().then(load).then((value) => {
      if (this.pending.get(key) !== request) throw new SupersededReadError();
      return commit(value);
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }

  invalidate(key: string): void { this.pending.delete(key); }
  clear(): void { this.pending.clear(); }
}
