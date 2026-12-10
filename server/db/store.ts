import crypto from 'node:crypto';
import { createEmptyTelemetryState, recordTelemetryEvent, summarizeTelemetry, type AiTelemetryEvent, type AiTelemetryState } from '../ai/telemetry';
import type {
  AgentCapabilityProfile,
  AiAvatarId,
  AttachmentRecord,
  AiRunSnapshot,
  WorkspaceEvent,
  ToolOperationRecord,
  Block,
  BlockOperation,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  ContextScope,
  ImportPreviewItem,
  OutputStyle,
  Page,
  PageRevision,
  PageWithBlocks,
  PersonalAgent,
  RecentItem,
  RulePreset,
  RuleWritePolicy,
  SearchResultItem,
  StyleWriteMode,
  ThemePreference,
  ToolReceipt,
  WebSearchMode,
  WorkspaceProject,
  BlockInput,
} from '../../src/types/workspace';
import { BUILT_IN_OUTPUT_STYLES, BUILT_IN_RULE_PRESETS } from '../../src/lib/workspaceRules';
import { isAiAvatarId, normalizeAiAvatarId } from '../../src/lib/aiAvatar';
import {
  applyBlockOperations,
  cloneBlocksWithFreshIds,
  isValidBlockType,
  blocksToMarkdown,
  extractBlockPlainText,
  extractSnippet,
  normalizeSearchText,
  wouldCreateCycle,
} from '../../src/lib/workspaceLogic';
import { VersionCache } from '../cache';
import { createSeedDatabase, type WorkspaceDatabase } from './seed';
import { memorySql, type SqlDriver, type SqlRow } from './sql';
import { BackupUploads, type BackupSource } from './backupUpload';
import {
  MESSAGE_ORDER, SCHEMA_VERSION, bigramTokens, deleteBlock, deleteRun, readBlockDoc, readRunDoc, readToolOperationDoc, dropLarge, ensureSchema, getMeta, hasBigramIndex, importDatabase, migrateLegacyRecords, readAttachmentText, readBlocks,
  readMessageDoc, readRevisionDoc, setMeta, storageState, writeAgent, writeAppliedOp, writeAttachment, writeBlock, writeChange,
  writeCheckpoint, writeMessage, writePage, writeRevision, writeRun, writeSetting, writeThread, writeToolOperation, getLarge, putLarge,
  type AppliedOp, type SettingField,
} from './schema';
import {
  BUILT_IN_AGENTS,
  DEEP_CHAT_AGENT_ID,
  DEEP_READ_AGENT_ID,
  DEFAULT_ADMIN_AGENT_ID,
  LEGACY_BUILT_IN_AGENT_TEXT,
  isYoutubeEnabledForAgent,
  resolveAgentCapabilityProfile,
} from '../ai/agentProfiles';

/** Names of workspace parts, as in the backup format; used for cache dependency versions. */
export type WorkspaceField = keyof WorkspaceDatabase;

const isWebSearchMode = (mode: unknown): mode is WebSearchMode =>
  mode === 'auto' || mode === 'force' || mode === 'deep_research' || mode === 'off';

export class WorkspacePersistenceError extends Error {
  constructor(cause: unknown) { super('保存工作区失败，请重试。', { cause }); }
}

export class PageUnavailableError extends Error {
  constructor() { super('页面不存在或已删除'); }
}

export class RevisionConflictError extends Error {
  currentPage: PageWithBlocks;
  constructor(currentPage: PageWithBlocks) {
    super('页面版本冲突，已被其他操作更新');
    this.name = 'RevisionConflictError';
    this.currentPage = currentPage;
  }
}

/**
 * Field normalizers for restored backups, the trust boundary for imported data. The rest of the store assumes
 * well-typed fields: a project without `updatedAt` used to make every bootstrap fail (the project list sorts by it).
 */
function backupRows(now = new Date().toISOString()) {
  const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
  const iso = (value: unknown, fallback = now) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : fallback);
  const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const ref = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return {
    page: (page: Page): Page => ({
      ...page, title: str(page.title), parentId: ref(page.parentId), icon: ref(page.icon), coverKey: ref(page.coverKey),
      orderKey: num(page.orderKey, 0), favorite: page.favorite === true, revision: Math.max(1, Math.trunc(num(page.revision, 1))),
      deletedAt: typeof page.deletedAt === 'string' ? page.deletedAt : null, createdAt: iso(page.createdAt), updatedAt: iso(page.updatedAt, iso(page.createdAt)),
    }),
    block: (block: Block): Block => ({
      ...block, pageId: str(block.pageId), parentBlockId: ref(block.parentBlockId), orderKey: num(block.orderKey, 0),
      type: isValidBlockType(block.type) ? block.type : 'paragraph', content: str(block.content),
      props: block.props && typeof block.props === 'object' && !Array.isArray(block.props) ? block.props : {}, updatedAt: iso(block.updatedAt),
    }),
    thread: (thread: ChatThread): ChatThread => ({
      ...thread, title: str(thread.title, '新对话'), modelRef: str(thread.modelRef), agentId: str(thread.agentId, DEFAULT_ADMIN_AGENT_ID),
      scope: thread.scope && Array.isArray(thread.scope.pageIds) ? thread.scope : { mode: 'workspace', pageIds: [] },
      pinned: thread.pinned === true, draft: str(thread.draft),
      // Nothing is generating right after a restore.
      state: thread.state === 'error' || thread.state === 'interrupted' ? thread.state : 'idle',
      linkedPageId: ref(thread.linkedPageId), createdAt: iso(thread.createdAt), updatedAt: iso(thread.updatedAt, iso(thread.createdAt)),
    }),
    message: (message: ChatMessage): ChatMessage => ({
      ...message, threadId: str(message.threadId), role: message.role === 'user' || message.role === 'system' ? message.role : 'assistant',
      content: str(message.content), status: message.status === 'streaming' ? 'interrupted' : message.status || 'complete', createdAt: iso(message.createdAt),
    }),
    agent: (agent: PersonalAgent): PersonalAgent => ({
      ...agent, name: str(agent.name, 'AI 助手'), icon: str(agent.icon, '✦'), description: str(agent.description), instructions: str(agent.instructions),
      defaultScope: agent.defaultScope === 'page' ? 'page' : 'workspace', createdAt: iso(agent.createdAt),
    }),
    project: (project: WorkspaceProject): WorkspaceProject => ({
      ...project, name: str(project.name, '项目'), icon: str(project.icon, 'folder'), description: str(project.description), instructions: str(project.instructions),
      knowledgePageIds: Array.isArray(project.knowledgePageIds) ? project.knowledgePageIds.filter((id): id is string => typeof id === 'string') : [],
      defaultParentPageId: ref(project.defaultParentPageId), defaultStyleId: ref(project.defaultStyleId), defaultAgentId: ref(project.defaultAgentId),
      defaultModelRef: ref(project.defaultModelRef), pinned: project.pinned === true, createdAt: iso(project.createdAt), updatedAt: iso(project.updatedAt, iso(project.createdAt)),
    }),
    preset: (preset: RulePreset): RulePreset => ({
      ...preset, name: str(preset.name, '规则'), icon: str(preset.icon, 'file-text'), description: str(preset.description), triggerHint: str(preset.triggerHint),
      promptInstruction: str(preset.promptInstruction), titleTemplate: str(preset.titleTemplate),
      writePolicy: ['chat_only', 'create_new', 'append_target', 'ask_first'].includes(preset.writePolicy) ? preset.writePolicy : 'chat_only',
      projectId: ref(preset.projectId), targetPageId: ref(preset.targetPageId), targetParentPageId: ref(preset.targetParentPageId), updatedAt: iso(preset.updatedAt),
    }),
    style: (style: OutputStyle): OutputStyle => ({
      ...style, name: str(style.name, '风格'), description: str(style.description), instructions: str(style.instructions),
      writeMode: ['inherit', 'read_only', 'create_only', 'auto_write'].includes(style.writeMode) ? style.writeMode : 'read_only',
    }),
    recent: (items: unknown): RecentItem[] => (Array.isArray(items) ? items as RecentItem[] : [])
      .filter((item) => item && (item.kind === 'page' || item.kind === 'thread') && typeof item.targetId === 'string')
      .map((item) => ({ ...item, title: str(item.title), icon: ref(item.icon), lastOpenedAt: iso(item.lastOpenedAt) })),
    revisionOk: (revision: PageRevision) => Boolean(revision) && Array.isArray(revision.blocksSnapshot),
  };
}

/** Objects only, first occurrence per ID. Entries without a usable ID are kept for the callers' explicit ID checks. */
function uniqueRows<T extends { id?: unknown }>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  return (items as T[]).filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.id !== 'string' || !item.id.trim()) return true;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/**
 * Normalizes a JSON backup in place: unique IDs (duplicate page IDs made reads and writes hit different records)
 * and well-typed fields. Settings lists that the backup does not carry stay absent, so the restore keeps the current ones.
 */
export function normalizeBackup(db: WorkspaceDatabase): WorkspaceDatabase {
  const rows = backupRows();
  const record = db as unknown as Record<string, unknown>;
  db.pages = uniqueRows<Page>(record.pages).map(rows.page);
  db.blocks = uniqueRows<Block>(record.blocks).map(rows.block);
  db.threads = uniqueRows<ChatThread>(record.threads).map(rows.thread);
  db.messages = uniqueRows<ChatMessage>(record.messages).map(rows.message);
  db.agents = uniqueRows<PersonalAgent>(record.agents).map(rows.agent);
  db.attachments = uniqueRows<AttachmentRecord>(record.attachments);
  db.revisions = uniqueRows<PageRevision>(record.revisions).filter(rows.revisionOk);
  if (Array.isArray(record.projects)) db.projects = uniqueRows<WorkspaceProject>(record.projects).map(rows.project);
  if (Array.isArray(record.rulePresets)) db.rulePresets = uniqueRows<RulePreset>(record.rulePresets).map(rows.preset);
  if (Array.isArray(record.outputStyles)) db.outputStyles = uniqueRows<OutputStyle>(record.outputStyles).map(rows.style);
  db.recent = rows.recent(record.recent);
  return db;
}

type EventContext = Pick<WorkspaceEvent, 'source' | 'operationId'>;
type Tracked = 'page' | 'thread' | 'agent' | 'attachment';
type AttachmentEntry = { record: AttachmentRecord; position: number; hasText: boolean };

const EMPTY_VAULT: Record<string, string> = {};
const DAY_MS = 86_400_000;
/** Continuous typing folds into one history entry for this long; AI edits and restores never fold. */
const AUTOSAVE_GROUP_MS = 5 * 60_000;
/** History keeps at least the latest checkpoints per page, then one per day for 30 days, then one per month. */
const RECENT_REVISIONS = 40;
/** Change rows are ~60 bytes; 50,000 keep days of heavy editing replayable before a client needs a full bootstrap. */
const RETAINED_EVENTS = 50_000;
const DEFAULT_USER_SUMMARY = '编辑页面内容';
/** A device that has not used its session for this long signs in again. */
const SESSION_IDLE_MS = 180 * DAY_MS;
const sessionHash = (token: string) => crypto.createHash('sha256').update('mynotion-session-v2:' + token).digest('hex');

/** Every SQL failure surfaces as a persistence error; domain errors thrown by store logic pass through unchanged. */
function guarded(sql: SqlDriver): SqlDriver {
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (error) { throw error instanceof WorkspacePersistenceError ? error : new WorkspacePersistenceError(error); }
  };
  return {
    all: (query, ...bindings) => wrap(() => sql.all(query, ...bindings)),
    run: (query, ...bindings) => wrap(() => sql.run(query, ...bindings)),
    transaction<T>(fn: () => T): T {
      let completed = false;
      try {
        return sql.transaction(() => { const result = fn(); completed = true; return result; });
      } catch (error) {
        // A failure after fn returned is the commit itself.
        if (completed && !(error instanceof WorkspacePersistenceError)) throw new WorkspacePersistenceError(error);
        throw error;
      }
    },
  };
}

/**
 * Positions for blocks in their new order. Blocks on the longest already-increasing run keep their stored
 * position; only inserted or moved blocks get new ones, so one Enter key writes one row instead of the page.
 */
export function planPositions(previous: ReadonlyMap<string, number>, order: readonly string[]): number[] {
  const n = order.length;
  const prior = order.map((id) => previous.get(id));
  const tails: number[] = [];
  const tailIndex: number[] = [];
  const parent = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const p = prior[i];
    if (p === undefined) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < p) lo = mid + 1; else hi = mid; }
    tails[lo] = p;
    tailIndex[lo] = i;
    parent[i] = lo > 0 ? tailIndex[lo - 1] : -1;
  }
  const keep = new Array<boolean>(n).fill(false);
  for (let i = tails.length ? tailIndex[tails.length - 1] : -1; i >= 0; i = parent[i]) keep[i] = true;
  const positions = new Array<number>(n);
  for (let i = 0; i < n;) {
    if (keep[i]) { positions[i] = prior[i]!; i++; continue; }
    let end = i;
    while (end < n && !keep[end]) end++;
    const count = end - i;
    const lo = i > 0 ? positions[i - 1] : null;
    const hi = end < n ? prior[end]! : null;
    for (let j = 0; j < count; j++) {
      positions[i + j] = lo === null && hi === null ? (j + 1) * 1024
        : lo === null ? hi! - 1024 * (count - j)
          : hi === null ? lo + 1024 * (j + 1)
            : lo + ((hi - lo) * (j + 1)) / (count + 1);
    }
    i = end;
  }
  for (let i = 1; i < n; i++) {
    // Midpoints eventually run out of precision; renumbering the page is rare and always correct.
    if (!(positions[i] > positions[i - 1]) || !Number.isFinite(positions[i])) return order.map((_, index) => (index + 1) * 1024);
  }
  return positions;
}

const sameContent = (a: Block, b: Block) => a.type === b.type && a.content === b.content && a.parentBlockId === b.parentBlockId
  && JSON.stringify(a.props) === JSON.stringify(b.props);

