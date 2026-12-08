/**
 * Workspace storage v2: one SQLite row per entity, indexed by what the app filters on, full-text search kept in
 * sync by triggers. Memory scales with a request, not with years of notes and chats.
 *
 * Each entity keeps its complete JSON (`doc`), so fields added by future versions survive older code paths
 * unchanged; indexed columns are derived from it. v1 (`workspace_records(field, entity, part, position, value)`)
 * is migrated once, in bounded batches, and then left untouched as a frozen rollback snapshot.
 */
import type { AiRunSnapshot, AttachmentRecord, Block, ChatMessage, ChatThread, Page, PageRevision, PersonalAgent, ToolOperationRecord, WorkspaceEvent } from '../../src/types/workspace';
import { extractBacklinkIds, extractBlockPlainText, normalizeSearchText } from '../../src/lib/workspaceLogic';
import type { WorkspaceDatabase } from './seed';
import type { SqlDriver, SqlRow } from './sql';

export const SCHEMA_VERSION = 2;

const DDL = [
  'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY, parent_id TEXT, deleted_at TEXT, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS pages_by_parent ON pages(parent_id)',
  'CREATE TABLE IF NOT EXISTS blocks(rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, page_id TEXT NOT NULL, position REAL NOT NULL, doc TEXT NOT NULL, search_text TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS blocks_by_page ON blocks(page_id, position)',
  'CREATE TABLE IF NOT EXISTS links(source_block_id TEXT NOT NULL, target_page_id TEXT NOT NULL, source_page_id TEXT NOT NULL, PRIMARY KEY(source_block_id, target_page_id)) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS links_by_target ON links(target_page_id)',
  'CREATE TABLE IF NOT EXISTS revisions(id TEXT PRIMARY KEY, page_id TEXT NOT NULL, new_revision INTEGER NOT NULL, kind TEXT NOT NULL, group_at TEXT NOT NULL, created_at TEXT NOT NULL, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS revisions_by_page ON revisions(page_id, new_revision)',
  'CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS thread_checkpoints(thread_id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS messages(rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, role TEXT NOT NULL, doc TEXT NOT NULL, search_text TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS messages_by_thread ON messages(thread_id, created_at)',
  'CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, position INTEGER NOT NULL, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, position INTEGER NOT NULL, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS attachment_text(id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS ai_runs(run_id TEXT PRIMARY KEY, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS tool_operations(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, executed_at TEXT NOT NULL, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS tool_operations_by_task ON tool_operations(task_id)',
  'CREATE TABLE IF NOT EXISTS applied_ops(op_id TEXT PRIMARY KEY, page_id TEXT NOT NULL, created_at TEXT NOT NULL, doc TEXT NOT NULL) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS applied_ops_by_age ON applied_ops(created_at)',
  'CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY, type TEXT NOT NULL, entity_id TEXT NOT NULL, source TEXT NOT NULL, operation_id TEXT)',
  'CREATE TABLE IF NOT EXISTS overflow(owner TEXT NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(owner, part)) WITHOUT ROWID',
  // Login sessions: random tokens stored as hashes. Not workspace data, so backups never include or replace them.
  'CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, code_fp TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, label TEXT NOT NULL) WITHOUT ROWID',
];

// External-content trigram indexes: substring search for queries of 3+ characters without a second copy of text.
const FTS_DDL = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(search_text, content='blocks', content_rowid='rid', tokenize='trigram')",
  "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(search_text, content='messages', content_rowid='rid', tokenize='trigram')",
  ...['blocks', 'messages'].flatMap((table) => [
    `CREATE TRIGGER IF NOT EXISTS ${table}_ai AFTER INSERT ON ${table} BEGIN INSERT INTO ${table}_fts(rowid, search_text) VALUES (new.rid, new.search_text); END`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_ad AFTER DELETE ON ${table} BEGIN INSERT INTO ${table}_fts(${table}_fts, rowid, search_text) VALUES ('delete', old.rid, old.search_text); END`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_au AFTER UPDATE OF search_text ON ${table} BEGIN INSERT INTO ${table}_fts(${table}_fts, rowid, search_text) VALUES ('delete', old.rid, old.search_text); INSERT INTO ${table}_fts(rowid, search_text) VALUES (new.rid, new.search_text); END`,
  ]),
];

