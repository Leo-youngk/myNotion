/** Incremental reader for existing JSON exports. Memory is bounded by one record, never the whole archive. */
class JsonStream {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  private buffer = '';
  private at = 0;
  private ended = false;
  bytes = 0;
  constructor(file: Blob, private progress?: (bytes: number) => void) { this.reader = file.stream().getReader(); }
  async more() {
    if (this.at < this.buffer.length || this.ended) return;
    const chunk = await this.reader.read();
    this.ended = chunk.done;
    this.bytes += chunk.value?.byteLength ?? 0;
    this.buffer = this.decoder.decode(chunk.value, { stream: !chunk.done });
    this.at = 0;
    this.progress?.(this.bytes);
  }
  async peek(): Promise<string> {
    for (;;) {
      await this.more();
      while (this.at < this.buffer.length && /\s/.test(this.buffer[this.at])) this.at++;
      if (this.at < this.buffer.length) return this.buffer[this.at];
      if (this.ended) return '';
    }
  }
  async expect(char: string) {
    if (await this.peek() !== char) throw new Error('备份 JSON 格式不完整或无效');
    this.at++;
  }
  async value(keep = true): Promise<string> {
    const first = await this.peek();
    if (!first || ',]}:'.includes(first)) throw new Error('备份 JSON 缺少值');
    let depth = 0, quoted = false, escaped = false, size = 0;
    const parts: string[] = [];
    const primitive = !'{["'.includes(first);
    for (;;) {
      await this.more();
      const start = this.at;
      let done = false;
      while (this.at < this.buffer.length) {
        const c = this.buffer[this.at];
        if (!quoted && primitive && (/[\s,}\]]/.test(c))) { done = true; break; }
        this.at++;
        if (quoted) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') { quoted = false; if (!depth && !primitive) { done = true; break; } }
        } else if (c === '"') quoted = true;
        else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') { if (--depth === 0) { done = true; break; } }
      }
      if (keep) {
        const part = this.buffer.slice(start, this.at);
        size += part.length;
        if (size > 16_000_000) throw new Error('备份中单条记录超过 16 MB，请拆分该页面或附件');
        parts.push(part);
      }
      if (done) return parts.join('');
      if (this.ended) {
        if (primitive) return parts.join('');
        throw new Error('备份文件被截断，请使用完整文件');
      }
    }
  }
  async close() { await this.reader.cancel().catch(() => {}); this.reader.releaseLock(); }
}

const ARRAYS = new Set(['pages', 'blocks', 'revisions', 'threads', 'messages', 'agents', 'attachments', 'recent']);
const VALUES = new Set(['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'globalRules', 'projects', 'rulePresets', 'outputStyles']);
export interface BackupRecord { field: string; text: string }
export interface BackupPart extends BackupRecord { n: number; part: number; final: boolean }

export async function* readBackupRecords(file: Blob, progress?: (bytes: number) => void): AsyncGenerator<BackupRecord> {
  const json = new JsonStream(file, progress);
  const seen = new Set<string>();
  const arrays = async function* (field: string) {
    await json.expect('[');
    if (await json.peek() === ']') { await json.expect(']'); return; }
    for (;;) {
      yield { field, text: await json.value() };
      if (await json.peek() === ']') { await json.expect(']'); return; }
      await json.expect(',');
    }
  };
  try {
    await json.expect('{');
    for (;;) {
      const key = JSON.parse(await json.value());
      if (typeof key !== 'string' || seen.has('root:' + key)) throw new Error('备份包含重复或无效字段');
      seen.add('root:' + key);
      await json.expect(':');
      if (key === 'data') {
        await json.expect('{');
        for (;;) {
          const field = JSON.parse(await json.value());
          if (typeof field !== 'string' || seen.has(field)) throw new Error('备份包含重复或无效数据字段');
          seen.add(field);
          await json.expect(':');
          if (ARRAYS.has(field)) yield* arrays(field);
          else if (VALUES.has(field)) yield { field, text: await json.value() };
          else await json.value(false);
          if (await json.peek() === '}') { await json.expect('}'); break; }
          await json.expect(',');
        }
      } else if (key === 'blobs') yield* arrays('blobs');
      else await json.value(false); // markdownFiles duplicates page content and is not part of a restore.
      if (await json.peek() === '}') { await json.expect('}'); break; }
      await json.expect(',');
    }
    if (!seen.has('pages') || !seen.has('blocks') || await json.peek()) throw new Error('备份缺少 pages/blocks，或包含多余数据');
  } finally { await json.close(); }
}

export async function uploadBackup(
  file: Blob,
  transport: { start(): Promise<string>; put(id: string, parts: BackupPart[]): Promise<unknown>; commit(id: string, count: number): Promise<unknown>; cancel(id: string): Promise<unknown> },
  progress?: (percent: number) => void,
): Promise<void> {
  const id = await transport.start();
  let n = 0;
  let pending: BackupPart[] = [];
  let chars = 0;
  const flush = async () => { if (pending.length) { await transport.put(id, pending); pending = []; chars = 0; } };
  try {
    for await (const { field, text } of readBackupRecords(file, (bytes) => progress?.(Math.min(95, Math.floor(bytes / Math.max(1, file.size) * 95))))) {
      for (let at = 0, part = 0; at < text.length; part++) {
        let end = Math.min(text.length, at + 250_000);
        if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end++;
        const slice = text.slice(at, end);
        if (chars + slice.length > 350_000 || pending.length >= 40) await flush();
        pending.push({ n, part, field, text: slice, final: end === text.length });
        chars += slice.length;
        at = end;
      }
      n++;
    }
    await flush();
    progress?.(97);
    await transport.commit(id, n);
    progress?.(100);
  } catch (error) {
    await transport.cancel(id).catch(() => {});
    throw error;
  }
}
