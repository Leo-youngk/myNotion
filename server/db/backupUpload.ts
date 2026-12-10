import crypto from 'node:crypto';
import type { SqlDriver } from './sql';

export const BACKUP_ARRAY_FIELDS = ['pages', 'blocks', 'revisions', 'threads', 'messages', 'agents', 'attachments', 'recent'] as const;
export const BACKUP_VALUE_FIELDS = ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'globalRules', 'projects', 'rulePresets', 'outputStyles'] as const;
export type BackupField = typeof BACKUP_ARRAY_FIELDS[number] | typeof BACKUP_VALUE_FIELDS[number] | 'blobs';
export interface BackupSource {
  rows<T>(field: typeof BACKUP_ARRAY_FIELDS[number]): Iterable<T>;
  value<T>(field: typeof BACKUP_VALUE_FIELDS[number]): T | undefined;
}
const FIELDS = new Set<string>([...BACKUP_ARRAY_FIELDS, ...BACKUP_VALUE_FIELDS, 'blobs']);
const ENTITY_FIELDS = new Set<string>(BACKUP_ARRAY_FIELDS.filter((f) => f !== 'recent'));
const CHUNK_CHARS = 250_000;
const MAX_RECORD_CHARS = 16_000_000; // Includes one 10 MB attachment's base64; total archive size is unbounded.

/** Durable staging: no uploaded byte can change live workspace rows until a complete archive is committed. */
export class BackupUploads {
  constructor(private sql: SqlDriver) {
    sql.run('CREATE TABLE IF NOT EXISTS backup_uploads(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)');
    sql.run('CREATE TABLE IF NOT EXISTS backup_upload_records(upload_id TEXT NOT NULL, n INTEGER NOT NULL, field TEXT NOT NULL, entity_id TEXT, complete INTEGER NOT NULL DEFAULT 0, chars INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(upload_id,n))');
    sql.run('CREATE INDEX IF NOT EXISTS backup_upload_entities ON backup_upload_records(upload_id,field,entity_id)');
    sql.run('CREATE TABLE IF NOT EXISTS backup_upload_parts(upload_id TEXT NOT NULL, n INTEGER NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(upload_id,n,part))');
    sql.run('CREATE TABLE IF NOT EXISTS backup_restore_receipts(id TEXT PRIMARY KEY, count INTEGER NOT NULL, epoch TEXT NOT NULL, created_at INTEGER NOT NULL)');
  }

  start(): string {
    // Interrupted uploads expire without touching the workspace or attachment originals.
    for (const row of this.sql.all('SELECT id FROM backup_uploads WHERE created_at < ?', Date.now() - 86_400_000)) this.remove(String(row.id));
    const id = crypto.randomUUID();
    this.sql.run('INSERT INTO backup_uploads(id,created_at) VALUES (?,?)', id, Date.now());
    return id;
  }

  assertExists(id: string) {
    if (!this.sql.all('SELECT 1 FROM backup_uploads WHERE id=?', id).length) throw new Error('备份上传已过期，请重新选择文件');
  }

  completed(id: string, count: number): string | undefined {
    const row = this.sql.all('SELECT count,epoch FROM backup_restore_receipts WHERE id=?', id)[0];
    if (row && Number(row.count) !== count) throw new Error('恢复请求 ID 已用于不同的备份');
    return row ? String(row.epoch) : undefined;
  }

  complete(id: string, count: number, epoch: string) {
    this.sql.run('INSERT INTO backup_restore_receipts(id,count,epoch,created_at) VALUES (?,?,?,?)', id, count, epoch, Date.now());
    this.sql.run('DELETE FROM backup_restore_receipts WHERE created_at < ?', Date.now() - 7 * 86_400_000);
    this.remove(id);
  }