/**
 * Two-character queries (most Chinese words: 笔记, 架构) are too short for trigrams. A contentless bigram index covers
 * them: each document is indexed as ASCII tokens, one per adjacent pair that contains a non-ASCII character.
 * Rows are added by the writer (tokens are computed in JS) and removed by triggers, so every delete path stays in sync.
 */
const BIGRAM_DDL = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS blocks_bigram USING fts5(grams, content='', contentless_delete=1)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS messages_bigram USING fts5(grams, content='', contentless_delete=1)",
  ...['blocks', 'messages'].flatMap((table) => [
    `CREATE TRIGGER IF NOT EXISTS ${table}_bd AFTER DELETE ON ${table} BEGIN DELETE FROM ${table}_bigram WHERE rowid = old.rid; END`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_bu AFTER UPDATE OF search_text ON ${table} BEGIN DELETE FROM ${table}_bigram WHERE rowid = old.rid; END`,
  ]),
];

const bigramIndexes = new WeakMap<SqlDriver, boolean>();
export const hasBigramIndex = (sql: SqlDriver) => {
  let known = bigramIndexes.get(sql);
  if (known === undefined) {
    known = sql.all("SELECT 1 AS one FROM sqlite_master WHERE name='blocks_bigram'").length > 0;
    bigramIndexes.set(sql, known);
  }
  return known;
};

const gram = (a: number, b: number) => 'g' + a.toString(36).padStart(4, '0') + b.toString(36).padStart(4, '0');

/** Index tokens for `text`: one per distinct adjacent pair containing a non-ASCII character. */
export function bigramTokens(text: string): string[] {
  const pairs = new Set<number>();
  let previous = -1;
  for (const char of text) {
    const point = char.codePointAt(0)!;
    if (previous >= 0 && (previous > 127 || point > 127)) pairs.add(previous * 0x110000 + point);
    previous = point;
  }
  return Array.from(pairs, (pair) => gram(Math.floor(pair / 0x110000), pair % 0x110000));
}

function indexBigrams(sql: SqlDriver, table: 'blocks' | 'messages', id: string, searchText: string): void {
  if (!hasBigramIndex(sql)) return;
  const tokens = bigramTokens(searchText);
  if (!tokens.length) return;
  const rid = sql.all(`SELECT rid FROM ${table} WHERE id=?`, id)[0]?.rid;
  if (rid === undefined || rid === null) return;
  sql.run(`DELETE FROM ${table}_bigram WHERE rowid=?`, rid);
  sql.run(`INSERT INTO ${table}_bigram(rowid, grams) VALUES (?, ?)`, rid, tokens.join(' '));
}

/** Creates the v2 tables. Returns whether trigram full-text search is available on this engine. */
export function ensureSchema(sql: SqlDriver): boolean {
  for (const statement of DDL) sql.run(statement);
  try {
    for (const statement of FTS_DDL) sql.run(statement);
  } catch {
    return false; // Search falls back to an exact instr() scan, which is still correct.
  }
  try {
    const existed = sql.all("SELECT 1 AS one FROM sqlite_master WHERE name='blocks_bigram'").length > 0;
    for (const statement of BIGRAM_DDL) sql.run(statement);
    bigramIndexes.delete(sql);
    if (!existed) {
      // A database created before the bigram index existed gets its rows indexed once.
      for (const table of ['blocks', 'messages'] as const) {
        for (const row of sql.all(`SELECT id, search_text FROM ${table}`)) indexBigrams(sql, table, String(row.id), String(row.search_text));
      }
    }
  } catch {
    // Without contentless-delete FTS5, two-character queries use the exact scan.
  }
  bigramIndexes.delete(sql);
  return true;
}

export const getMeta = (sql: SqlDriver, key: string): string | null => {
  const row = sql.all('SELECT value FROM meta WHERE key=?', key)[0];
  return row ? String(row.value) : null;
};
export const setMeta = (sql: SqlDriver, key: string, value: string) =>
  sql.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);

// ---------------------------------------------------------------------------------------------
// Large values: rows stay far below the 8 MB SQLite row limit on Durable Objects.
// ---------------------------------------------------------------------------------------------
const PART_CHARS = 1_000_000;
const OVERFLOW_PREFIX = '{"$overflow":';

export function putLarge(sql: SqlDriver, owner: string, json: string): string {
  sql.run('DELETE FROM overflow WHERE owner=?', owner);
  if (json.length <= PART_CHARS) return json;
  let parts = 0;
  for (let start = 0; start < json.length;) {
    let end = Math.min(start + PART_CHARS, json.length);
    const code = json.charCodeAt(end - 1);
    if (end < json.length && code >= 0xd800 && code <= 0xdbff) end += 1; // never split a surrogate pair
    sql.run('INSERT INTO overflow(owner, part, value) VALUES (?, ?, ?)', owner, parts++, json.slice(start, end));
    start = end;
  }
  return OVERFLOW_PREFIX + parts + '}';
}

export function getLarge(sql: SqlDriver, owner: string, doc: string): string {
  if (!doc.startsWith(OVERFLOW_PREFIX)) return doc;
  return sql.all('SELECT value FROM overflow WHERE owner=? ORDER BY part', owner).map((row) => String(row.value)).join('');
}

export const dropLarge = (sql: SqlDriver, owner: string) => sql.run('DELETE FROM overflow WHERE owner=?', owner);

// ---------------------------------------------------------------------------------------------
// Row codecs shared by the store, the seed/import path and the v1 migration.
// ---------------------------------------------------------------------------------------------
export function writePage(sql: SqlDriver, page: Page): void {
  sql.run('INSERT INTO pages(id, parent_id, deleted_at, doc) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, deleted_at=excluded.deleted_at, doc=excluded.doc',
    page.id, page.parentId ?? null, page.deletedAt ?? null, JSON.stringify(page));
}

export const blockSearchText = (block: Block) => normalizeSearchText(extractBlockPlainText(block));

/** Writes a block at `position`. `orderKey` is not stored: it is synthesized from the position rank on read. */
export function writeBlock(sql: SqlDriver, block: Block, position: number): void {
  const { orderKey: _orderKey, ...stored } = block;
  const searchText = blockSearchText(block);
  sql.run('INSERT INTO blocks(id, page_id, position, doc, search_text) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET page_id=excluded.page_id, position=excluded.position, doc=excluded.doc, search_text=excluded.search_text',
    block.id, block.pageId, position, JSON.stringify(stored), searchText);
  indexBigrams(sql, 'blocks', block.id, searchText);
  writeLinks(sql, block);
}

export function writeLinks(sql: SqlDriver, block: Block): void {
  sql.run('DELETE FROM links WHERE source_block_id=?', block.id);
  for (const target of extractBacklinkIds([block])) {
    if (target !== block.pageId) sql.run('INSERT OR IGNORE INTO links(source_block_id, target_page_id, source_page_id) VALUES (?, ?, ?)', block.id, target, block.pageId);
  }
}

export function deleteBlock(sql: SqlDriver, blockId: string): void {
  sql.run('DELETE FROM links WHERE source_block_id=?', blockId);
  sql.run('DELETE FROM blocks WHERE id=?', blockId);
}

export function readBlocks(sql: SqlDriver, pageId: string): { blocks: Block[]; positions: Map<string, number> } {
  const rows = sql.all('SELECT id, position, doc FROM blocks WHERE page_id=? ORDER BY position, rid', pageId);
  const positions = new Map<string, number>();
  const blocks = rows.map((row, index) => {
    positions.set(String(row.id), Number(row.position));
    return { ...(JSON.parse(String(row.doc)) as Omit<Block, 'orderKey'>), orderKey: (index + 1) * 1000 } as Block;
  });
  return { blocks, positions };
}

/** kind 'autosave' marks continuous user typing that later saves may fold into; everything else is a fixed checkpoint. */
export function writeRevision(sql: SqlDriver, revision: PageRevision, groupAt = revision.createdAt, kind: 'autosave' | 'checkpoint' = 'checkpoint'): void {
  const owner = 'revisions:' + revision.id;
  sql.run('INSERT INTO revisions(id, page_id, new_revision, kind, group_at, created_at, doc) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET new_revision=excluded.new_revision, kind=excluded.kind, created_at=excluded.created_at, doc=excluded.doc',
    revision.id, revision.pageId, revision.newRevision, kind, groupAt, revision.createdAt, putLarge(sql, owner, JSON.stringify(revision)));
}

export const readRevisionDoc = (sql: SqlDriver, row: SqlRow): PageRevision =>
  JSON.parse(getLarge(sql, 'revisions:' + row.id, String(row.doc))) as PageRevision;

export function writeThread(sql: SqlDriver, thread: ChatThread): void {
  const { contextCheckpoint, ...stored } = thread;
  sql.run('INSERT INTO threads(id, doc) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc', thread.id, JSON.stringify(stored));
  if (contextCheckpoint !== undefined) writeCheckpoint(sql, thread.id, contextCheckpoint);
}

export function writeCheckpoint(sql: SqlDriver, threadId: string, checkpoint: ChatThread['contextCheckpoint']): void {
  if (checkpoint === undefined || checkpoint === null) sql.run('DELETE FROM thread_checkpoints WHERE thread_id=?', threadId);
  else sql.run('INSERT INTO thread_checkpoints(thread_id, doc) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET doc=excluded.doc', threadId, JSON.stringify(checkpoint));
}

export function writeMessage(sql: SqlDriver, message: ChatMessage): void {
  const doc = putLarge(sql, 'messages:' + message.id, JSON.stringify(message));
  const searchText = normalizeSearchText(message.content || '');
  sql.run('INSERT INTO messages(id, thread_id, created_at, role, doc, search_text) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id, created_at=excluded.created_at, role=excluded.role, doc=excluded.doc, search_text=excluded.search_text',
    message.id, message.threadId, message.createdAt, message.role, doc, searchText);
  indexBigrams(sql, 'messages', message.id, searchText);
}

/**
 * Conversation order. New messages get strictly increasing timestamps per thread, so `created_at` alone orders
 * them; v1 data often stored a question and its answer in the same millisecond (and v1 then listed them by id,
 * answer first, after every restart), so a question always precedes an answer with the same timestamp.
 */
export const MESSAGE_ORDER = "created_at, CASE role WHEN 'assistant' THEN 1 ELSE 0 END, rid";

export const readMessageDoc = (sql: SqlDriver, row: SqlRow): ChatMessage =>
  JSON.parse(getLarge(sql, 'messages:' + row.id, String(row.doc))) as ChatMessage;

export function writeAgent(sql: SqlDriver, agent: PersonalAgent, position: number): void {
  sql.run('INSERT INTO agents(id, position, doc) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position=excluded.position, doc=excluded.doc', agent.id, position, JSON.stringify(agent));
}

/** Attachment metadata and extracted text live apart, so listing attachments never loads book text. */
export function writeAttachment(sql: SqlDriver, record: AttachmentRecord, position: number): void {
  const { extractedText, ...metadata } = record;
  sql.run('INSERT INTO attachments(id, position, doc) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position=excluded.position, doc=excluded.doc', record.id, position, JSON.stringify(metadata));
  const owner = 'attachment_text:' + record.id;
  if (typeof extractedText === 'string') {
    sql.run('INSERT INTO attachment_text(id, doc) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc', record.id, putLarge(sql, owner, JSON.stringify(extractedText)));
  } else {
    sql.run('DELETE FROM attachment_text WHERE id=?', record.id);
    dropLarge(sql, owner);
  }
}

export function readAttachmentText(sql: SqlDriver, id: string): string | undefined {
  const row = sql.all('SELECT doc FROM attachment_text WHERE id=?', id)[0];
  return row ? JSON.parse(getLarge(sql, 'attachment_text:' + id, String(row.doc))) as string : undefined;
}

export const writeRun = (sql: SqlDriver, run: AiRunSnapshot) =>
  sql.run('INSERT INTO ai_runs(run_id, doc) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET doc=excluded.doc', run.runId, JSON.stringify(run));

export const writeToolOperation = (sql: SqlDriver, id: string, record: ToolOperationRecord) =>
  sql.run('INSERT INTO tool_operations(id, task_id, executed_at, doc) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, executed_at=excluded.executed_at, doc=excluded.doc',
    id, record.taskId ?? '', record.executedAt ?? '', JSON.stringify(record));

export type AppliedOp = WorkspaceDatabase['appliedOps'][string];
export const writeAppliedOp = (sql: SqlDriver, opId: string, op: AppliedOp) =>
  sql.run('INSERT INTO applied_ops(op_id, page_id, created_at, doc) VALUES (?, ?, ?, ?) ON CONFLICT(op_id) DO UPDATE SET page_id=excluded.page_id, created_at=excluded.created_at, doc=excluded.doc',
    opId, op.pageId, op.createdAt, JSON.stringify(op));

export const writeSetting = (sql: SqlDriver, key: string, value: unknown) => {
  if (value === undefined) sql.run('DELETE FROM settings WHERE key=?', key);
  else sql.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
};

export const writeChange = (sql: SqlDriver, event: Pick<WorkspaceEvent, 'seq' | 'type' | 'entityId' | 'source' | 'operationId'>) =>
  sql.run('INSERT OR REPLACE INTO changes(seq, type, entity_id, source, operation_id) VALUES (?, ?, ?, ?, ?)',
    event.seq, event.type, event.entityId, event.source ?? 'user', event.operationId ?? null);

/** Scalar workspace fields kept in `settings`, in their v1 names. */
export const SETTING_FIELDS = ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'recent', 'providerVault', 'pendingBlobDeletes', 'aiTelemetry'] as const;
export type SettingField = typeof SETTING_FIELDS[number];

// ---------------------------------------------------------------------------------------------
// Whole-database import (seed, legacy KV manifest, Node JSON file, backup restore)
// ---------------------------------------------------------------------------------------------
const DATA_TABLES = ['settings', 'pages', 'blocks', 'links', 'revisions', 'threads', 'thread_checkpoints', 'messages', 'agents', 'attachments', 'attachment_text', 'ai_runs', 'tool_operations', 'applied_ops', 'overflow'];

/** Replaces all workspace rows with `db`. `changes` is kept so event cursors stay monotonic. Call inside a transaction. */
export function importDatabase(sql: SqlDriver, db: WorkspaceDatabase): void {
  for (const table of DATA_TABLES) sql.run('DELETE FROM ' + table);
  for (const field of SETTING_FIELDS) writeSetting(sql, field, db[field]);
  for (const page of db.pages ?? []) writePage(sql, page);
  const byPage = new Map<string, Block[]>();
  for (const block of db.blocks ?? []) { const list = byPage.get(block.pageId) ?? []; list.push(block); byPage.set(block.pageId, list); }
  for (const list of byPage.values()) {
    list.sort((a, b) => a.orderKey - b.orderKey);
    list.forEach((block, index) => writeBlock(sql, block, (index + 1) * 1024));
  }
  for (const revision of db.revisions ?? []) writeRevision(sql, revision);
  for (const thread of db.threads ?? []) writeThread(sql, thread);
  const messages = (db.messages ?? []).map((message, index) => ({ message, index }));
  messages.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || a.index - b.index);
  for (const { message } of messages) writeMessage(sql, message);
  (db.agents ?? []).forEach((agent, index) => writeAgent(sql, agent, index));
  (db.attachments ?? []).forEach((record, index) => writeAttachment(sql, record, index));
  for (const run of db.aiRuns ?? []) writeRun(sql, run);
  for (const [id, record] of Object.entries(db.toolOperations ?? {})) writeToolOperation(sql, id, record);
  for (const [opId, op] of Object.entries(db.appliedOps ?? {})) writeAppliedOp(sql, opId, op);
}

// ---------------------------------------------------------------------------------------------
// One-time migration from v1 `workspace_records`
// ---------------------------------------------------------------------------------------------
export type StorageState = 'ready' | 'legacy' | 'empty';

export function storageState(sql: SqlDriver): StorageState {
  if (Number(getMeta(sql, 'schema_version') ?? 0) >= SCHEMA_VERSION) return 'ready';
  const legacy = sql.all("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_records'").length > 0
    && sql.all('SELECT 1 AS one FROM workspace_records LIMIT 1').length > 0;
  if (legacy) return 'legacy';
  return sql.all('SELECT 1 AS one FROM pages LIMIT 1').length ? 'ready' : 'empty';
}

const RECORD_FIELDS = new Set(['appliedOps', 'toolOperations']);
const ARRAY_FIELDS = new Set(['pages', 'blocks', 'revisions', 'threads', 'messages', 'agents', 'attachments', 'aiRuns', 'workspaceEvents']);

function migrateEntity(sql: SqlDriver, field: string, entity: string, position: number, json: string): void {
  if (entity === '') {
    // Scalars, and empty arrays/records that v1 stored as one row.
    if ((SETTING_FIELDS as readonly string[]).includes(field)) writeSetting(sql, field, JSON.parse(json));
    else if (field === 'eventCursor') setMeta(sql, 'legacy_event_cursor', String(Number(JSON.parse(json)) || 0));
    else if (!ARRAY_FIELDS.has(field) && !RECORD_FIELDS.has(field)) setMeta(sql, 'legacy:' + field, json);
    return;
  }
  const value = JSON.parse(json);
  switch (field) {
    case 'pages': writePage(sql, value); break;
    case 'blocks': writeBlock(sql, value, Number(value.orderKey) || 0); break;
    case 'revisions': writeRevision(sql, value); break;
    case 'threads': writeThread(sql, value); break;
    case 'messages': writeMessage(sql, value); break;
    case 'agents': writeAgent(sql, value, position); break;
    case 'attachments': writeAttachment(sql, value, position); break;
    case 'aiRuns': writeRun(sql, value); break;
    case 'toolOperations': writeToolOperation(sql, entity, value); break;
    case 'appliedOps': writeAppliedOp(sql, entity, value); break;
    case 'workspaceEvents': writeChange(sql, value); break;
    default: setMeta(sql, 'legacy:' + field + ':' + entity, json);
  }
}

const MIGRATION_ORDER = ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'recent', 'providerVault', 'pendingBlobDeletes', 'aiTelemetry', 'eventCursor',
  'agents', 'pages', 'blocks', 'threads', 'messages', 'attachments', 'aiRuns', 'toolOperations', 'appliedOps', 'workspaceEvents', 'revisions'];

/**
 * Migrates v1 rows in batches (one transaction each) and records a resumable cursor, so a crash or a time budget
 * never restarts the work or leaves half an entity behind. Returns true when the workspace is fully on v2.
 */
export function migrateLegacyRecords(sql: SqlDriver, budgetMs = Number.POSITIVE_INFINITY, batchRows = 400, maxBatches = Number.POSITIVE_INFINITY): boolean {
  const started = Date.now();
  let batches = 0;
  const present = new Set(sql.all('SELECT DISTINCT field FROM workspace_records').map((row) => String(row.field)));
  const fields = [...MIGRATION_ORDER.filter((field) => present.has(field)), ...[...present].filter((field) => !MIGRATION_ORDER.includes(field)).sort()];
  let [fieldIndex, after] = JSON.parse(getMeta(sql, 'migration_cursor') ?? '[0, null]') as [number, string | null];
  while (fieldIndex < fields.length) {
    if (Date.now() - started > budgetMs || batches >= maxBatches) return false;
    batches += 1;
    const field = fields[fieldIndex];
    const rows = sql.all(after === null
      ? 'SELECT entity, part, position, value FROM workspace_records WHERE field=? ORDER BY entity, part LIMIT ?'
      : 'SELECT entity, part, position, value FROM workspace_records WHERE field=? AND entity > ? ORDER BY entity, part LIMIT ?',
    ...(after === null ? [field, batchRows] : [field, after, batchRows]));
    if (!rows.length) { fieldIndex += 1; after = null; setMeta(sql, 'migration_cursor', JSON.stringify([fieldIndex, null])); continue; }
    // Never split an entity across batches: drop a possibly incomplete last entity unless it is the only one.
    const lastEntity = String(rows[rows.length - 1].entity);
    let batch = rows.length === batchRows ? rows.filter((row) => String(row.entity) !== lastEntity) : rows;
    if (!batch.length) batch = sql.all('SELECT entity, part, position, value FROM workspace_records WHERE field=? AND entity=? ORDER BY part', field, lastEntity);
    sql.transaction(() => {
      let current: { entity: string; position: number; parts: string[] } | null = null;
      const flush = () => { if (current) migrateEntity(sql, field, current.entity, current.position, current.parts.join('')); };
      for (const row of batch) {
        const entity = String(row.entity);
        if (!current || current.entity !== entity) { flush(); current = { entity, position: Number(row.position), parts: [] }; }
        current.parts.push(String(row.value));
      }
      flush();
      after = String(batch[batch.length - 1].entity);
      setMeta(sql, 'migration_cursor', JSON.stringify([fieldIndex, after]));
    });
  }
  sql.transaction(() => {
    verifyMigration(sql);
    const cursor = Number(getMeta(sql, 'legacy_event_cursor') ?? 0);
    if (cursor > 0) sql.run("INSERT OR IGNORE INTO changes(seq, type, entity_id, source) VALUES (?, 'marker', 'migration', 'system')", cursor);
    setMeta(sql, 'schema_version', String(SCHEMA_VERSION));
    setMeta(sql, 'migrated_at', new Date().toISOString());
  });
  return true;
}

const MIGRATED_TABLES: Record<string, [string, string]> = {
  pages: ['pages', 'id'], blocks: ['blocks', 'id'], revisions: ['revisions', 'id'], threads: ['threads', 'id'], messages: ['messages', 'id'],
  agents: ['agents', 'id'], attachments: ['attachments', 'id'], aiRuns: ['ai_runs', 'run_id'], toolOperations: ['tool_operations', 'id'], appliedOps: ['applied_ops', 'op_id'],
};

/** Refuses to switch to v2 unless every v1 entity arrived. */
function verifyMigration(sql: SqlDriver): void {
  for (const [field, [table]] of Object.entries(MIGRATED_TABLES)) {
    const expected = Number(sql.all("SELECT COUNT(DISTINCT entity) AS n FROM workspace_records WHERE field=? AND entity <> ''", field)[0]?.n ?? 0);
    const actual = Number(sql.all('SELECT COUNT(*) AS n FROM ' + table)[0]?.n ?? 0);
    if (actual < expected) throw new Error(`workspace migration incomplete for ${field}: ${actual}/${expected}`);
  }
}

