import crypto from 'node:crypto';
import type { AttachmentRecord } from '../../src/types/workspace';
import type { BlobStorage } from '../app';
import type { WorkspaceStore } from '../db/store';
import type { WorkspaceDatabase } from '../db/seed';
import { attachmentMime, hasReadableAttachmentText, requireReadableAttachmentText, validateAttachmentBytes } from './types';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export type AttachmentParser = (bytes: Uint8Array, mimeType: string) => Promise<string>;

export class AttachmentService {
  private active = new Set<string>();
  private inFlightUploads = new Map<string, Promise<AttachmentRecord>>();
  private statusListeners = new Set<() => void>();

  constructor(private readonly store: WorkspaceStore, private readonly blobs: BlobStorage, private readonly parser: AttachmentParser) {
    // Recover from prior isolate OOM/restart during parsing so a poison-pill file never crash-loops the DO.
    for (const item of store.listAttachments()) {
      if (item.parseStatus === 'ready' && !hasReadableAttachmentText(item.extractedText)) {
        store.saveAttachmentRecord({ ...item, extractedText: undefined, parseStatus: 'failed', parseError: '文件没有可提取的文字正文，纯图片书籍需要 OCR；请换用带文字的版本' });
      } else if (item.parseStatus === 'parsing') {
        store.saveAttachmentRecord({
          ...item,
          parseStatus: 'failed',
          parseError: '解析过程中运行环境重启或内存超限，请重试或换用较小文件',
        });
      }
    }
  }

  async upload(fileName: string, declaredType: string, encoded: string): Promise<AttachmentRecord> {
    if (typeof fileName !== 'string' || typeof declaredType !== 'string' || typeof encoded !== 'string') throw new Error('缺少附件数据');
    const type = attachmentMime(fileName, declaredType);
    if (!type) throw new Error('不支持的文件类型');
    const clean = encoded.replace(/^data:[^,]*,/, '');
    if (clean.length > Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 4 || !/^[\w+/]+={0,2}$/.test(clean)) throw new Error('附件内容无效或超过 10 MB');
    const bytes = Buffer.from(clean, 'base64');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('附件超过 10 MB');
    validateAttachmentBytes(bytes, type);
    const name = fileName.split(/[\\/]/).pop()?.replace(/[\x00-\x1f]/g, '').slice(0, 120) || '附件';
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const existing = this.store.listAttachments().find((item) => item.hash === hash && item.fileName === name && item.mimeType === type);
    if (existing) return existing;

    const dedupeKey = `${hash}:${name}:${type}`;
    const inflight = this.inFlightUploads.get(dedupeKey);
    if (inflight) return inflight;

    const work = (async () => {
      const id = 'att-' + crypto.randomUUID();
      const path = id + (/\.[a-zA-Z0-9]{1,8}$/.exec(name)?.[0] || '.bin');
      await this.blobs.put(path, bytes);
      try {
        return this.store.saveAttachmentRecord({
          id, fileName: name, mimeType: type, size: bytes.byteLength, hash, storagePath: path, url: '/api/attachments/' + id,
          createdAt: new Date().toISOString(), parseStatus: type.startsWith('image/') ? 'vision' : 'uploaded',
        });
      } catch (err) {
        await this.blobs.delete(path).catch(() => {});
        throw err;
      }
    })();

    this.inFlightUploads.set(dedupeKey, work);
    try {
      return await work;
    } finally {
      this.inFlightUploads.delete(dedupeKey);
    }
  }

