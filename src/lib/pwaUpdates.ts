export interface PwaUpdateState {
  available: boolean;
  busy: boolean;
  error: string;
}

const preparations = new Set<() => void | Promise<void>>();
export function registerUpdatePreparation(prepare: () => void | Promise<void>) {
  preparations.add(prepare);
  return () => { preparations.delete(prepare); };
}
export async function prepareForAppUpdate() {
  await Promise.all([...preparations].map((prepare) => prepare()));
}

export class PwaUpdateController {
  private state: PwaUpdateState = { available: false, busy: false, error: '' };
  private listeners = new Set<() => void>();
  private registration?: ServiceWorkerRegistration;
  private requested = false;
  private changed = false;
  private reloading = false;
  private checking = false;
  private activationTimer?: ReturnType<typeof setTimeout>;
  constructor(private options: { prepare: () => Promise<void>; reload: () => void }) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(patch: Partial<PwaUpdateState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  connect(registration: ServiceWorkerRegistration, container: ServiceWorkerContainer) {
    this.registration = registration;
    let controlled = Boolean(container.controller);
    const showWaiting = () => {
      if (registration.waiting && (registration.active || container.controller)) this.publish({ available: true });
    };
    const watchInstalling = () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') showWaiting();
      });
    };
    registration.addEventListener('updatefound', watchInstalling);
    container.addEventListener('controllerchange', () => {
      if (!controlled) { controlled = true; return; }
      this.changed = true;
      if (this.requested) this.reloadOnce();
      else this.publish({ available: true });
    });
    watchInstalling();
    showWaiting();
  }
  async check() {
    if (!this.registration || this.checking || this.registration.installing || this.state.busy) return;
    this.checking = true;
    try { await this.registration.update(); } catch { /* Retry on the next wake. */ }
    finally { this.checking = false; }
  }
  private reloadOnce() {
    if (this.reloading) return;
    this.reloading = true;
    clearTimeout(this.activationTimer);
    this.options.reload();
  }
  apply = async () => {
    if (!this.state.available || this.state.busy || this.reloading) return;
    this.publish({ busy: true, error: '' });
    let preparationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.options.prepare(),
        new Promise<never>((_, reject) => {
          preparationTimer = setTimeout(() => reject(new Error('本机保存尚未完成，请稍后重试')), 10_000);
        }),
      ]);
      this.requested = true;
      if (this.changed) { this.reloadOnce(); return; }
      const waiting = this.registration?.waiting;
      if (!waiting) {
        // Still downloading: retry later. Otherwise the new worker already activated without this page
        // seeing `controllerchange` (suspended PWA, another client), so a reload is the update.
        if (this.registration?.installing) throw new Error('新版尚未准备好，请稍后重试');
        this.reloadOnce();
        return;
      }
      this.activationTimer = setTimeout(() => {
        this.requested = false;
        this.publish({ busy: false, error: '更新未完成，请重试' });
      }, 15_000);
      waiting.postMessage({ type: 'SKIP_WAITING' });
    } catch (error) {
      clearTimeout(this.activationTimer);
      this.requested = false;
      this.publish({ busy: false, error: error instanceof Error ? error.message : '更新失败，请重试' });
    } finally {
      clearTimeout(preparationTimer);
    }
  };
}
