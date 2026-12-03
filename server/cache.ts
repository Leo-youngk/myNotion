/** Bounded per-workspace memoization. Versions include every dependency, including rollback. */
export class VersionCache<T> {
  private entries = new Map<string, { version: string; value: T }>();
  constructor(private readonly capacity = 64, private readonly shouldCache: (value: T) => boolean = () => true) {}

  get(key: string, version: string, build: () => T): T {
    const hit = this.entries.get(key);
    if (hit?.version === version) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    const value = build();
    this.entries.delete(key);
    if (!this.shouldCache(value)) return value;
    this.entries.set(key, { version, value });
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    return value;
  }
}