  /** Persists already-extracted UTF-8 text (e.g. a YouTube transcript) as a ready .txt attachment with matching blob & hash. */
  async createTextAttachment(fileName: string, text: string): Promise<AttachmentRecord> {
    const cleanText = requireReadableAttachmentText(text, 'text/plain');
    const safeBase = fileName.split(/[\\/]/).pop()?.replace(/[\x00-\x1f]/g, '').slice(0, 116) || 'transcript';
    const name = /\.txt$/i.test(safeBase) ? safeBase : safeBase + '.txt';
    const bytes = Buffer.from(cleanText, 'utf8');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('文本内容超过 10 MB');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const existing = this.store.listAttachments().find((item) => item.hash === hash && item.fileName === name && item.mimeType === 'text/plain');
    if (existing) {
      if (existing.parseStatus === 'ready' && existing.extractedText === cleanText) return existing;
      return this.store.saveAttachmentRecord({ ...existing, extractedText: cleanText, parseStatus: 'ready', parseError: undefined });
    }
    const dedupeKey = `text:${hash}:${name}`;
    const inflight = this.inFlightUploads.get(dedupeKey);
    if (inflight) return inflight;

    const work = (async () => {
      const id = 'att-' + crypto.randomUUID();
      const path = id + '.txt';
      await this.blobs.put(path, bytes);
      try {
        return this.store.saveAttachmentRecord({
          id,
          fileName: name,
          mimeType: 'text/plain',
          size: bytes.byteLength,
          hash,
          storagePath: path,
          url: '/api/attachments/' + id,
          extractedText: cleanText,
          parseStatus: 'ready',
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        await this.blobs.delete(path).catch(() => {});
        throw err;
      }
    })();

    this.inFlightUploads.set(dedupeKey, work);
    try {
      return await work;
    } finally {
      this.inFlightUploads.delete(dedupeKey);
    }
  }

  hasPending(): boolean {
    return this.store.listAttachments().some((item) => this.isPending(item) && !this.active.has(item.id))
      || this.store.pendingBlobDeletes().some((path) => !this.active.has(path));
  }

  isBusy(): boolean {
    return this.active.size > 0;
  }

  /** Wake an AI run on completion instead of adding a 300ms polling tail. */
  waitForParsed(ids: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (error?: unknown) => {
        clearTimeout(timer);
        this.statusListeners.delete(check);
        signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const check = () => {
        if (!ids.some((id) => ['uploaded', 'parsing'].includes(this.store.getAttachment(id)?.parseStatus ?? ''))) done();
      };
      const abort = () => done(signal.reason ?? new Error('请求已停止'));
      this.statusListeners.add(check);
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => done(), timeoutMs);
      if (signal.aborted) abort(); else check();
    });
  }

  retry(id: string) {
    const current = this.store.getAttachment(id);
    if (!current || current.parseStatus === 'vision') throw new Error('附件无法进行文本解析');
    return this.store.saveAttachmentRecord({ ...current, extractedText: undefined, parseStatus: 'uploaded', parseError: undefined });
  }

  private isPending(record: AttachmentRecord) {
    return record.parseStatus === 'uploaded';
  }

  async process(): Promise<void> {
    for (const attachment of this.store.listAttachments().filter((item) => this.isPending(item))) {
      if (this.active.has(attachment.id)) continue;
      this.active.add(attachment.id);
      try {
        this.store.saveAttachmentRecord({ ...attachment, parseStatus: 'parsing' });
        const bytes = await this.blobs.get(attachment.storagePath);
        if (!bytes) throw new Error('附件原文件不存在');
        const text = requireReadableAttachmentText(await this.parser(bytes, attachment.mimeType), attachment.mimeType);
        const latest = this.store.getAttachment(attachment.id);
        if (latest && latest.storagePath === attachment.storagePath) {
          this.store.saveAttachmentRecord({ ...latest, extractedText: text, parseStatus: 'ready', parseError: undefined });
        }
      } catch (error) {
        const latest = this.store.getAttachment(attachment.id);
        if (latest && latest.storagePath === attachment.storagePath) {
          this.store.saveAttachmentRecord({
            ...latest, parseStatus: 'failed', parseError: error instanceof Error ? error.message : '附件解析失败',
          });
        }
      } finally {
        this.active.delete(attachment.id);
        for (const notify of this.statusListeners) notify();
      }
    }
    for (const path of this.store.pendingBlobDeletes()) {
      if (this.active.has(path)) continue;
      this.active.add(path);
      try {
        await this.blobs.delete(path);
        this.store.completeBlobDeletion(path);
      } catch (err) {
        console.error('Blob deletion failed', path, err instanceof Error ? err.message : err);
      } finally {
        this.active.delete(path);
      }
    }
  }