export class WorkspaceStore {
  readonly backupUploads: BackupUploads;
  private readonly sql: SqlDriver;
  private readonly fts: boolean;
  private depth = 0;
  private eventContext: EventContext = { source: 'user' };
  // Small, hot metadata stays in memory (write-through). Blocks, history, messages and text are read per request.
  private pages: Map<string, Page> | null = null;
  private threads: Map<string, ChatThread> | null = null;
  private agents: PersonalAgent[] | null = null;
  private attachments: Map<string, AttachmentEntry> | null = null;
  private runs: AiRunSnapshot[] | null = null;
  private settings: Map<string, unknown> | null = null;
  private cursor: number | null = null;
  private titleIndex = new Map<string, { title: string; normalized: string }>();
  // Per-transaction bookkeeping.
  private touched = new Map<string, { kind: Tracked; id: string; before: string | null }>();
  private touchedSettings = new Set<string>();
  private searchResults = new VersionCache<{ titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] }>(32);
  private fieldVersions = new Map<WorkspaceField, number>();

  /** Dependency versions for in-memory caches built from store reads. Bumped on every write and on rollback. */
  cacheVersion(...fields: WorkspaceField[]): string {
    return fields.map((field) => this.fieldVersions.get(field) ?? 0).join(':');
  }

  constructor(sql: SqlDriver | null = null) {
    this.sql = guarded(sql ?? memorySql());
    this.fts = ensureSchema(this.sql);
    this.backupUploads = new BackupUploads(this.sql);
    this.sql.run('CREATE TABLE IF NOT EXISTS external_cache(key TEXT PRIMARY KEY, expires INTEGER NOT NULL, doc TEXT NOT NULL)');
    const state = storageState(this.sql);
    if (state === 'legacy') migrateLegacyRecords(this.sql);
    if (state === 'empty') {
      this.sql.transaction(() => {
        importDatabase(this.sql, createSeedDatabase());
        setMeta(this.sql, 'schema_version', String(SCHEMA_VERSION));
      });
    } else if (Number(getMeta(this.sql, 'schema_version') ?? 0) < SCHEMA_VERSION) {
      setMeta(this.sql, 'schema_version', String(SCHEMA_VERSION));
    }
    this.sql.transaction(() => { this.ensureBuiltInAgents(); this.ensureBuiltInStyles(); });
  }

  /**
   * Projects and threads store the permission styles' IDs (style-read-only / style-create-only). Workspaces whose
   * style list was saved before those built-ins existed get them added; stored styles are left as they are.
   */
  private ensureBuiltInStyles(): void {
    const settings = this.settingMap();
    if (!settings.has('outputStyles')) return; // Reads fall back to the full built-in list.
    const stored = settings.get('outputStyles');
    const styles = Array.isArray(stored) ? stored as OutputStyle[] : [];
    const missing = BUILT_IN_OUTPUT_STYLES.filter((builtIn) => !styles.some((style) => style?.id === builtIn.id));
    if (!missing.length && Array.isArray(stored)) return;
    const next = [...styles, ...missing.map((style) => ({ ...style }))];
    writeSetting(this.sql, 'outputStyles', next);
    settings.set('outputStyles', next);
    this.bump('outputStyles');
  }

  private ensureBuiltInAgents(): boolean {
    const agents = this.agentList().map((agent) => ({ ...agent }));
    let changed = false;
    const defaultBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
    const deepChatBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;
    for (const agent of agents) {
      const resolved = resolveAgentCapabilityProfile(agent);
      if (agent.capabilityProfile !== resolved) {
        agent.capabilityProfile = resolved;
        changed = true;
      }
      // Upgrade built-in records that still carry an earlier built-in name/description; user edits are kept.
      const legacy = LEGACY_BUILT_IN_AGENT_TEXT[agent.id];
      const builtIn = BUILT_IN_AGENTS.find((item) => item.id === agent.id);
      if (legacy && builtIn && legacy.names.includes(agent.name) && legacy.descriptions.includes((agent.description ?? '').trim())) {
        agent.name = builtIn.name;
        agent.description = builtIn.description;
        if (legacy.icons.includes(agent.icon)) agent.icon = builtIn.icon;
        if (agent.instructions === '按用户指令整理、查找和编辑工作区。') agent.instructions = builtIn.instructions;
        changed = true;
      }
    }
    if (!agents.some((a) => a.id === DEFAULT_ADMIN_AGENT_ID)) {
      agents.unshift({ ...defaultBuiltIn });
      changed = true;
    }
    if (!agents.some((a) => a.id === DEEP_CHAT_AGENT_ID || a.capabilityProfile === 'dialogue_notes')) {
      const defaultIdx = agents.findIndex((a) => a.id === DEFAULT_ADMIN_AGENT_ID);
      agents.splice(defaultIdx >= 0 ? defaultIdx + 1 : 0, 0, { ...deepChatBuiltIn });
      changed = true;
    }
    const deepReadBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEEP_READ_AGENT_ID);
    if (deepReadBuiltIn && !agents.some((a) => a.id === DEEP_READ_AGENT_ID || isYoutubeEnabledForAgent(a))) {
      const chatIdx = agents.findIndex((a) => a.id === DEEP_CHAT_AGENT_ID);
      agents.splice(chatIdx >= 0 ? chatIdx + 1 : agents.length, 0, { ...deepReadBuiltIn });
      changed = true;
    }
    if (changed) this.saveAgents(agents, false);
    return changed;
  }

  // ---------------------------------------------------------------------------------------------
  // Transactions, caches and change events
  // ---------------------------------------------------------------------------------------------

  /** Runs fn as one transaction: every write and its change events commit together or not at all. */
  atomic<T>(fn: () => T, context: EventContext = this.eventContext): T {
    if (this.depth) return fn();
    this.depth = 1;
    this.eventContext = context;
    try {
      return this.sql.transaction(() => {
        const result = fn();
        this.flushChanges();
        return result;
      });
    } catch (error) {
      // The transaction rolled back. In-memory caches may already reflect part of it (some paths update a cache before
      // their first write), so rebuild them from storage; domain errors thrown before any change pay only a reload.
      this.dropCaches();
      throw error;
    } finally {
      this.depth = 0;
      this.eventContext = { source: 'user' };
      this.touched.clear();
      this.touchedSettings.clear();
    }
  }

  private dropCaches(): void {
    this.pages = this.threads = this.attachments = this.settings = null;
    this.agents = this.runs = null;
    this.cursor = null;
    this.titleIndex.clear();
    for (const field of ['pages', 'blocks', 'revisions', 'threads', 'messages', 'agents', 'attachments', 'recent', 'theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar',
      'providerVault', 'pendingBlobDeletes', 'aiTelemetry', 'globalRules', 'projects', 'rulePresets', 'outputStyles', 'webSearchConfig', 'webSearchUsage', 'aiRuns', 'toolOperations', 'appliedOps', 'workspaceEvents', 'eventCursor'] as WorkspaceField[]) this.bump(field);
  }

  private bump(field: WorkspaceField): void {
    this.fieldVersions.set(field, (this.fieldVersions.get(field) ?? 0) + 1);
  }

  private track(kind: Tracked, id: string, current: unknown): void {
    const key = kind + ':' + id;
    if (!this.touched.has(key)) this.touched.set(key, { kind, id, before: current === undefined || current === null ? null : this.trackedJson(kind, current) });
  }

  private trackedJson(kind: Tracked, value: unknown): string {
    if (kind === 'attachment') {
      const { id, parseStatus, parseError } = value as AttachmentRecord;
      return JSON.stringify({ id, parseStatus, parseError });
    }
    return JSON.stringify(value);
  }

  private currentTracked(kind: Tracked, id: string): unknown {
    if (kind === 'page') return this.pageMap().get(id);
    if (kind === 'thread') return this.threadMap().get(id);
    if (kind === 'agent') return this.agentList().find((agent) => agent.id === id);
    return this.attachmentMap().get(id)?.record;
  }

  private flushChanges(): void {
    const changes: Pick<WorkspaceEvent, 'type' | 'entityId'>[] = [];
    for (const kind of ['page', 'thread', 'agent', 'attachment'] as Tracked[]) {
      for (const item of this.touched.values()) {
        if (item.kind !== kind) continue;
        const current = this.currentTracked(kind, item.id);
        const after = current === undefined ? null : this.trackedJson(kind, current);
        if (after === item.before) continue;
        if (kind === 'page') {
          const page = current as Page | undefined;
          const prior = item.before ? JSON.parse(item.before) as Page : null;
          changes.push({ entityId: item.id, type: !page ? 'page.deleted' : !prior ? 'page.created' : page.deletedAt && !prior.deletedAt ? 'page.trashed'
            : !page.deletedAt && prior.deletedAt ? 'page.restored' : page.parentId !== prior.parentId ? 'page.moved' : 'page.updated' } as WorkspaceEvent);
        } else if (kind === 'thread') changes.push({ entityId: item.id, type: current ? 'thread.updated' : 'thread.deleted' } as WorkspaceEvent);
        else if (kind === 'agent') changes.push({ entityId: item.id, type: current ? 'agent.updated' : 'agent.deleted' } as WorkspaceEvent);
        else changes.push({ entityId: item.id, type: 'attachment.updated' } as WorkspaceEvent);
      }
    }
    if (['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'globalRules', 'projects', 'rulePresets', 'outputStyles'].some((field) => this.touchedSettings.has(field))) {
      changes.push({ type: 'settings.updated', entityId: 'workspace' } as WorkspaceEvent);
    }
    if (this.touchedSettings.has('recent')) changes.push({ type: 'recent.updated', entityId: 'workspace' } as WorkspaceEvent);
    if (!changes.length) return;
    let cursor = this.eventCursor();
    for (const change of changes) writeChange(this.sql, { ...change, ...this.eventContext, seq: ++cursor });
    if (Math.floor(cursor / 250) !== Math.floor((cursor - changes.length) / 250)) {
      this.sql.run('DELETE FROM changes WHERE seq <= ?', cursor - RETAINED_EVENTS);
    }
    this.cursor = cursor;
    this.bump('workspaceEvents');
    this.bump('eventCursor');
  }

  /** The latest change sequence number; clients poll `eventsSince(cursor)`. */
  eventCursor(): number {
    if (this.cursor === null) this.cursor = Number(this.sql.all('SELECT MAX(seq) AS n FROM changes')[0]?.n ?? 0);
    return this.cursor;
  }

  workspaceEpoch(): string { return getMeta(this.sql, 'workspace_epoch') ?? '0'; }

  getExternalCache<T>(key: string): T | undefined {
    const row = this.sql.all('SELECT doc FROM external_cache WHERE key=? AND expires>?', key, Date.now())[0];
    return row ? JSON.parse(getLarge(this.sql, 'external_cache:' + key, String(row.doc))) as T : undefined;
  }

  setExternalCache(key: string, value: unknown, ttlMs: number): void {
    const text = JSON.stringify(value);
    if (text.length > 2_000_000) return; // Oversized public transcripts remain in the bounded memory cache.
    this.atomic(() => {
      const doc = putLarge(this.sql, 'external_cache:' + key, text);
      this.sql.run('INSERT INTO external_cache(key,expires,doc) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires,doc=excluded.doc', key, Date.now() + ttlMs, doc);
      for (const row of this.sql.all('SELECT key FROM external_cache ORDER BY expires DESC LIMIT -1 OFFSET 128')) {
        this.sql.run('DELETE FROM external_cache WHERE key=?', row.key);
        dropLarge(this.sql, 'external_cache:' + row.key);
      }
    });
  }

  recordCloudRecovery(bookmark: string, reason: string): void {
    const previous = JSON.parse(getMeta(this.sql, 'cloud_recovery_bookmarks') ?? '[]') as { at: string; bookmark: string; reason: string }[];
    setMeta(this.sql, 'cloud_recovery_bookmarks', JSON.stringify([...previous, { at: new Date().toISOString(), bookmark, reason }].slice(-60)));
  }

  needsDailyRecovery(): boolean {
    const records = JSON.parse(getMeta(this.sql, 'cloud_recovery_bookmarks') ?? '[]') as { at: string }[];
    return !records.some((r) => r.at.slice(0, 10) === new Date().toISOString().slice(0, 10));
  }

  eventsSince(after: number): { cursor: number; reset: boolean; events: WorkspaceEvent[]; workspaceEpoch: string } {
    const cursor = this.eventCursor();
    const oldest = Number(this.sql.all('SELECT MIN(seq) AS n FROM changes')[0]?.n ?? cursor + 1);
    const reset = after > cursor || after < oldest - 1;
    if (reset || after === cursor) return { cursor, reset, events: [], workspaceEpoch: this.workspaceEpoch() };
    // Events carry current state, so only the last change per entity (and source) matters to a client catching up.
    // A device that was away for days gets one event per changed entity instead of one per keystroke burst.
    const latest = new Map<string, SqlRow>();
    for (const row of this.sql.all("SELECT seq, type, entity_id, source, operation_id FROM changes WHERE seq > ? AND type <> 'marker' ORDER BY seq", after)) {
      const key = String(row.type).split('.')[0] + ':' + row.entity_id + ':' + row.source;
      latest.delete(key);
      latest.set(key, row);
    }
    const events: WorkspaceEvent[] = [];
    for (const row of latest.values()) {
      const event = this.hydrateEvent(row);
      if (event) events.push(event);
    }
    return { cursor, reset, events, workspaceEpoch: this.workspaceEpoch() };
  }

  /** Change rows carry no payload; events describe the entity's current state (clients apply state, not deltas). */
  private hydrateEvent(row: SqlRow): WorkspaceEvent | null {
    const base = { seq: Number(row.seq), entityId: String(row.entity_id), source: String(row.source) as WorkspaceEvent['source'],
      ...(row.operation_id === null || row.operation_id === undefined ? {} : { operationId: String(row.operation_id) }) };
    const type = String(row.type);
    if (type.startsWith('page.') && type !== 'page.deleted') {
      const page = this.pageMap().get(base.entityId);
      return page ? { ...base, type, revision: page.revision, page: { ...page } } as WorkspaceEvent : { ...base, type: 'page.deleted' };
    }
    if (type === 'thread.updated') {
      const thread = this.threadMap().get(base.entityId);
      return thread ? { ...base, type, thread: { ...thread } } : { ...base, type: 'thread.deleted' };
    }
    if (type === 'agent.updated') {
      const agent = this.agentList().find((item) => item.id === base.entityId);
      return agent ? { ...base, type, agent: { ...agent } } : { ...base, type: 'agent.deleted' };
    }
    if (type === 'settings.updated') {
      return { ...base, type, settings: { theme: this.getTheme(), defaultModelRef: this.getDefaultModelRef(), fastModelRef: this.getFastModelRef(), aiAvatar: this.getAiAvatar(), globalRules: this.getGlobalRules(), projects: this.listProjects(), rulePresets: this.listRulePresets(), outputStyles: this.listOutputStyles() } };
    }
    if (type === 'recent.updated') return { ...base, type, recent: this.getRecent() };
    if (type === 'page.deleted' || type === 'thread.deleted' || type === 'agent.deleted' || type === 'attachment.updated') return { ...base, type };
    return null;
  }

  private pageMap(): Map<string, Page> {
    if (!this.pages) {
      const map = new Map<string, Page>();
      for (const row of this.sql.all('SELECT doc FROM pages')) { const page = JSON.parse(String(row.doc)) as Page; map.set(page.id, page); }
      this.pages = map;
    }
    return this.pages;
  }

  private savePage(page: Page): void {
    const map = this.pageMap();
    this.track('page', page.id, map.get(page.id));
    writePage(this.sql, page);
    map.set(page.id, page);
    this.bump('pages');
  }

  private threadMap(): Map<string, ChatThread> {
    if (!this.threads) {
      const map = new Map<string, ChatThread>();
      for (const row of this.sql.all('SELECT doc FROM threads')) { const thread = JSON.parse(String(row.doc)) as ChatThread; map.set(thread.id, thread); }
      this.threads = map;
    }
    return this.threads;
  }

  private saveThread(thread: ChatThread): void {
    const map = this.threadMap();
    const { contextCheckpoint: _checkpoint, ...stored } = thread;
    this.track('thread', thread.id, map.get(thread.id));
    writeThread(this.sql, thread);
    map.set(thread.id, stored);
    this.bump('threads');
  }

  private checkpointOf(threadId: string): ChatThread['contextCheckpoint'] | undefined {
    const row = this.sql.all('SELECT doc FROM thread_checkpoints WHERE thread_id=?', threadId)[0];
    return row ? JSON.parse(String(row.doc)) : undefined;
  }

  private agentList(): PersonalAgent[] {
    if (!this.agents) this.agents = this.sql.all('SELECT doc FROM agents ORDER BY position').map((row) => JSON.parse(String(row.doc)) as PersonalAgent);
    return this.agents;
  }

  private saveAgents(next: PersonalAgent[], tracked = true): void {
    const previous = this.agentList();
    const ids = new Set(next.map((agent) => agent.id));
    if (tracked) for (const agent of [...previous, ...next]) this.track('agent', agent.id, previous.find((item) => item.id === agent.id));
    for (const agent of previous) if (!ids.has(agent.id)) this.sql.run('DELETE FROM agents WHERE id=?', agent.id);
    next.forEach((agent, index) => writeAgent(this.sql, agent, index));
    this.agents = next;
    this.bump('agents');
  }

  private attachmentMap(): Map<string, AttachmentEntry> {
    if (!this.attachments) {
      const withText = new Set(this.sql.all('SELECT id FROM attachment_text').map((row) => String(row.id)));
      const map = new Map<string, AttachmentEntry>();
      for (const row of this.sql.all('SELECT id, position, doc FROM attachments ORDER BY position')) {
        const record = JSON.parse(String(row.doc)) as AttachmentRecord;
        map.set(record.id, { record, position: Number(row.position), hasText: withText.has(record.id) });
      }
      this.attachments = map;
    }
    return this.attachments;
  }

  private settingMap(): Map<string, unknown> {
    if (!this.settings) {
      this.settings = new Map(this.sql.all('SELECT key, value FROM settings').map((row) => [String(row.key), JSON.parse(String(row.value))]));
    }
    return this.settings;
  }

  private setting<T>(field: SettingField, fallback: T): T {
    const map = this.settingMap();
    return map.has(field) ? map.get(field) as T : fallback;
  }

  private saveSetting(field: SettingField, value: unknown): void {
    writeSetting(this.sql, field, value);
    if (value === undefined) this.settingMap().delete(field);
    else this.settingMap().set(field, value);
    this.touchedSettings.add(field);
    this.bump(field);
  }

  private runList(): AiRunSnapshot[] {
    if (!this.runs) this.runs = this.sql.all('SELECT run_id, doc FROM ai_runs ORDER BY run_id').map((row) => readRunDoc(this.sql, row));
    return this.runs;
  }

  private nextId(prefix: string): string {
    return prefix + '-' + crypto.randomUUID();
  }

  // ---- Backup restore ----

  replaceDatabase(db: WorkspaceDatabase, preserveThreadId?: string): void {
    if (!db || !Array.isArray(db.pages) || !Array.isArray(db.blocks)) throw new Error('备份数据格式无效');
    const seed = createSeedDatabase();
    const cloned = normalizeBackup(structuredClone(db));
    const arrayField = <T>(val: T[] | undefined): T[] => (Array.isArray(val) ? val : []);
    const pages = arrayField(cloned.pages);
    const blocks = arrayField(cloned.blocks);
    const revisions = arrayField(cloned.revisions);
    let threads = arrayField(cloned.threads);
    let messages = arrayField(cloned.messages);
    const agents = arrayField(cloned.agents);
    const attachments = arrayField(cloned.attachments);
    const recent = arrayField(cloned.recent);

    const assertNonEmptyIds = (items: Array<{ id?: unknown }>, label: string) => {
      for (const item of items) {
        if (!item || typeof item.id !== 'string' || !item.id.trim()) throw new Error(`备份包含无效的 ${label} ID`);
      }
    };
    assertNonEmptyIds(pages, 'page');
    assertNonEmptyIds(blocks, 'block');
    assertNonEmptyIds(revisions, 'revision');
    assertNonEmptyIds(threads, 'thread');
    assertNonEmptyIds(messages, 'message');
    assertNonEmptyIds(agents, 'agent');
    assertNonEmptyIds(attachments, 'attachment');

    this.atomic(() => {
      // Existing clients also understand monotone page revisions. A restored cloud timeline must supersede their caches.
      for (const page of pages) {
        const previous = this.pageMap().get(page.id);
        if (previous) { page.revision = Math.max(previous.revision, page.revision) + 1; }
      }
      const previousAttachments = this.listAttachments();
      const keptBlobPaths = new Set(attachments.map((a) => a.storagePath));
      const orphanedBlobs = previousAttachments.map((a) => a.storagePath).filter((path) => path && !keptBlobPaths.has(path));
      const pendingBlobDeletes = [...new Set([...this.pendingBlobDeletes(), ...orphanedBlobs])];

      let aiRuns: AiRunSnapshot[] = [];
      if (preserveThreadId) {
        const kept = this.getThread(preserveThreadId);
        if (kept) {
          const { messages: keptMessages, ...keptThread } = kept;
          threads = [keptThread, ...threads.filter((t) => t.id !== preserveThreadId)];
          messages = [...messages.filter((m) => m.threadId !== preserveThreadId), ...keptMessages];
          aiRuns = this.runList().filter((r) => r.threadId === preserveThreadId);
        }
      }

      // Record the before-state of everything visible to clients, so the change log describes the restore.
      for (const page of this.pageMap().values()) this.track('page', page.id, page);
      for (const page of pages) this.track('page', page.id, this.pageMap().get(page.id));
      for (const thread of this.threadMap().values()) this.track('thread', thread.id, thread);
      for (const thread of threads) this.track('thread', thread.id, this.threadMap().get(thread.id));
      for (const agent of this.agentList()) this.track('agent', agent.id, agent);
      for (const agent of agents) this.track('agent', agent.id, this.agentList().find((item) => item.id === agent.id));
      for (const { record } of this.attachmentMap().values()) this.track('attachment', record.id, record);
      for (const record of attachments) this.track('attachment', record.id, this.attachmentMap().get(record.id)?.record);

      importDatabase(this.sql, {
        ...seed,
        theme: cloned.theme === 'light' || cloned.theme === 'dark' || cloned.theme === 'system' ? cloned.theme : this.getTheme(),
        defaultModelRef: typeof cloned.defaultModelRef === 'string' ? cloned.defaultModelRef : this.getDefaultModelRef(),
        fastModelRef: typeof cloned.fastModelRef === 'string' ? cloned.fastModelRef : this.getFastModelRef(),
        aiAvatar: isAiAvatarId(cloned.aiAvatar) ? cloned.aiAvatar : this.getAiAvatar(),
        globalRules: typeof cloned.globalRules === 'string' ? cloned.globalRules.slice(0, 16_000) : this.getGlobalRules(),
        projects: Array.isArray(cloned.projects) ? cloned.projects : this.listProjects(),
        rulePresets: Array.isArray(cloned.rulePresets) ? cloned.rulePresets : this.listRulePresets(),
        outputStyles: Array.isArray(cloned.outputStyles) ? cloned.outputStyles : this.listOutputStyles(),
        pages, blocks, revisions, threads, messages, agents, attachments, recent, aiRuns,
        appliedOps: {},
        toolOperations: {},
        providerVault: this.getProviderVault() === EMPTY_VAULT ? undefined : this.getProviderVault(),
        // Search settings and usage belong to this deployment (like the key vault), not to the restored notes.
        webSearchConfig: this.getWebSearchConfig(), webSearchUsage: this.getWebSearchUsage(),
        pendingBlobDeletes,
      });
      this.pages = this.threads = this.attachments = this.settings = null;
      this.agents = this.runs = null;
      this.titleIndex.clear();
      for (const field of ['pages', 'blocks', 'revisions', 'threads', 'messages', 'agents', 'attachments', 'aiRuns', 'toolOperations', 'appliedOps'] as WorkspaceField[]) this.bump(field);
      for (const field of ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'recent', 'pendingBlobDeletes'] as SettingField[]) { this.touchedSettings.add(field); this.bump(field); }
      this.ensureBuiltInAgents();
      this.ensureBuiltInStyles();
      setMeta(this.sql, 'workspace_epoch', crypto.randomUUID());
    });
  }

  // ---- Theme & Settings ----

  /** Commit a durably staged archive without materializing its blocks, messages, history or blobs in memory. */
  replaceDatabaseFromBackup(source: BackupSource): void {
    // Staging already rejected rows without an ID and duplicate IDs; fields still need the same checks as a JSON restore.
    const normalize = backupRows();
    const settingList = <T>(field: 'projects' | 'rulePresets' | 'outputStyles', row: (item: T) => T): T[] | undefined => {
      const value = source.value<unknown>(field);
      return Array.isArray(value) ? uniqueRows<T & { id?: unknown }>(value).map(row) : undefined;
    };
    const pages = [...source.rows<Page>('pages')].map(normalize.page);
    const threads = [...source.rows<ChatThread>('threads')].map(normalize.thread);
    const agents = [...source.rows<PersonalAgent>('agents')].map(normalize.agent);
    const recent = normalize.recent([...source.rows<RecentItem>('recent')]);
    const projects = settingList<WorkspaceProject>('projects', normalize.project);
    const rulePresets = settingList<RulePreset>('rulePresets', normalize.preset);
    const outputStyles = settingList<OutputStyle>('outputStyles', normalize.style);
    this.atomic(() => {
      const beforePages = this.pageMap();
      const beforeThreads = this.threadMap();
      for (const p of beforePages.values()) this.track('page', p.id, p);
      for (const p of pages) {
        this.track('page', p.id, beforePages.get(p.id));
        const previous = beforePages.get(p.id);
        if (previous) { p.revision = Math.max(previous.revision, p.revision) + 1; }
      }
      for (const t of beforeThreads.values()) this.track('thread', t.id, t);
      for (const t of threads) this.track('thread', t.id, beforeThreads.get(t.id));
      for (const a of this.agentList()) this.track('agent', a.id, a);
      for (const a of agents) this.track('agent', a.id, this.agentList().find((v) => v.id === a.id));
      const oldAttachments = this.listAttachments();
      const pendingDeletes = this.pendingBlobDeletes();
      for (const a of oldAttachments) this.track('attachment', a.id, a);
      const vault = this.getProviderVault();
      const theme = source.value<ThemePreference>('theme');
      importDatabase(this.sql, {
        ...createSeedDatabase(), pages, blocks: [], revisions: [], threads, messages: [], agents, attachments: [], recent,
        theme: ['light', 'dark', 'system'].includes(theme!) ? theme! : this.getTheme(),
        defaultModelRef: source.value<string>('defaultModelRef') ?? this.getDefaultModelRef(),
        fastModelRef: source.value<string>('fastModelRef') ?? this.getFastModelRef(),
        aiAvatar: normalizeAiAvatarId(source.value<string>('aiAvatar')),
        globalRules: (() => { const rules = source.value<unknown>('globalRules'); return typeof rules === 'string' ? rules.slice(0, 16_000) : this.getGlobalRules(); })(),
        projects: projects ?? this.listProjects(),
        rulePresets: rulePresets ?? this.listRulePresets(),
        outputStyles: outputStyles ?? this.listOutputStyles(),
        providerVault: vault === EMPTY_VAULT ? undefined : vault,
        webSearchConfig: this.getWebSearchConfig(), webSearchUsage: this.getWebSearchUsage(),
        appliedOps: {},
      });
      for (const block of source.rows<Block>('blocks')) {
        if (!isValidBlockType(block.type) || typeof block.content !== 'string' || !block.props || !Number.isFinite(block.orderKey)) throw new Error('备份包含无效内容块');
        writeBlock(this.sql, block, block.orderKey);
      }
      for (const rev of source.rows<PageRevision>('revisions')) if (normalize.revisionOk(rev)) writeRevision(this.sql, rev);
      for (const msg of source.rows<ChatMessage>('messages')) writeMessage(this.sql, normalize.message(msg));
      const keptPaths = new Set<string>();
      let position = 0;
      for (const attachment of source.rows<AttachmentRecord>('attachments')) {
        this.track('attachment', attachment.id, oldAttachments.find((a) => a.id === attachment.id));
        writeAttachment(this.sql, attachment, position++);
        keptPaths.add(attachment.storagePath);
      }
      if (this.sql.all('SELECT 1 FROM blocks b LEFT JOIN pages p ON p.id=b.page_id WHERE p.id IS NULL LIMIT 1').length
        || this.sql.all('SELECT 1 FROM messages m LEFT JOIN threads t ON t.id=m.thread_id WHERE t.id IS NULL LIMIT 1').length) throw new Error('备份包含失去所属页面或对话的记录');
      const pageIds = new Set(pages.map((p) => p.id));
      const parents = new Map(pages.map((p) => [p.id, p.parentId]));
      const checked = new Set<string>();
      for (const page of pages) {
        const chain = new Set<string>();
        for (let id: string | null = page.id; id && !checked.has(id); id = parents.get(id) ?? null) {
          if (chain.has(id) || !pageIds.has(id)) throw new Error('备份的页面层级不完整或存在循环');
          chain.add(id);
        }
        for (const id of chain) checked.add(id);
        const { blocks } = readBlocks(this.sql, page.id);
        this.validateBlocks(blocks, page.id, new Set(blocks.map((b) => b.id)));
      }
      this.dropCaches();
      this.saveSetting('pendingBlobDeletes', [...new Set([...pendingDeletes, ...oldAttachments.map((a) => a.storagePath)])].filter((p) => !keptPaths.has(p)));
      for (const field of ['theme', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'recent'] as SettingField[]) this.touchedSettings.add(field);
      this.ensureBuiltInAgents();
      this.ensureBuiltInStyles();
      setMeta(this.sql, 'workspace_epoch', crypto.randomUUID());
    });
  }

  getTheme(): ThemePreference {
    return this.setting<ThemePreference>('theme', 'system');
  }

  setTheme(theme: ThemePreference): ThemePreference {
    this.atomic(() => this.saveSetting('theme', theme));
    return theme;
  }

  getGlobalRules(): string {
    return this.setting('globalRules', '');
  }

  setGlobalRules(rules: string): string {
    const normalized = rules.slice(0, 16_000);
    this.atomic(() => this.saveSetting('globalRules', normalized));
    return normalized;
  }

  getDefaultModelRef(): string {
    return this.setting('defaultModelRef', '');
  }

  setDefaultModelRef(modelRef: string): string {
    this.atomic(() => this.saveSetting('defaultModelRef', modelRef));
    return modelRef;
  }

  /** Optional faster model used for inline AI editing; empty = use default model. */
  getFastModelRef(): string {
    return this.setting('fastModelRef', '') || '';
  }

  setFastModelRef(modelRef: string): string {
    this.atomic(() => this.saveSetting('fastModelRef', modelRef));
    return modelRef;
  }

  getAiAvatar(): AiAvatarId {
    return normalizeAiAvatarId(this.setting<AiAvatarId | undefined>('aiAvatar', undefined));
  }

  setAiAvatar(avatar: AiAvatarId): AiAvatarId {
    const normalized = normalizeAiAvatarId(avatar);
    this.atomic(() => this.saveSetting('aiAvatar', normalized));
    return normalized;
  }

  // ---- Recent Tracking ----

  touchRecent(kind: 'page' | 'thread', targetId: string): RecentItem[] {
    let title = '';
    let icon: string | null = null;
    if (kind === 'page') {
      const p = this.pageMap().get(targetId);
      if (!p || p.deletedAt) return this.getRecent();
      title = p.title || '无标题';
      icon = p.icon;
    } else {
      const t = this.threadMap().get(targetId);
      if (!t) return this.getRecent();
      title = t.title || '新对话';
    }
    const now = new Date().toISOString();
    const recent = this.setting<RecentItem[]>('recent', []);
    this.atomic(() => this.saveSetting('recent', [
      { kind, targetId, title, icon, lastOpenedAt: now },
      ...recent.filter((r) => !(r.kind === kind && r.targetId === targetId)),
    ].slice(0, 20)));
    return this.getRecent();
  }

  getRecent(): RecentItem[] {
    const pages = this.pageMap();
    const threads = this.threadMap();
    const out: RecentItem[] = [];
    for (const r of this.setting<RecentItem[]>('recent', [])) {
      if (r.kind === 'page') {
        const p = pages.get(r.targetId);
        if (p && !p.deletedAt) out.push({ ...r, title: p.title || '无标题', icon: p.icon });
      } else {
        const t = threads.get(r.targetId);
        if (t) out.push({ ...r, title: t.title || '新对话', icon: null });
      }
    }
    return out.sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }

  private removeRecent(match: (item: RecentItem) => boolean): void {
    const recent = this.setting<RecentItem[]>('recent', []);
    const kept = recent.filter((item) => !match(item));
    if (kept.length !== recent.length) this.saveSetting('recent', kept);
  }

  // ---- Pages ----

  listActivePages(): Page[] {
    return [...this.pageMap().values()]
      .filter((p) => !p.deletedAt)
      .sort((a, b) => a.orderKey - b.orderKey || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  listTrashedPages(): Page[] {
    return [...this.pageMap().values()]
      .filter((p) => !!p.deletedAt)
      .sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '') || a.id.localeCompare(b.id));
  }

  getPage(pageId: string): PageWithBlocks | null {
    const pages = this.pageMap();
    const page = pages.get(pageId);
    if (!page) return null;
    const { blocks } = readBlocks(this.sql, pageId);
    const children = [...pages.values()].filter((p) => p.parentId === pageId && !p.deletedAt).sort((a, b) => a.orderKey - b.orderKey || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const backlinks: { pageId: string; title: string; icon: string | null }[] = [];
    for (const row of this.sql.all('SELECT DISTINCT source_page_id FROM links WHERE target_page_id=? ORDER BY source_page_id', pageId)) {
      const linked = pages.get(String(row.source_page_id));
      if (linked && !linked.deletedAt && linked.id !== pageId) backlinks.push({ pageId: linked.id, title: linked.title, icon: linked.icon });
    }
    return { ...page, blocks, children, backlinks };
  }

  /** Metadata lookup without constructing blocks, children or backlinks. */
  getPageMeta(pageId: string): Page | null {
    return this.pageMap().get(pageId) ?? null;
  }

  private activePage(pageId: string): Page {
    const page = this.pageMap().get(pageId);
    if (!page || page.deletedAt) throw new PageUnavailableError();
    return page;
  }

  createPage(input: {
    parentId?: string | null;
    title?: string;
    icon?: string | null;
    coverKey?: string | null;
    blocks?: (Omit<Block, 'id' | 'pageId' | 'orderKey' | 'updatedAt'> & { id?: string })[];
    opId?: string;
    actor?: 'user' | 'ai';
  }): PageWithBlocks {
    if (!this.depth) return this.atomic(() => this.createPage(input), { source: input.actor || 'user', operationId: input.opId });
    if (input.opId) {
      const existingOp = this.appliedOp(input.opId);
      const existing = existingOp && this.getPage(existingOp.pageId);
      if (existing) return existing;
    }
    const parentId = input.parentId ?? null;
    const parent = parentId ? this.pageMap().get(parentId) : null;
    if (parentId && (!parent || parent.deletedAt)) throw new Error('目标父页面不存在或已在回收站中');
    const siblings = [...this.pageMap().values()].filter((p) => p.parentId === parentId && !p.deletedAt);
    const maxOrder = siblings.reduce((m, s) => Math.max(m, s.orderKey), 0);
    const now = new Date().toISOString();
    const id = this.nextId('page');
    const page: Page = {
      id, parentId, title: input.title?.trim() || '', icon: input.icon ?? null, coverKey: input.coverKey ?? null,
      orderKey: maxOrder + 1000, favorite: false, revision: 1, deletedAt: null, createdAt: now, updatedAt: now,
    };
    const initialBlocks: Block[] = input.blocks && input.blocks.length > 0
      ? input.blocks.map((b, idx) => ({
        id: b.id || this.nextId('blk'), pageId: id, parentBlockId: b.parentBlockId ?? null, orderKey: (idx + 1) * 1000,
        type: b.type, content: b.content ?? '', props: b.props ? { ...b.props } : {}, updatedAt: now,
      }))
      : [{ id: this.nextId('blk'), pageId: id, parentBlockId: null, orderKey: 1000, type: 'paragraph', content: '', props: {}, updatedAt: now }];
    if (input.actor === 'ai') this.guardAiImages(initialBlocks);
    this.validateBlocks(initialBlocks, id, new Set());
    this.savePage(page);
    initialBlocks.forEach((block, index) => writeBlock(this.sql, block, (index + 1) * 1024));
    this.bump('blocks');
    if (parentId) this.addSubpageLink(parentId, page, input.actor);
    writeRevision(this.sql, {
      id: this.nextId('rev'), pageId: id, baseRevision: 0, newRevision: 1, title: page.title,
      blocksSnapshot: initialBlocks.map((b) => ({ ...b, props: { ...b.props } })), actor: input.actor || 'user',
      summary: input.actor === 'ai' ? 'AI 创建页面' : '创建页面', createdAt: now,
    }, now, 'checkpoint');
    this.bump('revisions');
    if (input.opId) this.recordAppliedOp(input.opId, { pageId: id, revision: 1, createdAt: now });
    this.touchRecent('page', id);
    return this.getPage(id)!;
  }

  private appliedOp(opId: string): AppliedOp | undefined {
    const row = this.sql.all('SELECT doc FROM applied_ops WHERE op_id=?', opId)[0];
    return row ? JSON.parse(String(row.doc)) as AppliedOp : undefined;
  }

  private recordAppliedOp(opId: string, entry: AppliedOp) {
    writeAppliedOp(this.sql, opId, entry);
    // Retention by count, checked cheaply: retries and offline replays only need recent operation IDs.
    this.sql.run('DELETE FROM applied_ops WHERE op_id IN (SELECT op_id FROM applied_ops ORDER BY created_at DESC LIMIT -1 OFFSET 2000)');
    this.bump('appliedOps');
  }

  duplicatePage(pageId: string, title?: string, actor: 'user' | 'ai' = 'user', opId?: string): PageWithBlocks {
    const source = this.getPage(pageId);
    if (!source || source.deletedAt) throw new PageUnavailableError();
    return this.createPage({
      title: title || source.title + '（副本）', parentId: source.parentId, icon: source.icon, coverKey: source.coverKey,
      blocks: cloneBlocksWithFreshIds(source.blocks, () => this.nextId('blk')), actor, opId,
    });
  }

  private addSubpageLink(parentId: string, page: Page, actor?: 'user' | 'ai') {
    if (this.subpageLinkBlocks(parentId, page.id).length) return;
    this.applyPageOps(parentId, { operations: [{ type: 'insert', block: {
      type: 'subpage', content: page.title, parentBlockId: null, props: { targetPageId: page.id },
    } }], actor, summary: '新增子页面链接' });
  }

  private validateBlocks(blocks: Block[], pageId: string, existingIds: ReadonlySet<string>) {
    const index = new Map(blocks.map((block) => [block.id, block]));
    if (index.size !== blocks.length) throw new Error('内容块 ID 重复');
    for (const block of blocks) {
      if (!isValidBlockType(block.type) || typeof block.content !== 'string') throw new Error('内容块无效');
      if (!existingIds.has(block.id)) {
        const owner = this.sql.all('SELECT page_id FROM blocks WHERE id=?', block.id)[0];
        if (owner && String(owner.page_id) !== pageId) throw new Error('内容块无效');
      }
      for (let cursor = block.parentBlockId, visited = new Set([block.id]); cursor;) {
        if (visited.has(cursor) || !index.has(cursor)) throw new Error('内容块层级无效');
        visited.add(cursor);
        cursor = index.get(cursor)!.parentBlockId;
      }
    }
  }

  /**
   * An image loads by itself when a page opens, so its URL is a request the AI could use to send note text to a
   * third party (prompt injection from a web page or transcript). Images the AI writes may point at workspace
   * attachments, YouTube thumbnails or URLs already present in this workspace (moving, copying or restoring the
   * user's own images); any other external image becomes a link the user can choose to open.
   */
  private guardAiImages(blocks: Block[]): void {
    for (const block of blocks) {
      if (block.type !== 'image') continue;
      const url = String(block.props.url ?? '').trim();
      if (!/^(https?:)?\/\//i.test(url)) continue;
      let host = '';
      try { host = new URL(url, 'https://app.invalid').hostname; } catch { /* treated as external */ }
      if (host === 'i.ytimg.com' && /^https:/i.test(url)) continue;
      const known = this.sql.all('SELECT 1 AS one FROM blocks WHERE instr(doc, ?) > 0 LIMIT 1', url).length > 0
        || this.sql.all('SELECT 1 AS one FROM revisions WHERE instr(doc, ?) > 0 LIMIT 1', url).length > 0;
      if (known) continue;
      const label = (block.props.caption || block.props.fileName || '图片').replace(/[[\]]/g, '');
      block.type = 'paragraph';
      block.content = `[${label}](${url})`;
      block.props = {};
    }
  }

  updatePageMetadata(
    pageId: string,
    patch: {
      title?: string;
      icon?: string | null;
      coverKey?: string | null;
      parentId?: string | null;
      favorite?: boolean;
      baseRevision?: number;
      actor?: 'user' | 'ai';
    }
  ): PageWithBlocks {
    if (!this.depth) return this.atomic(() => this.updatePageMetadata(pageId, patch), { source: patch.actor || 'user' });
    const current = this.activePage(pageId);
    if (patch.baseRevision !== undefined && patch.baseRevision !== current.revision) throw new RevisionConflictError(this.getPage(pageId)!);
    const page = { ...current };
    if (patch.title !== undefined) page.title = patch.title;
    if (patch.icon !== undefined) page.icon = patch.icon;
    if (patch.coverKey !== undefined) page.coverKey = patch.coverKey;
    if (patch.favorite !== undefined) page.favorite = patch.favorite;
    if (patch.parentId !== undefined && patch.parentId !== page.parentId) {
      const target = patch.parentId === null ? null : this.pageMap().get(patch.parentId);
      if (patch.parentId !== null && (!target || target.deletedAt)) throw new Error('目标父页面不存在');
      if (wouldCreateCycle(this.listAllPages(), pageId, patch.parentId)) throw new Error('不能将页面移动到自身或其子页面下');
      const oldParent = page.parentId;
      page.parentId = patch.parentId;
      this.savePage({ ...page });
      const oldParentPage = oldParent ? this.pageMap().get(oldParent) : null;
      if (oldParent && oldParentPage && !oldParentPage.deletedAt) {
        const links = this.subpageLinkBlocks(oldParent, pageId);
        if (links.length) this.applyPageOps(oldParent, { operations: links.map((blockId) => ({ type: 'delete', blockId })), actor: patch.actor, summary: '移动子页面链接' });
      }
      if (patch.parentId) this.addSubpageLink(patch.parentId, page, patch.actor);
    }
    page.revision = this.pageMap().get(pageId)!.revision + 1;
    page.updatedAt = new Date().toISOString();
    this.savePage(page);
    return this.getPage(pageId)!;
  }

  private listAllPages(): Page[] {
    return [...this.pageMap().values()];
  }

  private subpageLinkBlocks(parentId: string, targetPageId: string): string[] {
    return this.sql.all("SELECT b.id AS id FROM links l JOIN blocks b ON b.id = l.source_block_id WHERE l.target_page_id=? AND l.source_page_id=? AND json_extract(b.doc, '$.type')='subpage' AND json_extract(b.doc, '$.props.targetPageId')=?", targetPageId, parentId, targetPageId)
      .map((row) => String(row.id));
  }

  applyPageOps(
    pageId: string,
    input: {
      baseRevision?: number;
      operations: BlockOperation[];
      title?: string;
      opId?: string;
      actor?: 'user' | 'ai';
      summary?: string;
    }
  ): { page: PageWithBlocks; deduplicated: boolean; previousRevision: number; appliedRevision: number } {
    if (!this.depth) return this.atomic(() => this.applyPageOps(pageId, input), { source: input.actor || 'user', operationId: input.opId });
    const current = this.activePage(pageId);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([input.baseRevision, input.title, input.operations])).digest('hex');
    const previousOp = input.opId ? this.appliedOp(input.opId) : undefined;
    if (previousOp) {
      if (previousOp.pageId !== pageId || (previousOp.fingerprint && previousOp.fingerprint !== fingerprint)) {
        throw new Error('同一个操作 ID 不能用于不同的保存内容');
      }
      return { page: this.getPage(pageId)!, deduplicated: true, previousRevision: previousOp.revision - 1, appliedRevision: previousOp.revision };
    }
    if (input.baseRevision !== undefined && input.baseRevision !== current.revision) throw new RevisionConflictError(this.getPage(pageId)!);

    const prevRev = current.revision;
    const now = new Date().toISOString();
    const { blocks: existingBlocks, positions } = readBlocks(this.sql, pageId);
    const updatedBlocks = applyBlockOperations(existingBlocks, pageId, input.operations, now, () => this.nextId('blk'));
    if (input.actor === 'ai') this.guardAiImages(updatedBlocks);
    this.validateBlocks(updatedBlocks, pageId, new Set(positions.keys()));

    // Write only what changed. A block whose fields are unchanged keeps its timestamp even if others moved.
    const beforeById = new Map(existingBlocks.map((block) => [block.id, block]));
    const planned = planPositions(positions, updatedBlocks.map((block) => block.id));
    let changedBlocks = 0;
    updatedBlocks.forEach((block, index) => {
      const before = beforeById.get(block.id);
      if (before && sameContent(before, block)) {
        block.updatedAt = before.updatedAt;
        if (positions.get(block.id) !== planned[index]) {
          this.sql.run('UPDATE blocks SET position=? WHERE id=?', planned[index], block.id);
          changedBlocks++;
        }
        return;
      }
      writeBlock(this.sql, block, planned[index]);
      changedBlocks++;
    });
    const kept = new Set(updatedBlocks.map((block) => block.id));
    for (const block of existingBlocks) if (!kept.has(block.id)) { deleteBlock(this.sql, block.id); changedBlocks++; }
    if (changedBlocks) this.bump('blocks');

    const page = { ...current, revision: prevRev + 1, updatedAt: now };
    if (input.title !== undefined) page.title = input.title;
    this.savePage(page);
    this.recordHistory(page, current.title, prevRev, existingBlocks, updatedBlocks, input.actor || 'user',
      input.summary || (input.actor === 'ai' ? 'AI 编辑内容块' : DEFAULT_USER_SUMMARY), now);
    if (input.opId) this.recordAppliedOp(input.opId, { pageId, revision: page.revision, createdAt: now, fingerprint });
    return { page: this.getPage(pageId)!, deduplicated: false, previousRevision: prevRev, appliedRevision: page.revision };
  }

  /**
   * History checkpoints. A content checkpoint always exists for the revision before an edit (AI undo and
   * "restore" depend on it). Continuous user autosaves fold into one entry per five minutes, so history spans
   * days of editing instead of the last forty keystroke bursts; retention then thins old entries by age.
   */
  private recordHistory(page: Page, titleBefore: string, prevRev: number, existingBlocks: Block[], updatedBlocks: Block[], actor: 'user' | 'ai', summary: string, now: string) {
    const pageId = page.id;
    const latest = this.sql.all('SELECT id, new_revision, kind, group_at FROM revisions WHERE page_id=? ORDER BY new_revision DESC LIMIT 1', pageId)[0];
    const hasPrevious = Number(latest?.new_revision) === prevRev
      || this.sql.all('SELECT 1 AS one FROM revisions WHERE page_id=? AND new_revision=? LIMIT 1', pageId, prevRev).length > 0;
    if (!hasPrevious) {
      writeRevision(this.sql, {
        id: this.nextId('rev'), pageId, baseRevision: Math.max(0, prevRev - 1), newRevision: prevRev,
        title: titleBefore, blocksSnapshot: existingBlocks, actor: 'system', summary: '编辑前快照', createdAt: now,
      }, now, 'checkpoint');
    }
    const autosave = actor === 'user' && summary === DEFAULT_USER_SUMMARY;
    const snapshot: PageRevision = {
      id: this.nextId('rev'), pageId, baseRevision: prevRev, newRevision: page.revision, title: page.title,
      blocksSnapshot: updatedBlocks.map((b) => ({ ...b, props: { ...b.props } })), actor, summary, createdAt: now,
    };
    if (autosave && hasPrevious && latest && latest.kind === 'autosave' && Number(latest.new_revision) === prevRev
      && Date.parse(now) - Date.parse(String(latest.group_at)) < AUTOSAVE_GROUP_MS) {
      const prior = this.sql.all('SELECT id, doc FROM revisions WHERE id=?', String(latest.id))[0];
      const base = prior ? readRevisionDoc(this.sql, prior).baseRevision : prevRev;
      writeRevision(this.sql, { ...snapshot, id: String(latest.id), baseRevision: base }, String(latest.group_at), 'autosave');
    } else {
      writeRevision(this.sql, snapshot, now, autosave ? 'autosave' : 'checkpoint');
      this.pruneHistory(pageId, now);
    }
    this.bump('revisions');
  }

  private pruneHistory(pageId: string, now: string): void {
    const rows = this.sql.all('SELECT id, created_at FROM revisions WHERE page_id=? ORDER BY new_revision DESC', pageId);
    if (rows.length <= RECENT_REVISIONS) return;
    const keep = new Set(rows.slice(0, RECENT_REVISIONS).map((row) => String(row.id)));
    const buckets = new Set<string>();
    const nowMs = Date.parse(now);
    for (const row of rows.slice(RECENT_REVISIONS)) {
      const createdAt = String(row.created_at);
      const bucket = nowMs - Date.parse(createdAt) <= 30 * DAY_MS ? createdAt.slice(0, 10) : createdAt.slice(0, 7);
      if (!buckets.has(bucket)) { buckets.add(bucket); keep.add(String(row.id)); }
    }
    for (const row of rows) {
      if (keep.has(String(row.id))) continue;
      this.sql.run('DELETE FROM revisions WHERE id=?', String(row.id));
      dropLarge(this.sql, 'revisions:' + row.id);
    }
  }

  listPageRevisions(pageId: string): PageRevision[] {
    return this.sql.all('SELECT id, doc FROM revisions WHERE page_id=? ORDER BY new_revision DESC', pageId).map((row) => readRevisionDoc(this.sql, row));
  }

  restorePageRevision(pageId: string, revisionNumber: number, baseRevision?: number, actor: 'user' | 'ai' = 'user', opId?: string): PageWithBlocks {
    const row = this.sql.all('SELECT id, doc FROM revisions WHERE page_id=? AND new_revision=? LIMIT 1', pageId, revisionNumber)[0];
    if (!row) throw new Error('未找到指定历史版本');
    const rev = readRevisionDoc(this.sql, row);
    const result = this.applyPageOps(pageId, {
      title: rev.title, baseRevision, opId,
      operations: [{
        type: 'replace_all',
        // Restore blocks in their recorded document order; replace_all numbers blocks by array position.
        blocks: rev.blocksSnapshot.slice().sort((a, b) => a.orderKey - b.orderKey)
          .map((b) => ({ id: b.id, parentBlockId: b.parentBlockId, type: b.type, content: b.content, props: b.props })),
      }],
      actor,
      summary: `恢复至版本 r${revisionNumber}`,
    });
    return result.page;
  }

  trashPage(pageId: string, baseRevision?: number): Page {
    return this.atomic(() => {
      const page = this.pageMap().get(pageId);
      if (!page) throw new PageUnavailableError();
      if (baseRevision !== undefined && page.revision !== baseRevision) throw new RevisionConflictError(this.getPage(pageId)!);
      if (page.deletedAt) return page;
      const now = new Date().toISOString();
      const pending = [page];
      for (const target of pending) {
        this.savePage({ ...target, deletedAt: now, trashRootId: pageId, revision: target.revision + 1, updatedAt: now });
        pending.push(...[...this.pageMap().values()].filter((p) => p.parentId === target.id && !p.deletedAt));
      }
      return this.pageMap().get(pageId)!;
    });
  }

  restorePage(pageId: string): Page {
    return this.atomic(() => {
      const page = this.pageMap().get(pageId);
      if (!page) throw new PageUnavailableError();
      if (!page.deletedAt) return page;
      const parent = page.parentId ? this.pageMap().get(page.parentId) : null;
      const now = new Date().toISOString();
      const originalRoot = page.trashRootId;
      const pending: Page[] = [{ ...page, parentId: page.parentId && (!parent || parent.deletedAt) ? null : page.parentId }];
      for (const target of pending) {
        if (originalRoot) pending.push(...[...this.pageMap().values()].filter((p) => p.parentId === target.id && p.deletedAt && p.trashRootId === originalRoot));
        const { trashRootId: _root, ...rest } = target;
        this.savePage({ ...rest, deletedAt: null, revision: target.revision + 1, updatedAt: now });
      }
      return this.pageMap().get(pageId)!;
    });
  }

  permanentlyDeletePage(pageId: string, allowActive = false, baseRevision?: number): void {
    if (!this.depth) return this.atomic(() => this.permanentlyDeletePage(pageId, allowActive, baseRevision));
    const pages = this.pageMap();
    const page = pages.get(pageId);
    if (!page || (!page.deletedAt && !allowActive)) throw new Error('目标页面不在回收站中');
    if (baseRevision !== undefined && page.revision !== baseRevision) throw new RevisionConflictError(this.getPage(pageId)!);
    const now = new Date().toISOString();
    const parent = page.parentId ? pages.get(page.parentId) : null;
    const parentId = parent && !parent.deletedAt ? page.parentId : null;
    for (const child of [...pages.values()].filter((p) => p.parentId === pageId)) {
      this.savePage({ ...child, parentId, revision: child.revision + 1, updatedAt: now });
    }
    const referencing = new Map<string, BlockOperation[]>();
    for (const row of this.sql.all('SELECT b.id AS id, b.page_id AS page_id, b.doc AS doc FROM links l JOIN blocks b ON b.id = l.source_block_id WHERE l.target_page_id=? ORDER BY b.page_id, b.position', pageId)) {
      const block = readBlockDoc(this.sql, row) as Block;
      if (block.pageId === pageId) continue;
      const commands = referencing.get(block.pageId) || [];
      if (block.props.targetPageId === pageId) {
        commands.push({ type: 'update', blockId: block.id, blockType: 'paragraph', props: {}, replaceProps: true });
      } else {
        const content = block.content.replace(/\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g, (match, id: string, label: string) => id === pageId ? label : match);
        commands.push({ type: 'update', blockId: block.id, content });
      }
      referencing.set(block.pageId, commands);
    }
    this.track('page', pageId, page);
    this.sql.run('DELETE FROM pages WHERE id=?', pageId);
    pages.delete(pageId);
    this.sql.run('DELETE FROM links WHERE source_page_id=?', pageId);
    this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'blocks:' || id FROM blocks WHERE page_id=?)", pageId);
    this.sql.run('DELETE FROM blocks WHERE page_id=?', pageId);
    this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'revisions:' || id FROM revisions WHERE page_id=?)", pageId);
    this.sql.run('DELETE FROM revisions WHERE page_id=?', pageId);
    this.sql.run('DELETE FROM applied_ops WHERE page_id=?', pageId);
    for (const field of ['pages', 'blocks', 'revisions', 'appliedOps'] as WorkspaceField[]) this.bump(field);
    this.removeRecent((r) => r.kind === 'page' && r.targetId === pageId);
    for (const thread of [...this.threadMap().values()]) {
      let next = thread;
      if (next.linkedPageId === pageId) next = { ...next, linkedPageId: null };
      if (next.scope?.pageIds.includes(pageId)) next = { ...next, scope: { ...next.scope, pageIds: next.scope.pageIds.filter((id) => id !== pageId) } };
      if (next.scope?.selection?.pageId === pageId) next = { ...next, scope: { ...next.scope, selection: undefined } };
      if (next !== thread) this.saveThread(next);
    }
    for (const [id, operations] of referencing) {
      const target = pages.get(id);
      if (target && !target.deletedAt) this.applyPageOps(id, {
        operations, summary: '移除已删除页面引用', actor: this.eventContext.source === 'ai' ? 'ai' : 'user',
      });
    }
  }

  emptyTrash(onlyIds?: readonly string[]): string[] {
    return this.atomic(() => {
      const trashed = this.listTrashedPages().map((page) => page.id);
      const allowed = onlyIds ? new Set(onlyIds) : null;
      const ids = allowed ? trashed.filter((id) => allowed.has(id)) : trashed;
      // A cascade may already have removed a child, so re-check each page right before deleting it.
      const deleted: string[] = [];
      for (const id of ids) {
        if (!this.pageMap().get(id)?.deletedAt) continue;
        this.permanentlyDeletePage(id);
        deleted.push(id);
      }
      return deleted;
    });
  }

  // ---- Chat Threads & Messages ----

  listThreads(): ChatThread[] {
    return [...this.threadMap().values()]
      .map((thread) => ({ ...thread }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  getThread(threadId: string): ChatThreadWithMessages | null {
    const thread = this.threadMap().get(threadId);
    if (!thread) return null;
    const checkpoint = this.checkpointOf(threadId);
    const messages = this.sql.all('SELECT id, doc FROM messages WHERE thread_id=? ORDER BY ' + MESSAGE_ORDER, threadId).map((row) => readMessageDoc(this.sql, row));
    return { ...thread, ...(checkpoint !== undefined ? { contextCheckpoint: checkpoint } : {}), messages };
  }

  createThread(input: {
    id?: string;
    title: string;
    modelRef: string;
    agentId: string;
    scope: ContextScope;
    linkedPageId?: string | null;
    projectId?: string | null;
    styleId?: string | null;
    activePresetId?: string | null;
    webSearchMode?: WebSearchMode | null;
  }): ChatThread {
    if (!this.depth) return this.atomic(() => this.createThread(input));
    const now = new Date().toISOString();
    const thread: ChatThread = {
      id: input.id || this.nextId('thread'),
      title: input.title.trim() || '新对话',
      modelRef: input.modelRef,
      agentId: input.agentId,
      scope: input.scope,
      pinned: false,
      draft: '',
      state: 'idle',
      linkedPageId: input.linkedPageId ?? (input.scope.pageIds[0] || null),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.styleId !== undefined ? { styleId: input.styleId } : {}),
      ...(input.activePresetId !== undefined ? { activePresetId: input.activePresetId } : {}),
      ...(input.webSearchMode !== undefined ? { webSearchMode: input.webSearchMode } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.saveThread(thread);
    this.touchRecent('thread', thread.id);
    return { ...thread };
  }

  updateThread(
    threadId: string,
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'reasoningEffort' | 'agentId' | 'scope' | 'pinned' | 'draft' | 'state' | 'linkedPageId' | 'projectId' | 'styleId' | 'activePresetId' | 'webSearchMode' | 'contextCheckpoint'>>
  ): ChatThread {
    return this.atomic(() => {
      const current = this.threadMap().get(threadId);
      if (!current) throw new Error('对话不存在');
      const thread: ChatThread = { ...current };
      if (patch.title !== undefined) thread.title = patch.title;
      if (patch.modelRef !== undefined && patch.modelRef !== thread.modelRef) { thread.modelRef = patch.modelRef; thread.reasoningEffort = 'auto'; }
      if (patch.reasoningEffort !== undefined) thread.reasoningEffort = patch.reasoningEffort;
      if (patch.agentId !== undefined) thread.agentId = patch.agentId;
      if (patch.scope !== undefined) thread.scope = patch.scope;
      if (patch.pinned !== undefined) thread.pinned = patch.pinned;
      if (patch.draft !== undefined) thread.draft = patch.draft;
      if (patch.state !== undefined) thread.state = patch.state;
      if (patch.linkedPageId !== undefined) thread.linkedPageId = patch.linkedPageId;
      if (patch.projectId !== undefined) {
        if (patch.projectId && !this.getProject(patch.projectId)) throw new Error('项目空间不存在');
        thread.projectId = patch.projectId || null;
      }
      // Dangling references would silently drop a permission (style) or a rule (preset): store none instead.
      if (patch.styleId !== undefined) thread.styleId = patch.styleId && this.getOutputStyle(patch.styleId) ? patch.styleId : null;
      if (patch.activePresetId !== undefined) thread.activePresetId = patch.activePresetId && this.getRulePreset(patch.activePresetId) ? patch.activePresetId : null;
      // A preset bound to one project never follows the thread into another project (or out of all projects).
      const preset = thread.activePresetId ? this.getRulePreset(thread.activePresetId) : null;
      if (preset?.projectId && preset.projectId !== (thread.projectId ?? null)) thread.activePresetId = null;
      if (patch.webSearchMode !== undefined) thread.webSearchMode = isWebSearchMode(patch.webSearchMode) ? patch.webSearchMode : null;
      thread.updatedAt = new Date().toISOString();
      this.saveThread(thread);
      if (patch.contextCheckpoint !== undefined) writeCheckpoint(this.sql, threadId, structuredClone(patch.contextCheckpoint));
      const checkpoint = patch.contextCheckpoint !== undefined ? structuredClone(patch.contextCheckpoint) : this.checkpointOf(threadId);
      return { ...thread, ...(checkpoint !== undefined ? { contextCheckpoint: checkpoint } : {}) };
    });
  }

  deleteThread(threadId: string): void {
    if (!this.depth) return this.atomic(() => this.deleteThread(threadId));
    const runs = this.runList();
    const deletedRunIds = new Set(runs.filter((run) => run.threadId === threadId).map((run) => run.runId));
    const thread = this.threadMap().get(threadId);
    if (thread) this.track('thread', threadId, thread);
    this.sql.run('DELETE FROM threads WHERE id=?', threadId);
    this.sql.run('DELETE FROM thread_checkpoints WHERE thread_id=?', threadId);
    this.threadMap().delete(threadId);
    this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'messages:' || id FROM messages WHERE thread_id=?)", threadId);
    this.sql.run('DELETE FROM messages WHERE thread_id=?', threadId);
    this.removeRecent((r) => r.kind === 'thread' && r.targetId === threadId);
    for (const runId of deletedRunIds) {
      deleteRun(this.sql, runId);
      this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'tool_operations:' || id FROM tool_operations WHERE task_id=?)", runId);
      this.sql.run('DELETE FROM tool_operations WHERE task_id=?', runId);
    }
    this.runs = runs.filter((run) => run.threadId !== threadId);
    for (const field of ['threads', 'messages', 'aiRuns', 'toolOperations'] as WorkspaceField[]) this.bump(field);
  }

  addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string }): ChatMessage {
    const record: ChatMessage = { ...msg, id: msg.id || this.nextId('msg'), createdAt: msg.createdAt || this.nextMessageTime(msg.threadId) };
    this.atomic(() => {
      writeMessage(this.sql, record);
      this.bump('messages');
      const thread = this.threadMap().get(msg.threadId);
      if (thread) this.saveThread({ ...thread, updatedAt: record.createdAt });
    });
    return record;
  }

  /** Strictly increasing per thread, so a question and its answer never share a timestamp (clients sort by it). */
  private nextMessageTime(threadId: string): string {
    const now = Date.now();
    const latest = this.sql.all('SELECT MAX(created_at) AS t FROM messages WHERE thread_id=?', threadId)[0]?.t;
    const after = typeof latest === 'string' ? Date.parse(latest) + 1 : 0;
    return new Date(Number.isFinite(after) && after > now ? after : now).toISOString();
  }

  getMessage(messageId: string): ChatMessage | null {
    const row = this.sql.all('SELECT id, doc FROM messages WHERE id=?', messageId)[0];
    return row ? readMessageDoc(this.sql, row) : null;
  }

  updateMessage(messageId: string, patch: Partial<ChatMessage>): ChatMessage | null {
    return this.atomic(() => {
      const msg = this.getMessage(messageId);
      if (!msg) return null;
      Object.assign(msg, patch);
      writeMessage(this.sql, msg);
      this.bump('messages');
      return msg;
    });
  }

  compactThread(threadId: string, summaryText: string): ChatThreadWithMessages {
    if (!this.depth) return this.atomic(() => this.compactThread(threadId, summaryText));
    const thread = this.getThread(threadId);
    if (!thread) throw new Error('对话不存在');
    if (thread.state === 'streaming') throw new Error('请等待当前生成结束再整理上下文');
    if (thread.messages.length <= 2) return thread;
    const flattenCompacted = (items: ChatMessage[]): ChatMessage[] =>
      items.flatMap((m) => {
        if (m.compactedMessages?.length) return flattenCompacted(m.compactedMessages);
        const { compactedMessages: _nested, ...rest } = m;
        return [rest];
      });
    const original = flattenCompacted(thread.messages);
    this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'messages:' || id FROM messages WHERE thread_id=?)", threadId);
    this.sql.run('DELETE FROM messages WHERE thread_id=?', threadId);
    this.addMessage({ threadId, role: 'system', content: summaryText, status: 'complete', compactedMessages: original });
    return this.getThread(threadId)!;
  }

  // ---- Personal Agents ----

  listAgents(): PersonalAgent[] {
    return this.agentList().slice();
  }

  upsertAgent(input: {
    id?: string;
    name?: string;
    icon?: string;
    description?: string;
    instructions?: string;
    defaultScope?: 'workspace' | 'page';
    capabilityProfile?: AgentCapabilityProfile;
    enableYoutube?: boolean;
  }): PersonalAgent {
    const normalizedProfile: AgentCapabilityProfile | undefined =
      input.capabilityProfile === 'dialogue_notes' || input.capabilityProfile === 'workspace_admin' ? input.capabilityProfile : undefined;
    const enableYoutube = typeof input.enableYoutube === 'boolean' ? input.enableYoutube : undefined;
    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined);
    const scope = input.defaultScope === 'workspace' || input.defaultScope === 'page' ? input.defaultScope : undefined;
    return this.atomic(() => {
      const agents = this.agentList();
      const index = input.id ? agents.findIndex((a) => a.id === input.id) : -1;
      if (input.id && index < 0) throw new Error('AI 助手不存在');
      if (index >= 0) {
        // Patch semantics: a field missing from the request keeps its stored value (a rename used to erase instructions).
        const existing = { ...agents[index] };
        existing.name = text(input.name, 60)?.trim() || existing.name;
        existing.icon = text(input.icon, 64) || existing.icon;
        existing.description = text(input.description, 400) ?? existing.description;
        existing.instructions = text(input.instructions, 16_000) ?? existing.instructions;
        if (scope) existing.defaultScope = scope;
        if (normalizedProfile) existing.capabilityProfile = existing.isDefault ? 'workspace_admin' : normalizedProfile;
        if (enableYoutube !== undefined) existing.enableYoutube = enableYoutube;
        this.saveAgents(agents.map((agent, i) => (i === index ? existing : agent)));
        return existing;
      }
      const agent: PersonalAgent = {
        id: this.nextId('agent'), name: text(input.name, 60)?.trim() || '自定义代理', icon: text(input.icon, 64) || '✦',
        description: text(input.description, 400) ?? '', instructions: text(input.instructions, 16_000) ?? '', defaultScope: scope ?? 'workspace',
        // A new assistant only gets workspace-wide write tools when that is asked for explicitly.
        capabilityProfile: normalizedProfile ?? 'dialogue_notes',
        ...(enableYoutube !== undefined ? { enableYoutube } : {}), createdAt: new Date().toISOString(),
      };
      this.saveAgents([...agents, agent]);
      return agent;
    });
  }

  deleteAgent(agentId: string): void {
    const target = this.agentList().find((a) => a.id === agentId);
    if (!target || target.isDefault) throw new Error('默认个人 AI 不能删除');
    // Built-in assistants are re-added when no replacement exists, so deleting one would only appear to work.
    if (BUILT_IN_AGENTS.some((agent) => agent.id === agentId)) throw new Error('内置 AI 助手不能删除');
    this.atomic(() => {
      const remaining = this.agentList().filter((a) => a.id !== agentId);
      this.saveAgents(remaining);
      // Keep references valid: its conversations continue with the default assistant.
      const fallback = remaining.find((a) => a.isDefault)?.id ?? remaining[0]?.id;
      if (fallback) for (const thread of [...this.threadMap().values()]) if (thread.agentId === agentId) this.saveThread({ ...thread, agentId: fallback });
      const projects = this.listProjects();
      if (projects.some((project) => project.defaultAgentId === agentId)) {
        this.saveSetting('projects', projects.map((project) => project.defaultAgentId === agentId ? { ...project, defaultAgentId: null } : project));
      }
    });
  }

  // ---- Projects (Claude-style Knowledge & Rule Spaces) ----

  listProjects(): WorkspaceProject[] {
    return this.setting<WorkspaceProject[]>('projects', [])
      .slice()
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
  }

  getProject(projectId: string): WorkspaceProject | null {
    return this.setting<WorkspaceProject[]>('projects', []).find((p) => p.id === projectId) ?? null;
  }

  upsertProject(input: {
    id?: string;
    name?: string;
    icon?: string;
    description?: string;
    instructions?: string;
    knowledgePageIds?: string[];
    defaultParentPageId?: string | null;
    defaultStyleId?: string | null;
    defaultAgentId?: string | null;
    defaultModelRef?: string | null;
    defaultWebSearchMode?: WebSearchMode | null;
    pinned?: boolean;
  }): WorkspaceProject {
    // Validate the request before touching anything, so a bad field is a clear 400 instead of a TypeError.
    const optionalText = (value: unknown, label: string) => {
      if (value !== undefined && typeof value !== 'string') throw new Error(label + ' 必须为字符串');
      return value as string | undefined;
    };
    const optionalRef = (value: unknown, label: string) => {
      if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(label + ' 参数无效');
      return value as string | null | undefined;
    };
    const name = optionalText(input.name, 'name');
    const icon = optionalText(input.icon, 'icon');
    const description = optionalText(input.description, 'description');
    const instructions = optionalText(input.instructions, 'instructions');
    const defaultParentPageId = optionalRef(input.defaultParentPageId, 'defaultParentPageId');
    const defaultStyleId = optionalRef(input.defaultStyleId, 'defaultStyleId');
    const defaultAgentId = optionalRef(input.defaultAgentId, 'defaultAgentId');
    const defaultModelRef = optionalRef(input.defaultModelRef, 'defaultModelRef');
    if (input.knowledgePageIds !== undefined && !Array.isArray(input.knowledgePageIds)) throw new Error('knowledgePageIds 必须为数组');
    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') throw new Error('pinned 必须为布尔值');

    const projects = structuredClone(this.listProjects());
    const now = new Date().toISOString();
    const livePage = (id: unknown): id is string => typeof id === 'string' && Boolean(this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt);
    const validPageIds = (ids?: unknown[]) => (Array.isArray(ids) ? [...new Set(ids)].filter(livePage).slice(0, 30) : []);
    const validParent = (id?: string | null) => (id && livePage(id) ? id : null);
    // Dangling style/agent references would silently drop the project's permission or default assistant.
    const validStyle = (id?: string | null) => (id && this.getOutputStyle(id) ? id : null);
    const validAgent = (id?: string | null) => (id && this.agentList().some((agent) => agent.id === id) ? id : null);

    if (input.id) {
      const existing = projects.find((p) => p.id === input.id);
      // An unknown ID used to create a new project silently (e.g. saving a project another device deleted).
      if (!existing) throw new Error('项目空间不存在');
      if (name !== undefined) existing.name = name.trim().slice(0, 80) || existing.name;
      if (icon !== undefined) existing.icon = icon.trim().slice(0, 32) || 'folder';
      if (description !== undefined) existing.description = description.slice(0, 400);
      if (instructions !== undefined) existing.instructions = instructions.slice(0, 16_000);
      if (input.knowledgePageIds !== undefined) existing.knowledgePageIds = validPageIds(input.knowledgePageIds);
      if (defaultParentPageId !== undefined) existing.defaultParentPageId = validParent(defaultParentPageId);
      if (defaultStyleId !== undefined) existing.defaultStyleId = validStyle(defaultStyleId);
      if (defaultAgentId !== undefined) existing.defaultAgentId = validAgent(defaultAgentId);
      if (defaultModelRef !== undefined) existing.defaultModelRef = defaultModelRef || null;
      if (input.defaultWebSearchMode !== undefined) existing.defaultWebSearchMode = isWebSearchMode(input.defaultWebSearchMode) ? input.defaultWebSearchMode : null;
      if (input.pinned !== undefined) existing.pinned = input.pinned;
      existing.updatedAt = now;
      this.atomic(() => this.saveSetting('projects', projects));
      return existing;
    }

    const project: WorkspaceProject = {
      id: this.nextId('proj'),
      name: (name || '').trim().slice(0, 80) || '新项目空间',
      icon: (icon || '').trim().slice(0, 32) || 'folder',
      description: (description || '').slice(0, 400),
      instructions: (instructions || '').slice(0, 16_000),
      knowledgePageIds: validPageIds(input.knowledgePageIds),
      defaultParentPageId: validParent(defaultParentPageId),
      defaultStyleId: validStyle(defaultStyleId),
      defaultAgentId: validAgent(defaultAgentId),
      defaultModelRef: defaultModelRef || null,
      defaultWebSearchMode: isWebSearchMode(input.defaultWebSearchMode) ? input.defaultWebSearchMode : null,
      pinned: Boolean(input.pinned),
      createdAt: now,
      updatedAt: now,
    };
    projects.unshift(project);
    this.atomic(() => this.saveSetting('projects', projects));
    return project;
  }

  setProjectKnowledgePage(projectId: string, pageId: string, selected: boolean): WorkspaceProject {
    const project = this.getProject(projectId);
    if (!project) throw new Error('项目空间不存在');
    if (project.knowledgePageIds.includes(pageId) === selected) return project;
    const page = this.getPageMeta(pageId);
    if (selected && (!page || page.deletedAt)) throw new Error('参考笔记已移除或位于回收站');
    if (selected && project.knowledgePageIds.length >= 30) throw new Error('项目最多可添加 30 篇参考笔记');
    const knowledgePageIds = selected
      ? [...project.knowledgePageIds, pageId]
      : project.knowledgePageIds.filter((id) => id !== pageId);
    return this.upsertProject({ id: projectId, name: project.name, knowledgePageIds });
  }

  /** Creates a new reference note and binds it to the project's knowledge list in one transaction. */
  createProjectKnowledgePage(
    projectId: string,
    input: { title?: string; icon?: string | null; blocks?: BlockInput[]; opId?: string } = {},
  ): { page: PageWithBlocks; project: WorkspaceProject } {
    return this.atomic(() => {
      const project = this.getProject(projectId);
      if (!project) throw new Error('项目空间不存在');
      const live = (id: string | null | undefined): id is string => Boolean(id && this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt);
      // A retried request (same opId) returns the page it already created instead of adding a second one.
      const retried = input.opId ? this.appliedOp(input.opId) : undefined;
      const knowledge = project.knowledgePageIds.filter(live);
      if (!retried && knowledge.length >= 30) throw new Error('项目最多可添加 30 篇参考笔记');
      const page = this.createPage({
        title: (typeof input.title === 'string' ? input.title : '').trim().slice(0, 120),
        icon: input.icon ?? null,
        parentId: live(project.defaultParentPageId) ? project.defaultParentPageId : null,
        blocks: input.blocks,
        opId: input.opId,
        actor: 'user',
      });
      const updated = knowledge.includes(page.id) ? project : this.upsertProject({ id: project.id, knowledgePageIds: [...knowledge, page.id] });
      return { page, project: updated };
    }, { source: 'user', operationId: input.opId });
  }

  deleteProject(projectId: string): void {
    this.atomic(() => {
      // Presets bound to this project only make sense inside it. Turning them into global presets (as before)
      // leaked the deleted project's rules into every other conversation.
      const presets = this.listRulePresets();
      const removed = new Set(presets.filter((preset) => preset.projectId === projectId).map((preset) => preset.id));
      if (removed.size) this.saveSetting('rulePresets', presets.filter((preset) => !removed.has(preset.id)));
      this.saveSetting('projects', this.listProjects().filter(({ id }) => id !== projectId));
      for (const thread of [...this.threadMap().values()]) {
        const presetGone = Boolean(thread.activePresetId && removed.has(thread.activePresetId));
        if (thread.projectId === projectId || presetGone) {
          this.updateThread(thread.id, { ...(thread.projectId === projectId ? { projectId: null } : {}), ...(presetGone ? { activePresetId: null } : {}) });
        }
      }
    });
  }

  // ---- Rule & Template Presets ----

  listRulePresets(): RulePreset[] {
    return this.setting<RulePreset[]>('rulePresets', [...BUILT_IN_RULE_PRESETS]).slice();
  }

  getRulePreset(presetId: string): RulePreset | null {
    return this.setting<RulePreset[]>('rulePresets', [...BUILT_IN_RULE_PRESETS]).find((item) => item.id === presetId) ?? null;
  }

  upsertRulePreset(input: {
    id?: string;
    name?: string;
    icon?: string;
    description?: string;
    triggerHint?: string;
    promptInstruction?: string;
    structureOutline?: string[];
    titleTemplate?: string;
    targetParentPageId?: string | null;
    targetPageId?: string | null;
    writePolicy?: RuleWritePolicy;
    showInQuickActions?: boolean;
    projectId?: string | null;
  }): RulePreset {
    for (const key of ['name', 'icon', 'description', 'triggerHint', 'promptInstruction', 'titleTemplate'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(key + ' 必须为字符串');
    }
    const presets = structuredClone(this.listRulePresets());
    const now = new Date().toISOString();
    // A missing or invalid policy keeps the stored one: a rename must never turn a 仅对话 preset into a writer.
    const policy: RuleWritePolicy | undefined = input.writePolicy !== undefined
      && ['chat_only', 'create_new', 'append_target', 'ask_first'].includes(input.writePolicy) ? input.writePolicy : undefined;
    const outline = Array.isArray(input.structureOutline)
      ? input.structureOutline.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
      : undefined;
    const validPage = (id?: string | null) =>
      id && this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt ? id : null;
    const validProject = (id?: string | null) => (id && this.getProject(id) ? id : null);

    if (input.id) {
      const existing = presets.find((item) => item.id === input.id);
      if (!existing) throw new Error('规则预设不存在');
      if (input.name !== undefined) existing.name = input.name.trim().slice(0, 60) || existing.name;
      if (input.icon !== undefined) existing.icon = input.icon.trim().slice(0, 32) || 'file-text';
      if (input.description !== undefined) existing.description = input.description.slice(0, 240);
      if (input.triggerHint !== undefined) existing.triggerHint = input.triggerHint.slice(0, 200);
      if (input.promptInstruction !== undefined) existing.promptInstruction = input.promptInstruction.slice(0, 12_000);
      if (outline !== undefined) existing.structureOutline = outline;
      if (input.titleTemplate !== undefined) existing.titleTemplate = input.titleTemplate.slice(0, 120);
      if (input.targetParentPageId !== undefined) existing.targetParentPageId = validPage(input.targetParentPageId);
      if (input.targetPageId !== undefined) existing.targetPageId = validPage(input.targetPageId);
      if (policy) existing.writePolicy = policy;
      if (input.showInQuickActions !== undefined) existing.showInQuickActions = Boolean(input.showInQuickActions);
      if (input.projectId !== undefined) existing.projectId = validProject(input.projectId);
      existing.updatedAt = now;
      this.atomic(() => this.saveSetting('rulePresets', presets));
      return existing;
    }

    const preset: RulePreset = {
      id: this.nextId('preset'),
      name: (input.name || '').trim().slice(0, 60) || '新规则预设',
      icon: (input.icon || '').trim().slice(0, 32) || 'file-text',
      description: (input.description || '').slice(0, 240),
      triggerHint: (input.triggerHint || '').slice(0, 200),
      promptInstruction: (input.promptInstruction || '').slice(0, 12_000),
      structureOutline: outline,
      titleTemplate: (input.titleTemplate || '').slice(0, 120),
      targetParentPageId: validPage(input.targetParentPageId),
      targetPageId: validPage(input.targetPageId),
      writePolicy: policy ?? 'create_new',
      showInQuickActions: input.showInQuickActions ?? true,
      projectId: validProject(input.projectId),
      isBuiltIn: false,
      updatedAt: now,
    };
    presets.push(preset);
    this.atomic(() => this.saveSetting('rulePresets', presets));
    return preset;
  }

  deleteRulePreset(presetId: string): void {
    const target = this.listRulePresets().find((item) => item.id === presetId);
    if (!target) return; // Deleting twice (a retried request) is not an error.
    // Built-in presets are part of the product's quick actions; the UI never offers deleting them.
    if (target.isBuiltIn) throw new Error('内置规则不能删除');
    this.atomic(() => {
      this.saveSetting('rulePresets', this.listRulePresets().filter(({ id }) => id !== presetId));
      for (const thread of [...this.threadMap().values()]) {
        if (thread.activePresetId === presetId) this.updateThread(thread.id, { activePresetId: null });
      }
    });
  }

  // ---- Output Styles ----

  listOutputStyles(): OutputStyle[] {
    return this.setting<OutputStyle[]>('outputStyles', [...BUILT_IN_OUTPUT_STYLES]).slice();
  }

  getOutputStyle(styleId: string): OutputStyle | null {
    return this.setting<OutputStyle[]>('outputStyles', [...BUILT_IN_OUTPUT_STYLES]).find((item) => item.id === styleId) ?? null;
  }

  upsertOutputStyle(input: {
    id?: string;
    name?: string;
    description?: string;
    instructions?: string;
    writeMode?: StyleWriteMode;
  }): OutputStyle {
    for (const key of ['name', 'description', 'instructions'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(key + ' 必须为字符串');
    }
    const styles = structuredClone(this.listOutputStyles());
    // A missing or invalid mode keeps the stored one: a rename used to reset a 只读 style to inherit.
    const writeMode: StyleWriteMode | undefined = input.writeMode !== undefined
      && ['inherit', 'read_only', 'create_only', 'auto_write'].includes(input.writeMode) ? input.writeMode : undefined;

    if (input.id) {
      const existing = styles.find((item) => item.id === input.id);
      if (!existing) throw new Error('输出风格不存在');
      if (input.name !== undefined) existing.name = input.name.trim().slice(0, 48) || existing.name;
      if (input.description !== undefined) existing.description = input.description.slice(0, 200);
      if (input.instructions !== undefined) existing.instructions = input.instructions.slice(0, 8_000);
      // A built-in style's write boundary is what projects and threads rely on; it cannot be changed.
      if (writeMode && !existing.isBuiltIn) existing.writeMode = writeMode;
      this.atomic(() => this.saveSetting('outputStyles', styles));
      return existing;
    }

    const style: OutputStyle = {
      id: this.nextId('style'),
      name: (input.name || '').trim().slice(0, 48) || '自定义风格',
      description: (input.description || '').slice(0, 200),
      instructions: (input.instructions || '').slice(0, 8_000),
      writeMode: writeMode ?? 'inherit',
      isBuiltIn: false,
    };
    styles.push(style);
    this.atomic(() => this.saveSetting('outputStyles', styles));
    return style;
  }

  deleteOutputStyle(styleId: string): void {
    const styles = this.listOutputStyles();
    if (!styles.some((style) => style.id === styleId && !style.isBuiltIn)) throw new Error('内置输出风格不能删除');
    this.atomic(() => {
      this.saveSetting('outputStyles', styles.filter(({ id }) => id !== styleId));
      for (const thread of this.threadMap().values()) {
        if (thread.styleId === styleId) this.updateThread(thread.id, { styleId: null });
      }
      const projects = this.listProjects();
      if (projects.some((project) => project.defaultStyleId === styleId)) {
        this.saveSetting('projects', projects.map((project) => project.defaultStyleId === styleId ? { ...project, defaultStyleId: null } : project));
      }
    });
  }

  // ---- Search (Pages + Blocks + Threads with CN Simplified/Traditional normalization) ----

  searchWorkspace(
    query: string,
    kinds: ('page' | 'thread')[] = ['page', 'thread'],
    limit = 30
  ): { titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] } {
    limit = Number.isFinite(limit) ? Math.max(0, Math.min(80, Math.trunc(limit))) : 30;
    const version = this.cacheVersion('pages', 'blocks', 'threads', 'messages');
    const result = this.searchResults.get(JSON.stringify([query, kinds.includes('page'), kinds.includes('thread'), limit]), version,
      () => this.computeSearch(query, kinds, limit));
    // Callers own their results. Editing a returned snippet must never poison a later cache hit.
    return { titleMatches: result.titleMatches.map(item => ({ ...item })), contentMatches: result.contentMatches.map(item => ({ ...item })) };
  }

  private normalizedTitle(id: string, title: string): string {
    const cached = this.titleIndex.get(id);
    if (cached?.title === title) return cached.normalized;
    const normalized = normalizeSearchText(title);
    this.titleIndex.set(id, { title, normalized });
    return normalized;
  }

  /**
   * Candidate rows from an index when the query is selective; null when no index applies or the term is so common
   * that recency-ordered probing (which stops after `limit` hits) is cheaper. Every row is verified with `instr`,
   * so results are exact either way.
   */
  private indexedMatches(table: 'blocks' | 'messages', owner: 'page_id' | 'thread_id', normalized: string): SqlRow[] | null {
    const cap = 2000;
    const order = table === 'blocks' ? 't.position AS ord, 0 AS ord2' : "t.created_at AS ord, CASE t.role WHEN 'assistant' THEN 1 ELSE 0 END AS ord2";
    const length = [...normalized].length;
    let rows: SqlRow[] | null = null;
    if (this.fts && length >= 3) {
      rows = this.sql.all(`SELECT t.${owner} AS owner, t.id AS id, ${order}, t.rid AS rid FROM ${table}_fts f JOIN ${table} t ON t.rid = f.rowid WHERE ${table}_fts MATCH ? AND instr(t.search_text, ?) > 0 LIMIT ${cap + 1}`,
        '"' + normalized.replace(/"/g, '""') + '"', normalized);
    } else {
      const [token] = length === 2 ? bigramTokens(normalized) : [];
      if (token && hasBigramIndex(this.sql)) {
        rows = this.sql.all(`SELECT t.${owner} AS owner, t.id AS id, ${order}, t.rid AS rid FROM ${table}_bigram g JOIN ${table} t ON t.rid = g.rowid WHERE ${table}_bigram MATCH ? AND instr(t.search_text, ?) > 0 LIMIT ${cap + 1}`,
          token, normalized);
      }
    }
    return rows && rows.length <= cap ? rows : null;
  }

  /** First match per owner in document order: (position or time, question before answer, then insertion). */
  private firstMatchPerOwner(rows: SqlRow[]): Map<string, string> {
    const best = new Map<string, { ord: number | string; ord2: number; rid: number; id: string }>();
    for (const row of rows) {
      const owner = String(row.owner);
      const ord = typeof row.ord === 'number' ? row.ord : String(row.ord);
      const ord2 = Number(row.ord2);
      const rid = Number(row.rid);
      const prior = best.get(owner);
      if (!prior || ord < prior.ord || (ord === prior.ord && (ord2 < prior.ord2 || (ord2 === prior.ord2 && rid < prior.rid)))) best.set(owner, { ord, ord2, rid, id: String(row.id) });
    }
    return new Map([...best].map(([owner, { id }]) => [owner, id]));
  }

  /**
   * Content matches are ranked by the owner's recency, so the top `limit` owners can be found by probing owners from
   * newest to oldest and stopping early; an index answers selective queries directly.
   */
  private topContentMatches<T extends { id: string; updatedAt: string }>(owners: T[], table: 'blocks' | 'messages', normalized: string, limit: number): { owner: T; matchId: string }[] {
    const ranked = owners.map((owner, index) => ({ owner, index })).sort((a, b) => b.owner.updatedAt.localeCompare(a.owner.updatedAt) || a.index - b.index);
    const found: { owner: T; matchId: string }[] = [];
    if (!limit) return found;
    const indexed = this.indexedMatches(table, table === 'blocks' ? 'page_id' : 'thread_id', normalized);
    const first = indexed ? this.firstMatchPerOwner(indexed) : null;
    const probe = table === 'blocks'
      ? 'SELECT id FROM blocks WHERE page_id=? AND instr(search_text, ?) > 0 ORDER BY position, rid LIMIT 1'
      : 'SELECT id FROM messages WHERE thread_id=? AND instr(search_text, ?) > 0 ORDER BY ' + MESSAGE_ORDER + ' LIMIT 1';
    for (const { owner } of ranked) {
      const matchId = first ? first.get(owner.id) : this.sql.all(probe, owner.id, normalized)[0]?.id;
      if (matchId !== undefined && matchId !== null) found.push({ owner, matchId: String(matchId) });
      if (found.length >= limit) break;
    }
    return found;
  }

  private computeSearch(query: string, kinds: ('page' | 'thread')[], limit: number) {
    const normQ = normalizeSearchText(query).trim();
    if (!normQ) return { titleMatches: [], contentMatches: [] };
    const titleMatches: SearchResultItem[] = [];
    const contentCandidates: { item: Omit<SearchResultItem, 'snippet' | 'blockId'>; load: () => { snippet: string; blockId?: string } }[] = [];

    if (kinds.includes('page')) {
      const active = this.listActivePages();
      for (const page of active) {
        if (this.normalizedTitle(page.id, page.title).includes(normQ)) {
          titleMatches.push({ kind: 'page', id: page.id, title: page.title || '无标题', icon: page.icon, matchedInTitle: true, updatedAt: page.updatedAt });
        }
      }
      for (const { owner: page, matchId: blockId } of this.topContentMatches(active, 'blocks', normQ, limit)) {
        contentCandidates.push({
          item: { kind: 'page', id: page.id, title: page.title || '无标题', icon: page.icon, matchedInTitle: false, updatedAt: page.updatedAt },
          load: () => {
            const row = this.sql.all('SELECT id, doc FROM blocks WHERE id=?', blockId)[0];
            const block = row ? readBlockDoc(this.sql, row) as Block : null;
            return { blockId, snippet: block ? extractSnippet(extractBlockPlainText(block), query) : '' };
          },
        });
      }
    }

    if (kinds.includes('thread')) {
      const untitled: ChatThread[] = [];
      for (const thread of this.listThreads()) {
        if (normalizeSearchText(thread.title).includes(normQ)) {
          titleMatches.push({ kind: 'thread', id: thread.id, title: thread.title, icon: null, matchedInTitle: true, updatedAt: thread.updatedAt });
        } else untitled.push(thread);
      }
      for (const { owner: thread, matchId: messageId } of this.topContentMatches(untitled, 'messages', normQ, limit)) {
        contentCandidates.push({
          item: { kind: 'thread', id: thread.id, title: thread.title, icon: null, matchedInTitle: false, updatedAt: thread.updatedAt },
          load: () => ({ snippet: extractSnippet(this.getMessage(messageId)?.content ?? '', query) }),
        });
      }
    }

    titleMatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    contentCandidates.sort((a, b) => b.item.updatedAt.localeCompare(a.item.updatedAt));
    return {
      titleMatches: titleMatches.slice(0, limit),
      contentMatches: contentCandidates.slice(0, limit).map(({ item, load }) => ({ ...item, ...load() }) as SearchResultItem),
    };
  }

  // ---- Attachments ----

  saveAttachmentRecord(record: AttachmentRecord): AttachmentRecord {
    return this.atomic(() => {
      const map = this.attachmentMap();
      const existing = map.get(record.id);
      this.track('attachment', record.id, existing?.record);
      const position = existing?.position ?? (map.size ? Math.max(...[...map.values()].map((entry) => entry.position)) + 1 : 0);
      writeAttachment(this.sql, record, position);
      const { extractedText, ...metadata } = record;
      map.set(record.id, { record: metadata as AttachmentRecord, position, hasText: typeof extractedText === 'string' });
      this.bump('attachments');
      return record;
    });
  }

  getAttachment(id: string): AttachmentRecord | null {
    const entry = this.attachmentMap().get(id);
    if (!entry) return null;
    return entry.hasText ? { ...entry.record, extractedText: readAttachmentText(this.sql, id) } : { ...entry.record };
  }

  /** Attachment records; extracted text loads only when a caller reads it. */
  listAttachments(): AttachmentRecord[] {
    return [...this.attachmentMap().values()].map(({ record, hasText }) => {
      const copy = { ...record };
      if (hasText) {
        let text: string | undefined;
        let loaded = false;
        Object.defineProperty(copy, 'extractedText', {
          enumerable: true, configurable: true,
          get: () => { if (!loaded) { text = readAttachmentText(this.sql, record.id); loaded = true; } return text; },
          set: (value: string | undefined) => { text = value; loaded = true; },
        });
      }
      return copy;
    });
  }

  attachmentReferences(id: string): { pages: string[]; threads: string[]; revisions: string[] } {
    const attachment = this.getAttachment(id);
    if (!attachment) throw new Error('附件不存在');
    const referencedIn = (block: Block) => block.props.attachmentId === id || block.props.url === attachment.url;
    const readsAttachment = (message: ChatMessage): boolean => Boolean(message.attachments?.some((item) => item.id === id)
      || message.compactedMessages?.some(readsAttachment));
    const needle = (text: string) => text.length ? text : id;
    const pages = new Set<string>();
    for (const row of this.sql.all('SELECT id, page_id, doc FROM blocks WHERE instr(doc, ?) > 0 OR instr(doc, ?) > 0 OR doc LIKE \'{"$overflow":%\'', id, needle(attachment.url || ''))) {
      if (referencedIn(readBlockDoc(this.sql, row) as Block)) pages.add(String(row.page_id));
    }
    const threads = new Set<string>();
    for (const row of this.sql.all('SELECT id, thread_id, doc FROM messages WHERE instr(doc, ?) > 0 OR doc LIKE \'{"$overflow":%\'', id)) {
      if (readsAttachment(readMessageDoc(this.sql, row))) threads.add(String(row.thread_id));
    }
    const revisions: string[] = [];
    for (const row of this.sql.all('SELECT id, doc FROM revisions WHERE instr(doc, ?) > 0 OR instr(doc, ?) > 0 OR doc LIKE \'{"$overflow":%\'', id, needle(attachment.url || ''))) {
      if (readRevisionDoc(this.sql, row).blocksSnapshot.some(referencedIn)) revisions.push(String(row.id));
    }
    return { pages: [...pages], threads: [...threads], revisions };
  }

  queueAttachmentDeletion(id: string) {
    const attachment = this.getAttachment(id);
    if (!attachment) return;
    if (Object.values(this.attachmentReferences(id)).some((references) => references.length)) throw new Error('附件仍被页面、对话或历史版本引用');
    this.atomic(() => {
      this.track('attachment', id, this.attachmentMap().get(id)?.record);
      this.sql.run('DELETE FROM attachments WHERE id=?', id);
      this.sql.run('DELETE FROM attachment_text WHERE id=?', id);
      dropLarge(this.sql, 'attachment_text:' + id);
      this.attachmentMap().delete(id);
      this.bump('attachments');
      this.saveSetting('pendingBlobDeletes', [...this.pendingBlobDeletes(), attachment.storagePath]);
    });
  }

  pendingBlobDeletes(): string[] { return this.setting<string[]>('pendingBlobDeletes', []) || []; }
  completeBlobDeletion(path: string) {
    this.atomic(() => this.saveSetting('pendingBlobDeletes', this.pendingBlobDeletes().filter((item) => item !== path)));
  }

  getProviderVault(): Record<string, string> { return this.setting<Record<string, string> | undefined>('providerVault', undefined) || EMPTY_VAULT; }
  setProviderVault(vault: Record<string, string>) {
    this.atomic(() => this.saveSetting('providerVault', vault));
  }

  getWebSearchConfig(): WorkspaceDatabase['webSearchConfig'] {
    const saved = this.setting<WorkspaceDatabase['webSearchConfig']>('webSearchConfig', undefined);
    return saved ? { ...saved } : undefined;
  }

  setWebSearchConfig(config: NonNullable<WorkspaceDatabase['webSearchConfig']>) {
    this.atomic(() => this.saveSetting('webSearchConfig', { ...config }));
  }

  getWebSearchUsage(): WorkspaceDatabase['webSearchUsage'] {
    const saved = this.setting<WorkspaceDatabase['webSearchUsage']>('webSearchUsage', undefined);
    return saved ? { ...saved } : undefined;
  }

  setWebSearchUsage(usage: NonNullable<WorkspaceDatabase['webSearchUsage']>) {
    this.atomic(() => this.saveSetting('webSearchUsage', { ...usage }));
  }

  /**
   * A successful write from this run's ancestry with the same arguments, or (when `effect` is given) the same
   * effect against an older revision: a regenerated reply re-issues its edit with the newer base revision.
   */
  findResumedOperation(runId: string, fingerprint: string, effect?: string): ToolOperationRecord | undefined {
    const seen = new Set<string>();
    let current: string | undefined = runId;
    while (current && !seen.has(current)) {
      seen.add(current);
      // An undone write no longer exists in the workspace, so a regenerated reply may apply it again.
      const stored = this.listToolOperations(current).find((item) => item.receipt.status === 'success' && !item.undoneAt
        && (item.fingerprint === fingerprint || (effect !== undefined && item.effect === effect)));
      if (stored) return stored;
      // Follow both "继续" and "重新生成" ancestry: a twice-regenerated reply must still see the first write.
      const run = this.listRuns().find((item) => item.runId === current);
      current = run?.continuationOf
        ?? (run?.regenerateOf ? this.listRuns().find((item) => item.assistantMessageId === run.regenerateOf)?.runId : undefined);
    }
    return undefined;
  }

  // ---- AI runs and tool operations ----

  listRuns(): AiRunSnapshot[] {
    return this.runList();
  }

  saveRun(run: AiRunSnapshot): void {
    this.atomic(() => {
      const previous = this.runList();
      const retained = previous.filter((prior) => prior.runId !== run.runId);
      const active = retained.filter((prior) => prior.state === 'running' || prior.state === 'queued');
      const terminal = retained
        .filter((prior) => prior.state !== 'running' && prior.state !== 'queued')
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const next = [...terminal.slice(-399), ...active, structuredClone(run)];
      const kept = new Set(next.map((item) => item.runId));
      for (const prior of previous) if (!kept.has(prior.runId)) deleteRun(this.sql, prior.runId);
      writeRun(this.sql, run);
      this.runs = next;
      this.bump('aiRuns');
    });
  }

  updateRunReceipt(assistantMessageId: string, opId: string, receipt: ToolReceipt): void {
    this.atomic(() => {
      let changed = false;
      for (const run of this.runList()) {
        if (run.assistantMessageId !== assistantMessageId) continue;
        const idx = run.receipts.findIndex((r) => r.opId === opId);
        if (idx < 0) continue;
        run.receipts[idx] = structuredClone(receipt);
        writeRun(this.sql, run);
        changed = true;
      }
      if (changed) this.bump('aiRuns');
    });
  }

  getToolOperation(id: string): ToolOperationRecord | undefined {
    const row = this.sql.all('SELECT id, doc FROM tool_operations WHERE id=?', id)[0];
    return row ? readToolOperationDoc(this.sql, row) : undefined;
  }

  recordToolOperation(id: string, record: ToolOperationRecord): void {
    this.atomic(() => {
      writeToolOperation(this.sql, id, structuredClone(record));
      this.sql.run("DELETE FROM overflow WHERE owner IN (SELECT 'tool_operations:' || id FROM tool_operations ORDER BY executed_at DESC LIMIT -1 OFFSET 500)");
      this.sql.run('DELETE FROM tool_operations WHERE id IN (SELECT id FROM tool_operations ORDER BY executed_at DESC LIMIT -1 OFFSET 500)');
      this.bump('toolOperations');
    });
  }

  listToolOperations(taskId?: string): ToolOperationRecord[] {
    const rows = taskId === undefined
      ? this.sql.all('SELECT id, doc FROM tool_operations ORDER BY executed_at, id')
      : this.sql.all('SELECT id, doc FROM tool_operations WHERE task_id=? ORDER BY executed_at, id', taskId);
    return rows.map((row) => readToolOperationDoc(this.sql, row));
  }

  // ---- Login sessions ----

  /** Issues a random session token; only its hash is stored. `codeFingerprint` ties it to the current access code. */
  createSession(codeFingerprint: string, label: string): string {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    this.sql.run('DELETE FROM sessions WHERE last_seen_at < ?', new Date(Date.now() - SESSION_IDLE_MS).toISOString());
    this.sql.run('INSERT INTO sessions(token_hash, code_fp, created_at, last_seen_at, label) VALUES (?, ?, ?, ?, ?)',
      sessionHash(token), codeFingerprint, now, now, label.slice(0, 120));
    return token;
  }

  /** Valid when the token exists, belongs to the current access code and was used within the idle limit. Renews hourly. */
  useSession(token: string, codeFingerprint: string): boolean {
    if (!token) return false;
    const hash = sessionHash(token);
    const row = this.sql.all('SELECT code_fp, last_seen_at FROM sessions WHERE token_hash=?', hash)[0];
    if (!row) return false;
    const lastSeen = Date.parse(String(row.last_seen_at));
    if (String(row.code_fp) !== codeFingerprint || !(Date.now() - lastSeen < SESSION_IDLE_MS)) {
      this.sql.run('DELETE FROM sessions WHERE token_hash=?', hash);
      return false;
    }
    if (Date.now() - lastSeen > 3_600_000) this.sql.run('UPDATE sessions SET last_seen_at=? WHERE token_hash=?', new Date().toISOString(), hash);
    return true;
  }

  revokeSession(token: string): void {
    if (token) this.sql.run('DELETE FROM sessions WHERE token_hash=?', sessionHash(token));
  }

  /** Signs out every device, and stops accepting cookies issued before per-login sessions existed. */
  revokeAllSessions(): void {
    this.sql.transaction(() => {
      this.sql.run('DELETE FROM sessions');
      setMeta(this.sql, 'legacy_sessions_revoked', new Date().toISOString());
    });
  }

  /**
   * Cookies from before per-login sessions (an HMAC of the access code, identical on every device and never revocable)
   * are accepted for a 30-day transition so installed iPhones stay signed in; each is exchanged for a random session.
   */
  acceptsLegacySession(): boolean {
    if (getMeta(this.sql, 'legacy_sessions_revoked')) return false;
    let since = getMeta(this.sql, 'sessions_since');
    if (!since) { since = new Date().toISOString(); setMeta(this.sql, 'sessions_since', since); }
    return Date.now() - Date.parse(since) < 30 * DAY_MS;
  }

  /** Workspace-wide login failure state; persisted so a Durable Object restart does not reset the backoff. */
  loginGuard(): { failures: number; since: number; lockedUntil: number } {
    const raw = getMeta(this.sql, 'login_guard');
    return raw ? JSON.parse(raw) : { failures: 0, since: 0, lockedUntil: 0 };
  }

  setLoginGuard(state: { failures: number; since: number; lockedUntil: number }): void {
    setMeta(this.sql, 'login_guard', JSON.stringify(state));
  }

  // ---- Import / Export ----

  importPages(items: ImportPreviewItem[], parentId: string | null = null, actor: 'user' | 'ai' = 'user'): Page[] {
    if (!this.depth) return this.atomic(() => this.importPages(items, parentId, actor), { source: actor });
    const created: Page[] = [];
    const tempToReal = new Map<string, string>();
    for (const item of items) {
      const resolvedParent = item.parentTempId ? tempToReal.get(item.parentTempId) ?? parentId : parentId;
      const p = this.createPage({ parentId: resolvedParent, title: item.title, icon: item.icon, blocks: item.blocks, actor });
      tempToReal.set(item.tempId, p.id);
      created.push(p);
    }
    return created;
  }

  getAiTelemetry() {
    return summarizeTelemetry(this.setting<AiTelemetryState | undefined>('aiTelemetry', undefined));
  }

  recordAiTelemetry(event: AiTelemetryEvent): void {
    const state = this.setting<AiTelemetryState | undefined>('aiTelemetry', undefined) ?? createEmptyTelemetryState();
    this.atomic(() => this.saveSetting('aiTelemetry', recordTelemetryEvent(state, event)));
  }

  resetAiTelemetry() {
    const state = createEmptyTelemetryState();
    this.atomic(() => this.saveSetting('aiTelemetry', state));
    return summarizeTelemetry(state);
  }

  /** The whole workspace in the backup format (v1-compatible). Built on demand; nothing stays in memory. */
  exportWorkspace(): {
    exportedAt: string;
    version: string;
    data: WorkspaceDatabase;
    markdownFiles: { pageId: string; fileName: string; markdown: string }[];
  } {
    const blocksByPage = new Map<string, Block[]>();
    for (const row of this.sql.all('SELECT id, page_id, doc FROM blocks ORDER BY page_id, position, rid')) {
      const pageId = String(row.page_id);
      const list = blocksByPage.get(pageId) ?? [];
      list.push({ ...(readBlockDoc(this.sql, row) as Block), orderKey: (list.length + 1) * 1000 });
      blocksByPage.set(pageId, list);
    }
    const threads = [...this.threadMap().values()].map((thread) => {
      const checkpoint = this.checkpointOf(thread.id);
      return { ...thread, ...(checkpoint !== undefined ? { contextCheckpoint: checkpoint } : {}) };
    });
    const markdownFiles = this.listActivePages().map((p) => ({
      pageId: p.id,
      fileName: `${(p.title || p.id).replace(/[\\/:*?"<>|]/g, '_')}.md`,
      markdown: blocksToMarkdown(p.title, blocksByPage.get(p.id) ?? []),
    }));
    return {
      exportedAt: new Date().toISOString(),
      version: '1.0',
      data: {
        theme: this.getTheme(),
        defaultModelRef: this.getDefaultModelRef(),
        fastModelRef: this.getFastModelRef(),
        aiAvatar: this.getAiAvatar(),
        globalRules: this.getGlobalRules(),
        projects: this.listProjects(),
        rulePresets: this.listRulePresets(),
        outputStyles: this.listOutputStyles(),
        pages: this.listAllPages().map((page) => ({ ...page })),
        blocks: [...blocksByPage.values()].flat(),
        revisions: this.sql.all('SELECT id, doc FROM revisions ORDER BY page_id, new_revision DESC').map((row) => readRevisionDoc(this.sql, row)),
        threads,
        messages: this.sql.all('SELECT id, doc FROM messages ORDER BY thread_id, ' + MESSAGE_ORDER).map((row) => readMessageDoc(this.sql, row)),
        agents: this.listAgents(),
        attachments: [...this.attachmentMap().keys()].map((id) => this.getAttachment(id)!),
        recent: this.setting<RecentItem[]>('recent', []),
        eventCursor: this.eventCursor(),
        providerVault: undefined, pendingBlobDeletes: undefined, workspaceEvents: undefined,
        aiRuns: undefined, toolOperations: undefined, aiTelemetry: undefined, webSearchConfig: undefined, webSearchUsage: undefined, appliedOps: {},
      },
      markdownFiles,
    };
  }
}
