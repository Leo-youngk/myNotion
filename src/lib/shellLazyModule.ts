/**
 * A module that is fetched on first use. `get()` is synchronous once loaded, so a render can use it
 * immediately and only the first user pays the (service-worker-cached) fetch.
 */
export interface LazyModule<T> {
  get(): T | null;
  load(): Promise<T>;
}

export function createLazyModule<M, T = M>(loader: () => Promise<M>, derive: (module: M) => T = (module) => module as unknown as T): LazyModule<T> {
  let value: T | null = null;
  let pending: Promise<T> | null = null;
  return {
    get: () => value,
    load() {
      if (value) return Promise.resolve(value);
      pending ??= loader().then(
        (module) => (value = derive(module)),
        (error) => {
          pending = null; // a failed chunk fetch must be retryable
          throw error;
        },
      );
      return pending;
    },
  };
}
