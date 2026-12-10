/// <reference types="@cloudflare/workers-types" />
/**
 * Cloudflare deployment: static PWA from Workers Assets, API inside one Durable Object.
 * A single DO instance owns the workspace, which keeps streaming AI runs, revisions and conflict checks
 * consistent for one personal user. Workspace data lives in the DO's SQLite tables (server/db/schema.ts);
 * memory holds only small metadata, so the object stays far below the 128 MB isolate limit as data grows.
 */
import { DurableObject } from 'cloudflare:workers';
import type { Hono } from 'hono';
import { createApiApp, type BlobStorage } from '../server/app';
import { WorkspaceStore } from '../server/db/store';
import { durableObjectSql, type SqlDriver } from '../server/db/sql';
import { ensureSchema, getMeta, importDatabase, migrateLegacyRecords, setMeta, storageState, SCHEMA_VERSION } from '../server/db/schema';
import type { WorkspaceDatabase } from '../server/db/seed';
import { AgentOrchestrator } from '../server/ai/orchestrator';
import { ProviderSettings } from '../server/ai/providerSettings';
import { AttachmentService } from '../server/files/attachments';
import { YoutubeService } from '../server/youtube/service';
import { WebSearchService } from '../server/web/service';

interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ASSETS: Fetcher;
  PARSER: Fetcher;
  ACCESS_CODE?: string;
  APIFY_API_TOKEN?: string;
  MYNOTION_CONFIG_KEY?: string;
  EXA_API_KEY?: string;
}

const BLOB_CHUNK_BYTES = 1_000_000;
/** A one-time v1 → v2 migration runs in slices that fit comfortably inside one invocation. */
const MIGRATION_SLICE_MS = 20_000;
// Durable Objects freeze Date.now() during synchronous work, so each slice is also bounded by rows and characters
// (about 5-10 s of CPU on the measured fixture), well inside the 30 s blockConcurrencyWhile and CPU limits.
const MIGRATION_SLICE_BATCHES = 60;
const MIGRATION_SLICE_CHARS = 40_000_000;
const migrateSlice = (sql: SqlDriver) => migrateLegacyRecords(sql, MIGRATION_SLICE_MS, 400, MIGRATION_SLICE_BATCHES, MIGRATION_SLICE_CHARS);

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

/** The oldest deployments stored the workspace as chunked JSON in the KV API (`db:manifest`). */
async function loadLegacyKvWorkspace(storage: DurableObjectStorage): Promise<WorkspaceDatabase | null> {
  const manifest = await storage.get<Record<string, number>>('db:manifest');
  if (!manifest) return null;
  const legacy = {} as WorkspaceDatabase;
  for (const [field, count] of Object.entries(manifest)) {
    const keys = Array.from({ length: count }, (_, index) => 'db:' + field + ':' + index);
    const parts: string[] = [];
    for (let start = 0; start < keys.length; start += 128) {
      const batch = keys.slice(start, start + 128);
      const values = await storage.get<string>(batch);
      for (const key of batch) {
        const value = values.get(key);
        if (value === undefined) throw new Error('Workspace storage is missing a committed chunk');
        parts.push(value);
      }
    }
    Object.assign(legacy, { [field]: JSON.parse(parts.join('')) });
  }
  return legacy;
}

const unavailable = (body: Record<string, unknown>, retryAfter = 5) => new Response(JSON.stringify(body), {
  status: 503, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' },
});

export class WorkspaceDO extends DurableObject<Env> {
  private app: Hono | null = null;
  private sql: SqlDriver;
  private orchestrator!: AgentOrchestrator;
  private attachments!: AttachmentService;
  private migrating = false;
  private bootError: string | null = null;
  private alarmActive = false;
  private backgroundWork: Promise<void> | null = null;
  private inlineJobs = new Set<Promise<unknown>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = durableObjectSql(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      // Never let a startup failure crash-loop the object: report it and keep the stored data untouched.
      try {
        ensureSchema(this.sql);
        const state = storageState(this.sql);
        if (state === 'empty') {
          const legacy = await loadLegacyKvWorkspace(ctx.storage);
          if (legacy) this.sql.transaction(() => { importDatabase(this.sql, legacy); setMeta(this.sql, 'schema_version', String(SCHEMA_VERSION)); });
        }
        if (state === 'legacy') {
          // Point-in-time recovery handle for the state just before the one-time migration, or before work done on a
          // rolled-back release is copied in (Cloudflare keeps 30 days).
          const key = Number(getMeta(this.sql, 'schema_version') ?? 0) >= SCHEMA_VERSION ? 'pre_reconcile_bookmark' : 'pre_migration_bookmark';
          if (key === 'pre_reconcile_bookmark' || !getMeta(this.sql, key)) {
            const bookmark = await ctx.storage.getCurrentBookmark().catch(() => '');
            if (bookmark) setMeta(this.sql, key, bookmark);
          }
          if (!migrateSlice(this.sql)) { this.migrating = true; return; }
        }
        await this.boot();
      } catch (error) {
        this.bootError = error instanceof Error ? error.message : String(error);
        console.error('workspace_boot_failed', JSON.stringify({ error: this.bootError }));
      }
    });
  }

  private async boot(): Promise<void> {
    const store = new WorkspaceStore(this.sql);
    const blobs = new DurableObjectBlobs(this.ctx.storage);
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
    const youtube = new YoutubeService({ videoReaderKey: () => this.env.APIFY_API_TOKEN?.trim(), cache: { get: (key) => store.getExternalCache(key), set: (key, value, ttl) => store.setExternalCache(key, value, ttl) } });
    const webSearch = new WebSearchService(store, () => this.env.MYNOTION_CONFIG_KEY || accessCode(), () => ({ EXA_API_KEY: this.env.EXA_API_KEY }));
    const recovery = async (reason: string) => { store.recordCloudRecovery(await this.ctx.storage.getCurrentBookmark(), reason); await this.ctx.storage.sync(); };
    this.orchestrator = new AgentOrchestrator(store, providers.read, blobs, this.attachments, youtube, { webSearch });
    this.app = createApiApp({
      store, orchestrator: this.orchestrator, providers, attachments: this.attachments, blobs, accessCode,
      youtube, webSearch,
      beforeBackupRestore: () => recovery('before-restore'),
      requireAuthentication: true,
      scheduleWork: () => this.scheduleWork(),
      keepAlive: (promise) => this.trackInlineJob(promise),
    });
    if (store.needsDailyRecovery()) this.ctx.waitUntil(recovery('daily').catch((error) => console.error('cloud_recovery_checkpoint_failed', { name: error instanceof Error ? error.name : 'Error' })));
    if (this.attachments.hasPending() || this.orchestrator.hasActive()) await this.scheduleWork();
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
    if (!this.app) return;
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
    if (this.bootError) return unavailable({ error: '工作区暂时无法启动，数据未改动，请稍后重试或回滚版本。', bootFailed: true }, 30);
    if (this.migrating) {
      await this.ctx.blockConcurrencyWhile(async () => {
        if (this.migrating && migrateSlice(this.sql)) { this.migrating = false; await this.boot(); }
      });
      if (this.migrating) return unavailable({ error: '正在升级工作区数据，请稍候…', migrating: true });
    }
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
