import type { WorkspaceField } from '../server/db/events';
import type { WorkspaceDatabase } from '../server/db/seed';
import type { StorePersistence } from '../server/db/store';

const chunkLength = 350_000;
const arrayIdentifiers: Partial<Record<WorkspaceField, string>> = {
  pages: 'id', blocks: 'id', revisions: 'id', threads: 'id', messages: 'id',
  agents: 'id', projects: 'id', rulePresets: 'id', outputStyles: 'id',
  attachments: 'id', aiRuns: 'runId', workspaceEvents: 'seq',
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

/**
 * The slice of DurableObjectStorage this module uses. Declared locally so the module (and its unit test)
 * also type-checks outside the Workers type environment; a real DurableObjectStorage satisfies it.
 */
export interface WorkspaceSqlStorage {
  sql: { exec(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> };
  transactionSync<T>(closure: () => T): T;
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
}

export class DurableWorkspacePersistence implements StorePersistence {
  private constructor(
    private readonly storage: WorkspaceSqlStorage,
    private readonly saved: Map<WorkspaceField, SavedField>,
    private readonly fields: Set<WorkspaceField>,
  ) {}

  static async open(storage: WorkspaceSqlStorage): Promise<DurableWorkspacePersistence> {
    const sql = storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS workspace_records (field TEXT, entity TEXT, part INTEGER, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (field, entity, part)) WITHOUT ROWID');
    const saved = new Map<WorkspaceField, SavedField>();
    const fields = new Set<WorkspaceField>();
    for (const row of sql.exec('SELECT DISTINCT field FROM workspace_records')) fields.add(row.field as WorkspaceField);
    const persistence = new DurableWorkspacePersistence(storage, saved, fields);
    if (fields.size) return persistence;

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
    if (!this.fields.size) return null;
    const db = {} as WorkspaceDatabase;
    for (const field of this.fields) {
      // Keep revisions and attachment bodies out of cold-start work until first used.
      // Every load gets a new decoded view; saved JSON remains the rollback boundary.
      const assign = (value: unknown) => Object.defineProperty(db, field, { value, writable: true, configurable: true, enumerable: true });
      Object.defineProperty(db, field, {
        configurable: true, enumerable: true,
        get: () => { const value = decodeField(field, this.readRows(field)); assign(value); return value; },
        set: assign,
      });
    }
    return db;
  }

  private readRows(field: WorkspaceField): SavedField {
    const cached = this.saved.get(field);
    if (cached) return cached;
    const rows: SavedField = new Map();
    if (this.fields.has(field)) {
      for (const row of this.storage.sql.exec('SELECT entity, part, position, value FROM workspace_records WHERE field=? ORDER BY entity, part', field)) {
        const key = String(row.entity);
        const prior = rows.get(key);
        rows.set(key, { position: Number(row.position), json: (prior?.json ?? '') + String(row.value) });
      }
    }
    this.saved.set(field, rows);
    return rows;
  }

  save(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>, entities?: ReadonlyMap<WorkspaceField, ReadonlySet<string>>): void {
    const next = new Map<WorkspaceField, SavedField>();
    const sql = this.storage.sql;
    const writeRow = (field: WorkspaceField, entity: string, row: SavedRow) => {
      sql.exec('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
      for (let start = 0; start < row.json.length; start += chunkLength) {
        // Store UTF-8 bytes to preserve UTF-16 surrogate pairs at arbitrary chunk boundaries.
        let end = Math.min(start + chunkLength, row.json.length);
        const endCode = row.json.charCodeAt(end - 1);
        if (end < row.json.length && endCode >= 0xd800 && endCode <= 0xdbff) end += 1;
        sql.exec('INSERT INTO workspace_records VALUES (?, ?, ?, ?, ?)', field, entity, start, row.position, row.json.slice(start, end));
        start = end - chunkLength;
      }
    };
    this.storage.transactionSync(() => {
      for (const field of fields) {
        const previous = this.readRows(field);
        const incremental = incrementalRows(field, db[field], previous, entities?.get(field));
        if (incremental) {
          // Only the hinted entities are re-serialized; everything else is compared by key alone.
          const rows = new Map(previous);
          for (const entity of incremental.deleted) {
            sql.exec('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
            rows.delete(entity);
          }
          for (const [entity, row] of incremental.upserts) {
            const prior = previous.get(entity);
            rows.set(entity, row);
            if (prior?.json === row.json && prior.position === row.position) continue;
            writeRow(field, entity, row);
          }
          next.set(field, rows);
          continue;
        }
        const rows = encodeField(field, db[field]);
        next.set(field, rows);
        for (const entity of previous.keys()) {
          if (!rows.has(entity)) sql.exec('DELETE FROM workspace_records WHERE field=? AND entity=?', field, entity);
        }
        for (const [entity, row] of rows) {
          const prior = previous.get(entity);
          if (prior?.json === row.json && prior.position === row.position) continue;
          writeRow(field, entity, row);
        }
      }
    });
    for (const [field, rows] of next) { this.saved.set(field, rows); this.fields.add(field); }
  }
}

/** Fields whose row position does not depend on array index, so single entities can be rewritten in place. */
const incrementalFields = new Set<WorkspaceField>(['pages', 'blocks', 'threads', 'revisions', 'agents', 'attachments', 'aiRuns', 'messages', 'workspaceEvents']);

/**
 * Incremental encoding for hot array fields (streaming run checkpoints, chat messages, workspace events):
 * re-serializes only the hinted entities and detects deletions by key. Returns null to fall back to a full encode.
 */
function incrementalRows(
  field: WorkspaceField,
  value: unknown,
  previous: SavedField,
  hint: ReadonlySet<string> | undefined,
): { upserts: Map<string, SavedRow>; deleted: string[] } | null {
  const keyName = arrayIdentifiers[field];
  if (!hint || !keyName || !incrementalFields.has(field) || !Array.isArray(value) || !value.length || !previous.size || previous.has('')) return null;
  const present = new Set<string>();
  const upserts = new Map<string, SavedRow>();
  for (const [index, item] of (value as Record<string, unknown>[]).entries()) {
    const key = String(item[keyName]);
    present.add(key);
    const position = field === 'workspaceEvents' ? Number(item.seq) : field === 'revisions' ? -Number(item.newRevision)
      : orderIndependent.has(field) ? 0 : index;
    const prior = previous.get(key);
    if (hint.has(key) || !prior) upserts.set(key, { json: JSON.stringify(item), position });
    else if (prior.position !== position) upserts.set(key, { json: prior.json, position });
  }
  const deleted = [...previous.keys()].filter((key) => !present.has(key));
  return { upserts, deleted };
}
