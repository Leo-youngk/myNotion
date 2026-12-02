/// <reference types="@cloudflare/workers-types" />
/**
 * Cloudflare deployment: static PWA from Workers Assets, API inside one Durable Object.
 * A single DO instance owns the workspace (same in-memory model as the Node server), which keeps
 * streaming AI runs, revisions and conflict checks consistent for one personal user.
 */
import { DurableObject } from 'cloudflare:workers';
import type { Hono } from 'hono';
import { createApiApp, type BlobStorage } from '../server/app';
import { WorkspaceStore, type StorePersistence } from '../server/db/store';
import type { WorkspaceDatabase } from '../server/db/seed';
import { AgentOrchestrator } from '../server/ai/orchestrator';

interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ASSETS: Fetcher;
  ACCESS_CODE?: string;
}

// Values are capped at ~2 MB; 400k UTF-16 chars stays below that even for all-CJK text.
const CHUNK_CHARS = 400_000;
const BLOB_CHUNK_BYTES = 1_000_000;

class DurableObjectPersistence implements StorePersistence {
  delayMs = 400;
  private lastSaved = new Map<string, string>();
  private chunkCounts = new Map<string, number>();

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly initial: WorkspaceDatabase | null,
    manifest: Record<string, number> | undefined
  ) {
    for (const [k, v] of Object.entries(manifest || {})) this.chunkCounts.set(k, v);
  }

  static async open(storage: DurableObjectStorage): Promise<DurableObjectPersistence> {
    const manifest = await storage.get<Record<string, number>>('db:manifest');
    if (!manifest) return new DurableObjectPersistence(storage, null, undefined);
    const keys: string[] = [];
    for (const [field, count] of Object.entries(manifest)) {
      for (let i = 0; i < count; i++) keys.push(`db:${field}:${i}`);
    }
    const values = new Map<string, string>();
    for (let i = 0; i < keys.length; i += 128) {
      const got = await storage.get<string>(keys.slice(i, i + 128));
      for (const [k, v] of got) values.set(k, v);
    }
    const db: Record<string, unknown> = {};
    const saved = new Map<string, string>();
    for (const [field, count] of Object.entries(manifest)) {
      let json = '';
      for (let i = 0; i < count; i++) json += values.get(`db:${field}:${i}`) ?? '';
      db[field] = JSON.parse(json);
      saved.set(field, json);
    }
    const p = new DurableObjectPersistence(storage, db as unknown as WorkspaceDatabase, manifest);
    p.lastSaved = saved;
    return p;
  }

  load(): WorkspaceDatabase | null {
    return this.initial;
  }

  save(db: WorkspaceDatabase): void {
    const puts: Record<string, string | Record<string, number>> = {};
    const deletes: string[] = [];
    for (const [field, value] of Object.entries(db)) {
      const json = JSON.stringify(value ?? null);
      if (this.lastSaved.get(field) === json) continue;
      this.lastSaved.set(field, json);
      const count = Math.max(1, Math.ceil(json.length / CHUNK_CHARS));
      for (let i = 0; i < count; i++) puts[`db:${field}:${i}`] = json.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      const prev = this.chunkCounts.get(field) || 0;
      for (let i = count; i < prev; i++) deletes.push(`db:${field}:${i}`);
      this.chunkCounts.set(field, count);
    }
    const entries = Object.entries(puts);
    if (entries.length === 0) return;
    puts['db:manifest'] = Object.fromEntries(this.chunkCounts);
    const all = Object.entries(puts);
    for (let i = 0; i < all.length; i += 128) {
      void this.storage.put(Object.fromEntries(all.slice(i, i + 128)));
    }
    if (deletes.length) void this.storage.delete(deletes);
  }
}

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
    const parts = keys.map((k) => got.get(k)).filter((x): x is Uint8Array => Boolean(x));
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
}

export class WorkspaceDO extends DurableObject<Env> {
  private app: Hono | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const persistence = await DurableObjectPersistence.open(ctx.storage);
      const store = new WorkspaceStore(persistence);
      const orchestrator = new AgentOrchestrator(store);
      this.app = createApiApp({
        store,
        orchestrator,
        blobs: new DurableObjectBlobs(ctx.storage),
        accessCode: () => this.env.ACCESS_CODE?.trim() || undefined,
      });
    });
  }

  async fetch(request: Request): Promise<Response> {
    return this.app!.fetch(request);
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
