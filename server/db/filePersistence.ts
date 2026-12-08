import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceDatabase } from './seed';
import { nodeSql, openNodeDatabase, type SqlDriver } from './sql';
import { ensureSchema, importDatabase, setMeta, storageState, SCHEMA_VERSION } from './schema';

/**
 * Node: the workspace lives in `<dataDir>/workspace.sqlite` with the same v2 schema as the Durable Object.
 * A v1 `workspace.json` is imported once and kept beside it as `workspace.json.pre-v2`.
 */
export function openWorkspaceDatabase(dataDir: string): SqlDriver {
  fs.mkdirSync(dataDir, { recursive: true });
  const sql = nodeSql(openNodeDatabase(path.join(dataDir, 'workspace.sqlite')));
  ensureSchema(sql);
  const legacyJson = path.join(dataDir, 'workspace.json');
  if (storageState(sql) === 'empty' && fs.existsSync(legacyJson)) {
    const legacy = JSON.parse(fs.readFileSync(legacyJson, 'utf-8')) as WorkspaceDatabase;
    sql.transaction(() => {
      importDatabase(sql, legacy);
      setMeta(sql, 'schema_version', String(SCHEMA_VERSION));
    });
    fs.renameSync(legacyJson, legacyJson + '.pre-v2');
  }
  return sql;
}

/** Node: attachment blobs on disk under .data/attachments. */
export class FileAttachmentBlobs {
  constructor(private readonly dir: string) {}

  private seq = 0;

  async put(name: string, data: Uint8Array): Promise<void> {
    const p = this.resolve(name);
    fs.mkdirSync(this.dir, { recursive: true });
    this.seq += 1;
    const tmp = `${p}.${process.pid}.${Date.now()}.${this.seq}.tmp`;
    try {
      fs.writeFileSync(tmp, data, { flush: true });
      fs.renameSync(tmp, p);
    } finally {
      if (fs.existsSync(tmp)) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
    }
  }

  async get(name: string): Promise<Uint8Array | null> {
    const p = this.resolve(name);
    if (!fs.existsSync(p)) return null;
    return new Uint8Array(fs.readFileSync(p));
  }

  async delete(name: string): Promise<void> { fs.rmSync(this.resolve(name), { force: true }); }

  private resolve(name: string): string {
    const p = path.resolve(this.dir, name);
    if (!p.startsWith(path.resolve(this.dir) + path.sep)) throw new Error('非法文件路径');
    return p;
  }
}
