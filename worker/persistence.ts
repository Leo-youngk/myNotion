import type { WorkspaceField } from '../server/db/events';
import type { WorkspaceDatabase } from '../server/db/seed';
import type { StorePersistence } from '../server/db/store';

const chunkLength = 350_000;
const arrayIdentifiers: Partial<Record<WorkspaceField, string>> = {
  pages: 'id', blocks: 'id', revisions: 'id', threads: 'id', messages: 'id',
  agents: 'id', attachments: 'id', aiRuns: 'runId', workspaceEvents: 'seq',
};
const orderIndependent = new Set<WorkspaceField>(['pages', 'blocks', 'threads', 'messages', 'aiRuns']);
const recordFields = new Set<WorkspaceField>(['appliedOps', 'toolOperations']);
type SavedRow = { json: string; position: number };
type SavedField = Map<string, SavedRow>;

function encodeField(field: WorkspaceField, value: unknown): SavedField {
  const index = arrayIdentifiers[field];
  if (index && Array.isArray(value) && value.length) {
    return new Map(value.map((item, indexInArray) => {
      const position = field === 'workspaceEvents' ? item.seq : field === 'revisions' ? -item.newRevision
        : orderIndependent.has(field) ? 0 : indexInArray;
      return [String(item[index]), { json: JSON.stringify(item), position }];
    }));
  }
  if (recordFields.has(field) && value && typeof value === 'object' && Object.keys(value).length) {
    return new Map(Object.entries(value).map(([key, item]) => [key, { json: JSON.stringify(item), position: 0 }]));
  }
  return new Map([['', { json: JSON.stringify(value ?? null), position: 0 }]]);
}

function decodeField(field: WorkspaceField, rows: SavedField): unknown {
  const scalar = rows.get('');
  if (scalar) return JSON.parse(scalar.json);
  if (arrayIdentifiers[field]) {
    return [...rows.values()].sort((a, b) => a.position - b.position).map(({ json }) => JSON.parse(json));
  }
  return Object.fromEntries([...rows].map(([key, row]) => [key, JSON.parse(row.json)]));
}

export class DurableWorkspacePersistence implements StorePersistence {
  private constructor(
    private readonly storage: DurableObjectStorage,
    private readonly saved: Map<WorkspaceField, SavedField>,
  ) {}

  static async open(storage: DurableObjectStorage): Promise<DurableWorkspacePersistence> {
    const sql = storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS workspace_records (field TEXT, entity TEXT, part INTEGER, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (field, entity, part)) WITHOUT ROWID');
    const saved = new Map<WorkspaceField, SavedField>();
    const rows = sql.exec<{ field: WorkspaceField; entity: string; part: number; position: number; value: string }>(
      'SELECT field, entity, part, position, value FROM workspace_records ORDER BY field, entity, part',
    );
    for (const row of rows) {
      const field = saved.get(row.field) ?? new Map<string, SavedRow>();
      saved.set(row.field, field);
      const previous = field.get(row.entity);
      field.set(row.entity, { position: row.position, json: (previous?.json ?? '') + row.value });
    }
    const persistence = new DurableWorkspacePersistence(storage, saved);
    if (saved.size) return persistence;

    const manifest = await storage.get<Record<string, number>>('db:manifest');
    if (!manifest) return persistence;
    const legacy = {} as WorkspaceDatabase;
    for (const [name, count] of Object.entries(manifest)) {
      const field = name as WorkspaceField;
      const keys = Array.from({ length: count }, (_, index) => 'db:' + field + ':' + index);
      const parts = [];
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
    persistence.save(legacy, new Set(Object.keys(legacy) as WorkspaceField[]));
    return persistence;
  }

  load(): WorkspaceDatabase | null {
    if (!this.saved.size) return null;
    return Object.fromEntries([...this.saved].map(([field, rows]) => [field, decodeField(field, rows)])) as unknown as WorkspaceDatabase;
  }

  save(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>): void {
    const next = new Map<WorkspaceField, SavedField>();
    this.storage.transactionSync(() => {
      for (const field of fields) {
        const rows = encodeField(field, db[field]);
        const previous = this.saved.get(field) ?? new Map<string, SavedRow>();
        next.set(field, rows);
        for (const entity of previous.keys()) {
          if (!rows.has(entity)) this.storage.sql.exec('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
        }
        for (const [entity, row] of rows) {
          const prior = previous.get(entity);
          if (prior?.json === row.json && prior.position === row.position) continue;
          this.storage.sql.exec('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
          for (let start = 0; start < row.json.length; start += chunkLength) {
            // Store UTF-8 bytes to preserve UTF-16 surrogate pairs at arbitrary chunk boundaries.
            let end = Math.min(start + chunkLength, row.json.length);
            const endCode = row.json.charCodeAt(end - 1);
            if (end < row.json.length && endCode >= 0xd800 && endCode <= 0xdbff) end += 1;
            this.storage.sql.exec('INSERT INTO workspace_records VALUES (?, ?, ?, ?, ?)', field, entity, start, row.position, row.json.slice(start, end));
            start = end - chunkLength;
          }
        }
      }
    });
    for (const [field, rows] of next) this.saved.set(field, rows);
  }
}
