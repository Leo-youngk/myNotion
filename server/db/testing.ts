/** Test and benchmark helpers: real SQLite behind the production adapters, with statement recording. */
import { durableObjectSql, memorySql, openNodeDatabase, type DurableSqlStorage, type SqlDriver } from './sql';
import { ensureSchema, importDatabase, setMeta, SCHEMA_VERSION } from './schema';
import type { WorkspaceDatabase } from './seed';
import { WorkspaceStore } from './store';

/** A v1-shaped database object loaded into fresh v2 storage (what a migrated or restored workspace looks like). */
export function sqlWithDatabase(db: WorkspaceDatabase, sql: SqlDriver = memorySql()): SqlDriver {
  ensureSchema(sql);
  sql.transaction(() => {
    importDatabase(sql, structuredClone(db));
    setMeta(sql, 'schema_version', String(SCHEMA_VERSION));
  });
  return sql;
}

export const storeFromDatabase = (db: WorkspaceDatabase) => new WorkspaceStore(sqlWithDatabase(db));

/**
 * Writes `db` in the v1 storage format (`workspace_records(field, entity, part, position, value)`), byte for byte
 * as deployed workspaces stored it before v2, including 350,000-character chunks and per-field positions.
 */
export function writeLegacyRecords(sql: SqlDriver, db: WorkspaceDatabase): void {
  const ids: Record<string, string> = { pages: 'id', blocks: 'id', revisions: 'id', threads: 'id', messages: 'id', agents: 'id', attachments: 'id', aiRuns: 'runId', workspaceEvents: 'seq' };
  const orderIndependent = new Set(['pages', 'blocks', 'threads', 'messages', 'aiRuns']);
  sql.run('CREATE TABLE IF NOT EXISTS workspace_records (field TEXT, entity TEXT, part INTEGER, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (field, entity, part)) WITHOUT ROWID');
  const put = (field: string, entity: string, position: number, json: string) => {
    for (let start = 0; start < json.length;) {
      let end = Math.min(start + 350_000, json.length);
      const code = json.charCodeAt(end - 1);
      if (end < json.length && code >= 0xd800 && code <= 0xdbff) end += 1;
      sql.run('INSERT INTO workspace_records VALUES (?, ?, ?, ?, ?)', field, entity, start, position, json.slice(start, end));
      start = end;
    }
  };
  sql.transaction(() => {
    for (const [field, value] of Object.entries(db)) {
      const key = ids[field];
      if (key && Array.isArray(value) && value.length) {
        value.forEach((item: Record<string, unknown>, index: number) => put(field, String(item[key]), field === 'workspaceEvents' ? Number(item.seq)
          : field === 'revisions' ? -Number(item.newRevision) : orderIndependent.has(field) ? 0 : index, JSON.stringify(item)));
      } else if ((field === 'appliedOps' || field === 'toolOperations') && value && typeof value === 'object' && Object.keys(value).length) {
        for (const [entity, item] of Object.entries(value)) put(field, entity, 0, JSON.stringify(item));
      } else {
        put(field, '', 0, JSON.stringify(value ?? null));
      }
    }
  });
}

/**
 * Durable Object storage stand-in on node:sqlite. `statements` records every executed query, and `fail()` injects
 * an error into matching statements, so tests can assert row-level write behaviour and rollback.
 */
export function recordingStorage(path = ':memory:') {
  const db = openNodeDatabase(path);
  const prepared = new Map<string, { all(...bindings: unknown[]): unknown[] }>();
  const statements: { query: string; bindings: unknown[] }[] = [];
  let failWhen: ((query: string, bindings: unknown[]) => boolean) | null = null;
  const storage: DurableSqlStorage = {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        statements.push({ query, bindings });
        if (failWhen?.(query, bindings)) throw new Error('injected SQL failure');
        let statement = prepared.get(query);
        if (!statement) { statement = db.prepare(query) as { all(...bindings: unknown[]): unknown[] }; prepared.set(query, statement); }
        return statement.all(...bindings) as Record<string, unknown>[];
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  return {
    storage,
    sql: durableObjectSql(storage),
    statements,
    writes: (table: string) => statements.filter((s) => new RegExp(`^\\s*(INSERT|UPDATE|DELETE)(\\s+OR\\s+\\w+)?\\s+(INTO\\s+|FROM\\s+)?${table}\\b`, 'i').test(s.query)),
    fail: (predicate: ((query: string, bindings: unknown[]) => boolean) | null) => { failWhen = predicate; },
    close: () => db.close(),
  };
}
