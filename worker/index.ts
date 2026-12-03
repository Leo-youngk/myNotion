/// <reference types="@cloudflare/workers-types" />
/**
 * Cloudflare deployment: static PWA from Workers Assets, API inside one Durable Object.
 * A single DO instance owns the workspace (same in-memory model as the Node server), which keeps
 * streaming AI runs, revisions and conflict checks consistent for one personal user.
 */
import { runReleaseSmoke } from './releaseSmoke';
import { DurableObject } from 'cloudflare:workers';
import type { Hono } from 'hono';
import { createApiApp, type BlobStorage } from '../server/app';
import { WorkspaceStore } from '../server/db/store';
import { DurableWorkspacePersistence } from './persistence';
import { AgentOrchestrator } from '../server/ai/orchestrator';
import { ProviderSettings } from '../server/ai/providerSettings';
import { AttachmentService } from '../server/files/attachments';

interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ASSETS: Fetcher;
  PARSER: Fetcher;
  ACCESS_CODE?: string;
  RELEASE_SMOKE?: string;
  MYNOTION_CONFIG_KEY?: string;
}

const BLOB_CHUNK_BYTES = 1_000_000;

class DurableObjectBlobs implements BlobStorage {
  constructor(private readonly storage: DurableObjectStorage) {}

  async put(name: string, data: Uint8Array): Promise<void> {
    const count = Math.max(1, Math.ceil(data.length / BLOB_CHUNK_BYTES));
    const entries: Record<string, unknown> = { [`blob:${name}:count`]: count };
    for (let i = 0; i < count; i++) entries[`blob:${name}:${i}`] = data.slice(i * BLOB_CHUNK_BYTES, (i + 1) * BLOB_CHUNK_BYTES);
    await this.storage.put(entries);
  }

  async get(name: string): Promise<Uint8Array | null> {
    const count = await this.storage.get<number>(`blob:${name}:count`);
    if (!count) return null;
    const keys = Array.from({ length: count }, (_, i) => `blob:${name}:${i}`);
    const got = await this.storage.get<Uint8Array>(keys);
    if (got.size !== keys.length) throw new Error('附件存储缺少数据块');
    const parts = keys.map((key) => got.get(key)!);
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
  async delete(name: string): Promise<void> {
    const count = await this.storage.get<number>('blob:' + name + ':count');
    if (!count) return;
    await this.storage.delete(['blob:' + name + ':count', ...Array.from({ length: count }, (_, index) => 'blob:' + name + ':' + index)]);
  }
}

export class WorkspaceDO extends DurableObject<Env> {
  private app: Hono | null = null;
  private orchestrator!: AgentOrchestrator;
  private attachments!: AttachmentService;
  private alarmActive = false;
  private backgroundWork: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const persistence = await DurableWorkspacePersistence.open(ctx.storage);
      const store = new WorkspaceStore(persistence);
      const blobs = new DurableObjectBlobs(ctx.storage);
      const accessCode = () => this.env.ACCESS_CODE?.trim() || undefined;
      const providers = new ProviderSettings(store, () => this.env.MYNOTION_CONFIG_KEY || accessCode());
      this.attachments = new AttachmentService(store, blobs, async (bytes, mimeType) => {
        const response = await this.env.PARSER.fetch('https://parser.internal/parse', {
          method: 'POST', headers: { 'Content-Type': mimeType }, body: bytes as unknown as BodyInit,
          signal: AbortSignal.timeout(60_000),
        });
        const result = await response.json<{ text?: string; error?: string }>();
        if (!response.ok || typeof result.text !== 'string') throw new Error(result.error || '附件解析服务暂时不可用');
        return result.text;
      });
      this.orchestrator = new AgentOrchestrator(store, providers.read, blobs, this.attachments);
      this.app = createApiApp({
        store, orchestrator: this.orchestrator, providers, attachments: this.attachments, blobs, accessCode,
        requireAuthentication: true, scheduleWork: () => this.scheduleWork(),
      });
      if (this.attachments.hasPending() || this.orchestrator.hasQueued()) await this.scheduleWork();
    });
  }

  private async scheduleWork(): Promise<void> {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
    if (this.backgroundWork) return;
    // Yield once so preparing a long AI history does not run inline with the create-run response.
    const work = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      if (this.orchestrator.hasQueued()) console.info('ai_schedule', JSON.stringify({ phase: 'pump_started' }));
      while (this.attachments.hasPending() || this.orchestrator.hasQueued()) {
        await Promise.all([this.orchestrator.processQueue(), this.attachments.process()]);
        await this.ctx.storage.sync();
      }
    }).catch((error) => console.error('ai_schedule', JSON.stringify({ phase: 'pump_failed', errorName: error instanceof Error ? error.name : 'Error' })))
      .finally(() => { if (this.backgroundWork === work) this.backgroundWork = null; });
    this.backgroundWork = work;
    this.ctx.waitUntil(work);
  }

  async alarm(): Promise<void> {
    this.alarmActive = true;
    try {
      if (this.backgroundWork) await this.backgroundWork;
      else await Promise.allSettled([this.orchestrator.processQueue(), this.attachments.process()]);
      await this.ctx.storage.sync();
    } finally {
      this.alarmActive = false;
    }
    if (this.attachments.hasPending() || this.orchestrator.hasQueued()) await this.scheduleWork();
  }

  async releaseSmoke(id: string): Promise<void> {
    const config = JSON.parse(this.env.RELEASE_SMOKE || 'null') as { id?: string; expires?: number } | null;
    if (!config || config.id !== id || (config.expires || 0) < Date.now()) return;
    const claimed = await this.ctx.blockConcurrencyWhile(async () => {
      const key = 'release-smoke:' + id;
      if (await this.ctx.storage.get(key)) return false;
      await this.ctx.storage.put(key, 'started');
      return true;
    });
    if (!claimed) return;
    const work = runReleaseSmoke(request => this.fetch(request), this.env.ASSETS, this.env.ACCESS_CODE || '', id)
      .catch(error => console.error('release_smoke', JSON.stringify({ id, stage: 'failed', errorName: error instanceof Error ? error.message : 'UnknownSmokeError' })))
      .finally(async () => { await this.ctx.storage.sync(); });
    this.ctx.waitUntil(work);
  }

  async fetch(request: Request): Promise<Response> {
    const response = await this.app!.fetch(request);
    if (response.ok && request.method !== 'GET') await this.ctx.storage.sync();
    return response;
  }
}

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const config = JSON.parse(env.RELEASE_SMOKE || 'null') as { id?: string; expires?: number } | null;
    if (!config?.id || (config.expires || 0) < Date.now()) return;
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('personal'));
    ctx.waitUntil(stub.releaseSmoke(config.id));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('personal'));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
