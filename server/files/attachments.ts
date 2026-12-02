import crypto from 'node:crypto';
import type { AttachmentRecord } from '../../src/types/workspace';
import type { BlobStorage } from '../app';
import type { WorkspaceStore } from '../db/store';
import type { WorkspaceDatabase } from '../db/seed';
import { attachmentMime, parseAttachment, validateAttachmentBytes } from './parse';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export class AttachmentService {
  private active = new Set<string>();

  constructor(private readonly store: WorkspaceStore, private readonly blobs: BlobStorage) {}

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
    const id = 'att-' + crypto.randomUUID();
    const path = id + (/\.[a-zA-Z0-9]{1,8}$/.exec(name)?.[0] || '.bin');
    await this.blobs.put(path, bytes);
    return this.store.saveAttachmentRecord({
      id, fileName: name, mimeType: type, size: bytes.byteLength, hash, storagePath: path, url: '/api/attachments/' + id,
      createdAt: new Date().toISOString(), parseStatus: type.startsWith('image/') ? 'vision' : 'uploaded',
    });
  }

  hasPending(): boolean {
    return this.store.listAttachments().some((item) => this.isPending(item) && !this.active.has(item.id))
      || this.store.pendingBlobDeletes().some((path) => !this.active.has(path));
  }

  retry(id: string) {
    const current = this.store.getAttachment(id);
    if (!current || current.parseStatus === 'vision') throw new Error('附件无法进行文本解析');
    return this.store.saveAttachmentRecord({ ...current, parseStatus: 'uploaded', parseError: undefined });
  }

  private isPending(record: AttachmentRecord) {
    return record.parseStatus === 'uploaded' || record.parseStatus === 'parsing';
  }

  async process(): Promise<void> {
    for (const attachment of this.store.listAttachments().filter((item) => this.isPending(item))) {
      if (this.active.has(attachment.id)) continue;
      this.active.add(attachment.id);
      try {
        this.store.saveAttachmentRecord({ ...attachment, parseStatus: 'parsing' });
        const bytes = await this.blobs.get(attachment.storagePath);
        if (!bytes) throw new Error('附件原文件不存在');
        const text = await parseAttachment(bytes, attachment.mimeType);
        if (this.store.getAttachment(attachment.id)) this.store.saveAttachmentRecord({ ...attachment, extractedText: text, parseStatus: 'ready', parseError: undefined });
      } catch (error) {
        if (this.store.getAttachment(attachment.id)) this.store.saveAttachmentRecord({
          ...attachment, parseStatus: 'failed', parseError: error instanceof Error ? error.message : '附件解析失败',
        });
      } finally {
        this.active.delete(attachment.id);
      }
    }
    for (const path of this.store.pendingBlobDeletes()) {
      if (this.active.has(path)) continue;
      this.active.add(path);
      try { await this.blobs.delete(path); this.store.completeBlobDeletion(path); }
      finally { this.active.delete(path); }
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
    const pending = [];
    for (const record of attachments) {
      if (!/^att-[A-Za-z0-9-]+$/.test(record.id)) throw new Error('附件 ID 无效');
      const current = this.store.getAttachment(record.id);
      const encoded = packaged.get(record.id);
      if (!encoded) {
        if (!current || current.hash !== record.hash || !await this.blobs.get(current.storagePath)) throw new Error('备份缺少附件原件：' + record.fileName);
        pending.push({ ...record, storagePath: current.storagePath, url: '/api/attachments/' + record.id });
        continue;
      }
      if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 4) throw new Error('备份附件超过 10 MB');
      const bytes = Buffer.from(encoded, 'base64');
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (bytes.byteLength !== record.size || (record.hash.length !== 64 && record.hash.length !== 16) || hash.slice(0, record.hash.length) !== record.hash) throw new Error('备份附件校验失败：' + record.fileName);
      const path = 'restore-' + crypto.randomUUID();
      await this.blobs.put(path, bytes);
      pending.push({ ...record, storagePath: path, url: '/api/attachments/' + record.id });
    }
    return { ...backup, attachments: pending };
  }
}
