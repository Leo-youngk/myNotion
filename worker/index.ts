/// <reference types="@cloudflare/workers-types" />
/**
 * Cloudflare deployment: static PWA from Workers Assets, API inside one Durable Object.
 * A single DO instance owns the workspace (same in-memory model as the Node server), which keeps
 * streaming AI runs, revisions and conflict checks consistent for one personal user.
 */
import { DurableObject } from 'cloudflare:workers';
import type { Hono } from 'hono';
import { createApiApp, type BlobStorage } from '../server/app';
import { WorkspaceStore } from '../server/db/store';
import { DurableWorkspacePersistence } from './persistence';
import { AgentOrchestrator } from '../server/ai/orchestrator';
import { ProviderSettings } from '../server/ai/providerSettings';
import { AttachmentService } from '../server/files/attachments';
import { WebSearchService } from '../server/web/service';

interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ASSETS: Fetcher;
  PARSER: Fetcher;
  ACCESS_CODE?: string;
  MYNOTION_CONFIG_KEY?: string;
  EXA_API_KEY?: string;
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
  private inlineJobs = new Set<Promise<unknown>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const persistence = await DurableWorkspacePersistence.open(ctx.storage);
      const store = new WorkspaceStore(persistence);
      const blobs = new DurableObjectBlobs(ctx.storage);
      const accessCode = () => this.env.ACCESS_CODE?.trim() || undefined;
      const providers = new ProviderSettings(store, () => this.env.MYNOTION_CONFIG_KEY || accessCode());
      const webSearch = new WebSearchService(
        store,
        () => this.env.MYNOTION_CONFIG_KEY || accessCode(),
        () => ({ EXA_API_KEY: this.env.EXA_API_KEY }),
      );
      this.attachments = new AttachmentService(store, blobs, async (bytes, mimeType) => {
        const response = await this.env.PARSER.fetch('https://parser.internal/parse', {
          method: 'POST', headers: { 'Content-Type': mimeType }, body: bytes as unknown as BodyInit,
          signal: AbortSignal.timeout(60_000),
        });
        const result = await response.json<{ text?: string; error?: string }>();
        if (!response.ok || typeof result.text !== 'string') throw new Error(result.error || '附件解析服务暂时不可用');
        return result.text;
      });
      this.orchestrator = new AgentOrchestrator(store, providers.read, blobs, this.attachments, { webSearch });
      this.app = createApiApp({
        store, orchestrator: this.orchestrator, providers, attachments: this.attachments, webSearch, blobs, accessCode,
        requireAuthentication: true,
        scheduleWork: () => this.scheduleWork(),
        keepAlive: (promise) => this.trackInlineJob(promise),
      });
      if (this.attachments.hasPending() || this.orchestrator.hasActive()) await this.scheduleWork();
    });
  }

  private hasBackgroundWork(): boolean {
    return this.attachments.hasPending() || this.orchestrator.hasActive() || this.inlineJobs.size > 0;
  }

  private trackInlineJob(promise: Promise<unknown>): void {
    const tracked = promise.catch(() => {}).finally(() => {
      this.inlineJobs.delete(tracked);
    });
    this.inlineJobs.add(tracked);
    this.ctx.waitUntil(tracked);
    void this.scheduleWork();
  }

  private async scheduleWork(): Promise<void> {
    if (!this.alarmActive && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
    if (this.backgroundWork) {
      // Immediately start newly queued runs on other threads without waiting for an earlier run.
      this.orchestrator.pumpQueued();
      return;
    }
    // Yield once so preparing a long AI history does not run inline with the create-run response.
    const work = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      if (this.orchestrator.hasQueued()) console.info('ai_schedule', JSON.stringify({ phase: 'pump_started' }));
      while (this.hasBackgroundWork()) {
        await Promise.all([
          this.orchestrator.processQueue(),
          this.attachments.process(),
          this.inlineJobs.size > 0 ? Promise.allSettled([...this.inlineJobs]) : Promise.resolve(),
        ]);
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
      if (this.backgroundWork) {
        await this.backgroundWork;
      } else {
        await Promise.allSettled([
          this.orchestrator.processQueue(),
          this.attachments.process(),
          this.inlineJobs.size > 0 ? Promise.allSettled([...this.inlineJobs]) : Promise.resolve(),
        ]);
      }
      await this.ctx.storage.sync();
    } finally {
      this.alarmActive = false;
    }
    if (this.hasBackgroundWork()) await this.scheduleWork();
  }

  async fetch(request: Request): Promise<Response> {
    const response = await this.app!.fetch(request);
    if (response.ok && request.method !== 'GET') await this.ctx.storage.sync();
    return response;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName('personal'));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