  async verifyExportBlobs(): Promise<void> {
    for (const record of this.store.listAttachments()) {
      const bytes = await this.blobs.get(record.storagePath);
      if (!bytes) throw new Error('备份中的附件原件不存在：' + record.fileName);
    }
  }

  exportWorkspace(): ReadableStream<Uint8Array> {
    const backup = structuredClone(this.store.exportWorkspace());
    const encoder = new TextEncoder();
    const blobs = this.blobs;
    const iterator = backup.data.attachments.values();
    let opened = false;
    let first = true;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!opened) {
          controller.enqueue(encoder.encode(JSON.stringify(backup).slice(0, -1) + ',"blobs":['));
          opened = true;
          return;
        }
        const next = iterator.next();
        if (next.done) { controller.enqueue(encoder.encode(']}')); controller.close(); return; }
        const record = next.value;
        const bytes = await blobs.get(record.storagePath);
        if (!bytes) throw new Error('备份中的附件原件不存在');
        controller.enqueue(encoder.encode((first ? '' : ',') + JSON.stringify({ id: record.id, data: Buffer.from(bytes).toString('base64') })));
        first = false;
      },
    });
  }

  async prepareRestore(input: { data?: WorkspaceDatabase; blobs?: { id: string; data: string }[] }): Promise<WorkspaceDatabase> {
    if (!input.data || !Array.isArray(input.data.pages) || !Array.isArray(input.data.blocks)) throw new Error('备份数据格式无效');
    const backup = input.data;
    const attachments = backup.attachments || [];
    if (!Array.isArray(attachments) || !Array.isArray(input.blobs ?? [])) throw new Error('附件备份格式无效');
    const packaged = new Map((input.blobs || []).map((item) => [item.id, item.data]));
    const pending: AttachmentRecord[] = [];
    const seenIds = new Set<string>();
    const writtenPaths: string[] = [];
    try {
      for (const record of attachments) {
        if (!record || typeof record.id !== 'string' || !/^att-[A-Za-z0-9-]+$/.test(record.id) || seenIds.has(record.id)) {
          throw new Error('附件 ID 无效或重复');
        }
        seenIds.add(record.id);
        if (typeof record.hash !== 'string' || (record.hash.length !== 64 && record.hash.length !== 16)) {
          throw new Error('备份附件校验哈希无效');
        }
        const safeMime = attachmentMime(String(record.fileName || ''), String(record.mimeType || ''));
        if (!safeMime) throw new Error('备份包含不支持的附件类型：' + String(record.fileName || record.id));

        const current = this.store.getAttachment(record.id);
        // Reuse existing identical blob if already stored locally so repeated restores never leak copies.
        if (current && current.hash === record.hash && await this.blobs.get(current.storagePath)) {
          pending.push({ ...record, mimeType: safeMime, storagePath: current.storagePath, url: '/api/attachments/' + record.id });
          continue;
        }
        const encoded = packaged.get(record.id);
        if (!encoded) throw new Error('备份缺少附件原件：' + record.fileName);
        if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 4) throw new Error('备份附件超过 10 MB');
        const bytes = Buffer.from(encoded, 'base64');
        const hash = crypto.createHash('sha256').update(bytes).digest('hex');
        if (bytes.byteLength !== record.size || hash.slice(0, record.hash.length) !== record.hash) throw new Error('备份附件校验失败：' + record.fileName);
        validateAttachmentBytes(bytes, safeMime);
        const path = 'restore-' + crypto.randomUUID();
        await this.blobs.put(path, bytes);
        writtenPaths.push(path);
        pending.push({ ...record, mimeType: safeMime, storagePath: path, url: '/api/attachments/' + record.id });
      }
      return { ...backup, attachments: pending };
    } catch (err) {
      await Promise.allSettled(writtenPaths.map((p) => this.blobs.delete(p)));
      throw err;
    }
  }
}
