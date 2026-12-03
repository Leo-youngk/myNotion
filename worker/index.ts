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

interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ASSETS: Fetcher;
  ACCESS_CODE?: string;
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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const persistence = await DurableWorkspacePersistence.open(ctx.storage);
      const store = new WorkspaceStore(persistence);
      const blobs = new DurableObjectBlobs(ctx.storage);
      const accessCode = () => this.env.ACCESS_CODE?.trim() || undefined;
      const providers = new ProviderSettings(store, () => this.env.MYNOTION_CONFIG_KEY || accessCode());
      this.attachments = new AttachmentService(store, blobs);
      this.orchestrator = new AgentOrchestrator(store, providers.read, blobs, this.attachments);
      this.app = createApiApp({
        store, orchestrator: this.orchestrator, providers, attachments: this.attachments, blobs, accessCode,
        requireAuthentication: true, scheduleWork: () => this.scheduleWork(),
      });
      if (this.attachments.hasPending() || this.orchestrator.hasQueued()) await this.scheduleWork();
    });
  }

  private async scheduleWork(): Promise<void> {
    // Start queued runs right away instead of waiting for the alarm loop to notice them: processQueue shares
    // one `running` map, so calling it again only picks up runs that are not already executing.
    this.ctx.waitUntil(
      this.orchestrator.processQueue().then(() => this.ctx.storage.sync()).catch((err) => console.error('Background AI task failed', err)),
    );
    if (this.attachments.hasPending()) {
      this.ctx.waitUntil(
        this.attachments.process().then(() => this.ctx.storage.sync()).catch((err) => console.error('Background attachment task failed', err)),
      );
    }
    // The alarm stays as a keep-alive: its own processQueue() awaits every running job.
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    this.alarmActive = true;
    try {
      await Promise.allSettled([this.orchestrator.processQueue(), this.attachments.process()]);
      await this.ctx.storage.sync();
    } finally {
      this.alarmActive = false;
    }
    if (this.attachments.hasPending() || this.orchestrator.hasQueued()) await this.scheduleWork();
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