  put(id: string, n: number, part: number, field: string, text: string, final: boolean): void {
    this.assertExists(id);
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(part) || part < 0 || !FIELDS.has(field) || text.length > CHUNK_CHARS + 1) throw new Error('备份分块参数无效');
    this.sql.transaction(() => {
      let record = this.sql.all('SELECT field,complete,chars FROM backup_upload_records WHERE upload_id=? AND n=?', id, n)[0];
      if (!record) {
        if (part !== 0) throw new Error('备份分块缺失');
        this.sql.run('INSERT INTO backup_upload_records(upload_id,n,field) VALUES (?,?,?)', id, n, field);
        record = { field, complete: 0, chars: 0 };
      }
      if (record.field !== field) throw new Error('同一备份记录不能更换类型');
      const prior = this.sql.all('SELECT text FROM backup_upload_parts WHERE upload_id=? AND n=? AND part=?', id, n, part)[0];
      if (prior) {
        if (prior.text !== text) throw new Error('同一备份分块不能使用不同内容');
        return; // Lost acknowledgement: replaying a committed part is harmless.
      }
      if (record.complete) throw new Error('备份记录已经完成');
      const expected = Number(this.sql.all('SELECT COUNT(*) AS n FROM backup_upload_parts WHERE upload_id=? AND n=?', id, n)[0].n);
      if (part !== expected || Number(record.chars) + text.length > MAX_RECORD_CHARS) throw new Error('备份分块缺失或单条记录超过 16 MB');
      this.sql.run('INSERT INTO backup_upload_parts(upload_id,n,part,text) VALUES (?,?,?,?)', id, n, part, text);
      this.sql.run('UPDATE backup_upload_records SET chars=chars+? WHERE upload_id=? AND n=?', text.length, id, n);
      if (!final) return;
      const value = JSON.parse(this.raw(id, n));
      const entityId = ENTITY_FIELDS.has(field) || field === 'blobs' ? value?.id : null;
      if ((ENTITY_FIELDS.has(field) || field === 'blobs') && (typeof entityId !== 'string' || !entityId.trim())) throw new Error('备份记录缺少有效 ID');
      if (entityId && this.sql.all('SELECT 1 FROM backup_upload_records WHERE upload_id=? AND field=? AND entity_id=?', id, field, entityId).length) throw new Error('备份包含重复 ID');
      if (BACKUP_VALUE_FIELDS.includes(field as never) && this.sql.all('SELECT 1 FROM backup_upload_records WHERE upload_id=? AND field=? AND complete=1', id, field).length) throw new Error('备份包含重复设置');
      this.sql.run('UPDATE backup_upload_records SET complete=1,entity_id=? WHERE upload_id=? AND n=?', entityId, id, n);
    });
  }

  private raw(id: string, n: number): string {
    return this.sql.all('SELECT text FROM backup_upload_parts WHERE upload_id=? AND n=? ORDER BY part', id, n).map((r) => String(r.text)).join('');
  }

  *records<T>(id: string, field: BackupField): Generator<{ n: number; value: T }> {
    // Fetch record numbers, not the archive's bodies, in small batches.
    let after = -1;
    for (;;) {
      const rows = this.sql.all('SELECT n FROM backup_upload_records WHERE upload_id=? AND field=? AND complete=1 AND n>? ORDER BY n LIMIT 100', id, field, after);
      if (!rows.length) return;
      for (const row of rows) { after = Number(row.n); yield { n: after, value: JSON.parse(this.raw(id, after)) as T }; }
    }
  }

  get<T>(id: string, field: BackupField, entityId: string): T | undefined {
    const row = this.sql.all('SELECT n FROM backup_upload_records WHERE upload_id=? AND field=? AND entity_id=? AND complete=1', id, field, entityId)[0];
    return row ? JSON.parse(this.raw(id, Number(row.n))) as T : undefined;
  }

  replace(id: string, n: number, value: unknown) {
    const text = JSON.stringify(value);
    this.sql.transaction(() => {
      this.sql.run('DELETE FROM backup_upload_parts WHERE upload_id=? AND n=?', id, n);
      for (let start = 0, part = 0; start < text.length; part++) {
        let end = Math.min(text.length, start + CHUNK_CHARS);
        if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end++;
        this.sql.run('INSERT INTO backup_upload_parts(upload_id,n,part,text) VALUES (?,?,?,?)', id, n, part, text.slice(start, end));
        start = end;
      }
    });
  }

  source(id: string, count: number): BackupSource {
    this.assertExists(id);
    const rows = this.sql.all('SELECT COUNT(*) AS n,MIN(n) AS lo,MAX(n) AS hi,SUM(complete) AS done FROM backup_upload_records WHERE upload_id=?', id)[0];
    if (!Number.isSafeInteger(count) || count < 1 || Number(rows.n) !== count || Number(rows.done) !== count || Number(rows.lo) !== 0 || Number(rows.hi) !== count - 1) throw new Error('备份尚未完整上传');
    return {
      rows: <T>(field: typeof BACKUP_ARRAY_FIELDS[number]) => {
        const uploads = this;
        return (function* () { for (const record of uploads.records<T>(id, field)) yield record.value; })();
      },
      value: <T>(field: typeof BACKUP_VALUE_FIELDS[number]) => this.records<T>(id, field).next().value?.value,
    };
  }

  remove(id: string) {
    this.sql.transaction(() => {
      this.sql.run('DELETE FROM backup_upload_parts WHERE upload_id=?', id);
      this.sql.run('DELETE FROM backup_upload_records WHERE upload_id=?', id);
      this.sql.run('DELETE FROM backup_uploads WHERE id=?', id);
    });
  }
}
