import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceDatabase } from './seed';
import type { StorePersistence } from './store';

/** Node: atomic write of the whole workspace JSON (tmp file + rename). */
export class FilePersistence implements StorePersistence {
  private seq = 0;
  constructor(private readonly filePath: string) {}

  load(): WorkspaceDatabase | null {
    if (!fs.existsSync(this.filePath)) return null;
    return JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as WorkspaceDatabase;
  }

  save(db: WorkspaceDatabase): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.seq += 1;
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${this.seq}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(db), { encoding: 'utf-8', flush: true });
      fs.renameSync(tmp, this.filePath);
    } finally {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
  }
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
