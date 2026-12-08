/**
 * The two-method SQL surface the workspace store needs, with adapters for Durable Object SQLite (production)
 * and `node:sqlite` (Node server, tests, benchmarks). The same statements run on both.
 *
 * Rules that keep both engines equivalent:
 * - Every result set is fully consumed inside `all()`, so no cursor outlives a call or crosses an `await`
 *   (Durable Object cursors lose snapshot isolation across awaits).
 * - No `BEGIN`/`SAVEPOINT` in statements: Durable Objects reject them; atomicity goes through `transaction()`.
 * - Nested `transaction()` calls join the outermost one.
 */
export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlDriver {
  all(query: string, ...bindings: SqlValue[]): SqlRow[];
  run(query: string, ...bindings: SqlValue[]): void;
  transaction<T>(fn: () => T): T;
}

/** The slice of `DurableObjectStorage` used here, declared locally so this module type-checks outside Workers. */
export interface DurableSqlStorage {
  sql: { exec(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>> };
  transactionSync<T>(closure: () => T): T;
}

export function durableObjectSql(storage: DurableSqlStorage): SqlDriver {
  let depth = 0;
  return {
    all: (query, ...bindings) => Array.from(storage.sql.exec(query, ...bindings)) as SqlRow[],
    run: (query, ...bindings) => { storage.sql.exec(query, ...bindings); },
    transaction<T>(fn: () => T): T {
      if (depth) return fn();
      depth = 1;
      try { return storage.transactionSync(fn); } finally { depth = 0; }
    },
  };
}

interface NodeStatement { all(...bindings: SqlValue[]): unknown[]; run(...bindings: SqlValue[]): unknown }
export interface NodeDatabase { prepare(query: string): NodeStatement; exec(query: string): void }

export function nodeSql(db: NodeDatabase): SqlDriver {
  const statements = new Map<string, NodeStatement>();
  const prepare = (query: string) => {
    let statement = statements.get(query);
    if (!statement) { statement = db.prepare(query); statements.set(query, statement); }
    return statement;
  };
  let depth = 0;
  return {
    all: (query, ...bindings) => prepare(query).all(...bindings) as SqlRow[],
    run: (query, ...bindings) => { prepare(query).run(...bindings); },
    transaction<T>(fn: () => T): T {
      if (depth) return fn();
      db.exec('BEGIN'); // A failing BEGIN leaves no transaction open, so depth stays 0.
      depth = 1;
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        depth = 0;
      }
    },
  };
}

type NodeSqliteModule = { DatabaseSync: new (path: string) => NodeDatabase & { close(): void } };

/** Opens a `node:sqlite` database without a static import, so Worker bundles never reference it. */
export function openNodeDatabase(path = ':memory:'): NodeDatabase & { close(): void } {
  const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule;
  const sqlite = getBuiltin?.('node:sqlite') as NodeSqliteModule | undefined;
  if (!sqlite) throw new Error('node:sqlite is unavailable; pass a SqlDriver explicitly');
  const db = new sqlite.DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  return db;
}

export function memorySql(): SqlDriver {
  return nodeSql(openNodeDatabase(':memory:'));
}
