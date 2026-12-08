import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WorkspaceStore } from './db/store';
import { memorySql } from './db/sql';
import { createApiApp } from './app';
import { AgentOrchestrator } from './ai/orchestrator';
import { ProviderSettings } from './ai/providerSettings';
import { AttachmentService } from './files/attachments';
import { readBackupRecords, uploadBackup, type BackupPart } from '../src/lib/backupStream';

function fixture(checkpoint?: () => Promise<void>) {
  const store = new WorkspaceStore();
  const data = new Map<string, Uint8Array>();
  const blobs = { put: async (key: string, bytes: Uint8Array) => { data.set(key, bytes); }, get: async (key: string) => data.get(key) ?? null, delete: async (key: string) => { data.delete(key); } };
  const providers = new ProviderSettings(store, () => undefined);
  const attachments = new AttachmentService(store, blobs, async () => 'fixture');
  let checkpoints = 0;
  const app = createApiApp({ store, providers, attachments, blobs, orchestrator: new AgentOrchestrator(store, providers.read, blobs, attachments), accessCode: () => undefined, scheduleWork: async () => {}, beforeBackupRestore: async () => { checkpoints++; await checkpoint?.(); } });
  const request = async <T>(path: string, method: string, body?: object): Promise<T> => {
    const r = await app.request('http://localhost' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const result = await r.json();
    assert.ok(r.ok, JSON.stringify(result));
    return result as T;
  };
  return { app, store, attachments, data, request, get checkpoints() { return checkpoints; } };
}

test('a rejected overlapping restore cannot release the active restore lock', async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(async () => { entered(); await gate; });
  const id = f.store.backupUploads.start();
  f.store.backupUploads.put(id, 0, 0, 'theme', '"dark"', true);
  const send = (path: string, body: object) => f.app.request('http://localhost' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const active = send('/api/restore-uploads/' + id + '/commit', { count: 1 });
  const overlap = send('/api/restore-uploads/' + id + '/commit', { count: 1 });
  try {
    await ready;
    assert.equal((await overlap).status, 409);
    assert.equal((await send('/api/restore-uploads', {})).status, 409, 'the first restore still owns the lock');
  } finally { release(); }
  assert.equal((await active).status, 200);
  assert.equal(f.checkpoints, 1);
});

test('an export larger than the former 35 MB limit restores through bounded requests, including every original byte', { timeout: 60_000 }, async () => {
  const from = fixture();
  const page = from.store.createPage({ title: 'cloud backup', blocks: [{ type: 'paragraph', content: '原文😀', parentBlockId: null, props: {} }] });
  for (let i = 0; i < 3; i++) {
    const bytes = new Uint8Array(9_000_000).fill(65 + i);
    from.data.set('original-' + i, bytes);
    from.store.saveAttachmentRecord({ id: 'att-large-' + i, hash: crypto.createHash('sha256').update(bytes).digest('hex'), fileName: 'large-' + i + '.txt', mimeType: 'text/plain', size: bytes.length, url: '/api/attachments/att-large-' + i, storagePath: 'original-' + i, createdAt: new Date().toISOString(), parseStatus: 'ready', extractedText: 'fixture text' });
  }
  const chunks: Uint8Array[] = [];
  await from.attachments.exportWorkspace().pipeTo(new WritableStream({ write: (chunk) => { chunks.push(chunk); } }));
  const file = new Blob(chunks.map((chunk) => new Uint8Array(chunk)));
  assert.ok(file.size > 35_000_000);
  const dest = fixture();
  const old = dest.store.createPage({ title: 'replace me' });
  let lastId = '', lastCount = 0, requests = 0;
  await uploadBackup(file, {
    start: () => dest.request<{ id: string }>('/api/restore-uploads', 'POST').then((r) => { lastId = r.id; return r.id; }),
    put: async (id, parts) => {
      const payload = JSON.stringify({ parts });
      assert.ok(Buffer.byteLength(payload) < 2_000_000);
      assert.ok(dest.store.getPage(old.id), 'live data survives every partial upload');
      requests++;
      await dest.request('/api/restore-uploads/' + id + '/parts', 'POST', { parts });
      if (requests === 1) await dest.request('/api/restore-uploads/' + id + '/parts', 'POST', { parts }); // Lost part acknowledgement.
    },
    commit: async (id, count) => { lastCount = count; await dest.request('/api/restore-uploads/' + id + '/commit', 'POST', { count }); },
    cancel: (id) => dest.request('/api/restore-uploads/' + id, 'DELETE'),
  });
  assert.equal(dest.store.getPage(old.id), null);
  assert.equal(dest.store.getPage(page.id)?.blocks[0].content, '原文😀');
  for (const a of dest.store.listAttachments()) assert.equal(crypto.createHash('sha256').update(dest.data.get(a.storagePath)!).digest('hex'), a.hash);
  assert.equal(dest.checkpoints, 1);
  const epoch = dest.store.workspaceEpoch();
  const repeat = await dest.request<{ deduplicated: boolean }>('/api/restore-uploads/' + lastId + '/commit', 'POST', { count: lastCount });
  assert.equal(repeat.deduplicated, true);
  assert.equal(dest.store.workspaceEpoch(), epoch, 'lost commit acknowledgement never restores a second time');
});

test('durable staging resumes after restart; incomplete or invalid data never replaces live content', () => {
  const sql = memorySql();
  const store = new WorkspaceStore(sql);
  const page = store.createPage({ title: 'keep me' });
  const id = store.backupUploads.start();
  store.backupUploads.put(id, 0, 0, 'theme', '"da', false);
  const restarted = new WorkspaceStore(sql);
  assert.throws(() => restarted.backupUploads.source(id, 1), /完整上传/);
  restarted.backupUploads.put(id, 0, 1, 'theme', 'rk"', true);
  assert.equal(restarted.backupUploads.source(id, 1).value('theme'), 'dark');
  assert.equal(restarted.getPage(page.id)?.title, 'keep me');
  assert.throws(() => restarted.backupUploads.put(id, 0, 0, 'theme', '"other"', true), /不同内容/);
});

test('streaming JSON handles escaped braces, arbitrary Unicode chunk boundaries, and rejects truncated archives', async () => {
  const text = JSON.stringify({ data: { pages: [{ id: 'p', title: '😀中文\\"{}[]' }], blocks: [], theme: 'dark' }, markdownFiles: [{ markdown: 'x'.repeat(1_000_000) }] });
  const bytes = new TextEncoder().encode(text);
  const file = { stream: () => new ReadableStream({ start(c) { for (let at = 0; at < bytes.length; at += 7) c.enqueue(bytes.slice(at, at + 7)); c.close(); } }) } as Blob;
  const records = [];
  for await (const r of readBackupRecords(file)) records.push(r);
  assert.equal(JSON.parse(records[0].text).title, '😀中文\\"{}[]');
  assert.equal(records.length, 2, 'the duplicated Markdown section is skipped without materializing it');
  await assert.rejects(async () => { for await (const r of readBackupRecords(new Blob([text.slice(0, -1)]))) void r; }, /截断|无效/);
});
