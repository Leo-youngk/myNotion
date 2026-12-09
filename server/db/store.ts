import crypto from 'node:crypto';
import { createEmptyTelemetryState, recordTelemetryEvent, summarizeTelemetry, type AiTelemetryEvent } from '../ai/telemetry';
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
  WorkspaceProject,
} from '../../src/types/workspace';
import { BUILT_IN_OUTPUT_STYLES, BUILT_IN_RULE_PRESETS } from '../../src/lib/workspaceRules';
import { isAiAvatarId, normalizeAiAvatarId } from '../../src/lib/aiAvatar';
import {
  applyBlockOperations,
  cloneBlocksWithFreshIds,
  isValidBlockType,
  blocksToMarkdown,
  extractBacklinkIds,
  extractBlockPlainText,
  extractSnippet,
  normalizeSearchText,
  wouldCreateCycle,
} from '../../src/lib/workspaceLogic';
import { VersionCache } from '../cache';
import { createSeedDatabase, type WorkspaceDatabase } from './seed';
import { WorkspaceEvents, type WorkspaceField } from './events';
import {
  BUILT_IN_AGENTS,
  DEEP_CHAT_AGENT_ID,
  DEEP_READ_AGENT_ID,
  DEFAULT_ADMIN_AGENT_ID,
  LEGACY_BUILT_IN_AGENT_TEXT,
  isYoutubeEnabledForAgent,
  resolveAgentCapabilityProfile,
} from '../ai/agentProfiles';

export class WorkspacePersistenceError extends Error {
  constructor(cause: unknown) { super('保存工作区失败，请重试。', { cause }); }
}

/**
 * Trust boundary for restored backups: the rest of the store assumes unique IDs and well-typed fields
 * (a project without `updatedAt` used to make every bootstrap fail; duplicate page IDs made reads and
 * writes hit different records and the Worker storage silently merge them). Entries without a usable ID
 * are left for the caller's explicit ID check. Returns the same object, normalized in place.
 */
export function normalizeBackup(db: WorkspaceDatabase): WorkspaceDatabase {
  const now = new Date().toISOString();
  const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
  const iso = (value: unknown, fallback = now) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : fallback);
  const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const ref = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const unique = <T extends { id?: unknown }>(items: unknown): T[] => {
    if (!Array.isArray(items)) return [];
    const seen = new Set<string>();
    return (items as T[]).filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (typeof item.id !== 'string' || !item.id.trim()) return true;
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  };
  const record = db as unknown as Record<string, unknown>;
  db.pages = unique<Page>(record.pages).map((page) => ({
    ...page, title: str(page.title), parentId: ref(page.parentId), icon: ref(page.icon), coverKey: ref(page.coverKey),
    orderKey: num(page.orderKey, 0), favorite: page.favorite === true, revision: Math.max(1, Math.trunc(num(page.revision, 1))),
    deletedAt: typeof page.deletedAt === 'string' ? page.deletedAt : null, createdAt: iso(page.createdAt), updatedAt: iso(page.updatedAt, iso(page.createdAt)),
  }));
  db.blocks = unique<Block>(record.blocks).map((block) => ({
    ...block, pageId: str(block.pageId), parentBlockId: ref(block.parentBlockId), orderKey: num(block.orderKey, 0),
    type: isValidBlockType(block.type) ? block.type : 'paragraph', content: str(block.content),
    props: block.props && typeof block.props === 'object' && !Array.isArray(block.props) ? block.props : {}, updatedAt: iso(block.updatedAt),
  }));
  db.threads = unique<ChatThread>(record.threads).map((thread) => ({
    ...thread, title: str(thread.title, '新对话'), modelRef: str(thread.modelRef), agentId: str(thread.agentId, 'agent-personal'),
    scope: thread.scope && Array.isArray(thread.scope.pageIds) ? thread.scope : { mode: 'workspace', pageIds: [] },
    pinned: thread.pinned === true, draft: str(thread.draft), state: ['idle', 'streaming', 'error', 'interrupted'].includes(thread.state) && thread.state !== 'streaming' ? thread.state : 'idle',
    linkedPageId: ref(thread.linkedPageId), createdAt: iso(thread.createdAt), updatedAt: iso(thread.updatedAt, iso(thread.createdAt)),
  }));
  db.messages = unique<ChatMessage>(record.messages).map((message) => ({
    ...message, threadId: str(message.threadId), role: message.role === 'user' || message.role === 'assistant' || message.role === 'system' ? message.role : 'assistant',
    content: str(message.content), status: message.status === 'streaming' ? 'interrupted' : message.status || 'complete', createdAt: iso(message.createdAt),
  }));
  db.agents = unique<PersonalAgent>(record.agents).map((agent) => ({
    ...agent, name: str(agent.name, 'AI 助手'), icon: str(agent.icon, '✦'), description: str(agent.description), instructions: str(agent.instructions),
    defaultScope: agent.defaultScope === 'page' ? 'page' : 'workspace', createdAt: iso(agent.createdAt),
  }));
  db.attachments = unique<AttachmentRecord>(record.attachments);
  db.revisions = unique<PageRevision>(record.revisions).filter((revision) => Array.isArray(revision.blocksSnapshot));
  if (Array.isArray(record.projects)) db.projects = unique<WorkspaceProject>(record.projects).map((project) => ({
    ...project, name: str(project.name, '项目'), icon: str(project.icon, 'folder'), description: str(project.description), instructions: str(project.instructions),
    knowledgePageIds: Array.isArray(project.knowledgePageIds) ? project.knowledgePageIds.filter((id): id is string => typeof id === 'string') : [],
    defaultParentPageId: ref(project.defaultParentPageId), defaultStyleId: ref(project.defaultStyleId), defaultAgentId: ref(project.defaultAgentId),
    defaultModelRef: ref(project.defaultModelRef), pinned: project.pinned === true, createdAt: iso(project.createdAt), updatedAt: iso(project.updatedAt, iso(project.createdAt)),
  }));
  if (Array.isArray(record.rulePresets)) db.rulePresets = unique<RulePreset>(record.rulePresets).map((preset) => ({
    ...preset, name: str(preset.name, '规则'), icon: str(preset.icon, 'file-text'), description: str(preset.description), triggerHint: str(preset.triggerHint),
    promptInstruction: str(preset.promptInstruction), titleTemplate: str(preset.titleTemplate),
    writePolicy: ['chat_only', 'create_new', 'append_target', 'ask_first'].includes(preset.writePolicy) ? preset.writePolicy : 'chat_only',
    projectId: ref(preset.projectId), targetPageId: ref(preset.targetPageId), targetParentPageId: ref(preset.targetParentPageId), updatedAt: iso(preset.updatedAt),
  }));
  if (Array.isArray(record.outputStyles)) db.outputStyles = unique<OutputStyle>(record.outputStyles).map((style) => ({
    ...style, name: str(style.name, '风格'), description: str(style.description), instructions: str(style.instructions),
    writeMode: ['inherit', 'read_only', 'create_only', 'auto_write'].includes(style.writeMode) ? style.writeMode : 'read_only',
  }));
  db.recent = (Array.isArray(record.recent) ? record.recent as RecentItem[] : []).filter((item) =>
    item && (item.kind === 'page' || item.kind === 'thread') && typeof item.targetId === 'string').map((item) => ({ ...item, lastOpenedAt: iso(item.lastOpenedAt) }));
  return db;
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

/** Where the workspace document lives: a JSON file on Node, Durable Object storage on Cloudflare. */
export interface StorePersistence {
  load(): WorkspaceDatabase | null;
  /**
   * `entities` (optional) lists, per field, the only entity keys that changed (message IDs, run IDs, event
   * seqs). Fields absent from it changed arbitrarily. Implementations may ignore it and rewrite everything.
   */
  save(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>, entities?: ReadonlyMap<WorkspaceField, ReadonlySet<string>>): void;
}

const EMPTY_VAULT: Record<string, string> = {};

export class WorkspaceStore {
  private db: WorkspaceDatabase;
  private events: WorkspaceEvents;
  private dirty = new Set<WorkspaceField>();
  /** Per-field changed entity keys since the last flush; 'all' when a field changed in an untracked way. */
  private dirtyEntities = new Map<WorkspaceField, Set<string> | 'all'>();
  private depth = 0;
  private eventContext: Pick<WorkspaceEvent, 'source' | 'operationId'> = { source: 'user' };
  // Lazy O(1) read indexes, invalidated whenever the underlying field mutates or rolls back.
  private pageIndex: Map<string, Page> | null = null;
  private blocksByPageIndex: Map<string, Block[]> | null = null;
  private blockIndex: Map<string, Block> | null = null;
  private backlinksIndex: Map<string, Set<string>> | null = null;
  private threadIndex: Map<string, ChatThread> | null = null;
  private messagesByThreadIndex: Map<string, ChatMessage[]> | null = null;
  private searchBlocks: Map<string, { block: Block; text: string; normalized: string }[]> | null = null;
  private searchMessages: Map<string, { message: ChatMessage; normalized: string }[]> | null = null;
  private searchResults = new VersionCache<{ titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] }>(32);
  private fieldVersions = new Map<WorkspaceField, number>();

  /** Dependency versions also cover children/backlinks; a page revision alone does not. */
  cacheVersion(...fields: WorkspaceField[]): string {
    return fields.map((field) => this.fieldVersions.get(field) ?? 0).join(':');
  }

  constructor(private readonly persistence: StorePersistence | null = null) {
    const loaded = persistence?.load();
    this.db = loaded ?? createSeedDatabase();
    const migratedAgents = this.ensureBuiltInAgents();
    const migratedRules = this.ensureBuiltInRules();
    this.events = new WorkspaceEvents(this.db);
    if (!loaded && persistence) {
      persistence.save(this.db, new Set(Object.keys(this.db) as WorkspaceField[]));
    } else if ((migratedAgents || migratedRules.length > 0) && persistence) {
      const changed = new Set<WorkspaceField>(migratedRules);
      if (migratedAgents) changed.add('agents');
      persistence.save(this.db, changed);
    }
  }

  private ensureBuiltInRules(): WorkspaceField[] {
    const changed: WorkspaceField[] = [];
    if (!Array.isArray(this.db.projects)) {
      this.db.projects = [];
      changed.push('projects');
    }
    if (!Array.isArray(this.db.rulePresets) || this.db.rulePresets.length === 0) {
      this.db.rulePresets = BUILT_IN_RULE_PRESETS.map((preset) => ({
        ...preset,
        structureOutline: preset.structureOutline ? [...preset.structureOutline] : undefined,
      }));
      changed.push('rulePresets');
    }
    if (!Array.isArray(this.db.outputStyles) || this.db.outputStyles.length === 0) {
      this.db.outputStyles = BUILT_IN_OUTPUT_STYLES.map((style) => ({ ...style }));
      changed.push('outputStyles');
    } else {
      let styleAdded = false;
      for (const builtIn of BUILT_IN_OUTPUT_STYLES) {
        if (!this.db.outputStyles.some((item) => item.id === builtIn.id)) {
          this.db.outputStyles.push({ ...builtIn });
          styleAdded = true;
        }
      }
      if (styleAdded) changed.push('outputStyles');
    }
    if (typeof this.db.globalRules !== 'string') {
      this.db.globalRules = '';
    }
    return changed;
  }

  private ensureBuiltInAgents(): boolean {
    let changed = false;
    if (!Array.isArray(this.db.agents)) {
      this.db.agents = BUILT_IN_AGENTS.map((agent) => ({ ...agent }));
      return true;
    }

    const defaultBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEFAULT_ADMIN_AGENT_ID)!;
    const deepChatBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEEP_CHAT_AGENT_ID)!;

    for (const agent of this.db.agents) {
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
        if (agent.instructions === '按用户指令整理、查找和编辑工作区。') {
          agent.instructions = builtIn.instructions;
        }
        changed = true;
      }
    }

    if (!this.db.agents.some((a) => a.id === DEFAULT_ADMIN_AGENT_ID)) {
      this.db.agents.unshift({ ...defaultBuiltIn });
      changed = true;
    }

    if (!this.db.agents.some((a) => a.id === DEEP_CHAT_AGENT_ID || a.capabilityProfile === 'dialogue_notes')) {
      const defaultIdx = this.db.agents.findIndex((a) => a.id === DEFAULT_ADMIN_AGENT_ID);
      const insertAt = defaultIdx >= 0 ? defaultIdx + 1 : 0;
      this.db.agents.splice(insertAt, 0, { ...deepChatBuiltIn });
      changed = true;
    }

    const deepReadBuiltIn = BUILT_IN_AGENTS.find((a) => a.id === DEEP_READ_AGENT_ID);
    if (deepReadBuiltIn && !this.db.agents.some((a) => a.id === DEEP_READ_AGENT_ID || isYoutubeEnabledForAgent(a))) {
      const chatIdx = this.db.agents.findIndex((a) => a.id === DEEP_CHAT_AGENT_ID);
      const insertAt = chatIdx >= 0 ? chatIdx + 1 : this.db.agents.length;
      this.db.agents.splice(insertAt, 0, { ...deepReadBuiltIn });
      changed = true;
    }

    return changed;
  }

  atomic<T>(fn: () => T, context = this.eventContext): T {
    if (this.depth) return fn();
    const memoryBackup = this.persistence ? null : structuredClone(this.db);
    this.depth = 1;
    this.eventContext = context;
    try {
      const result = fn();
      this.flush();
      return result;
    } catch (error) {
      this.restoreCommitted(memoryBackup);
      throw error;
    } finally {
      this.depth = 0;
      this.eventContext = { source: 'user' };
    }
  }

  private invalidateIndexes(fields?: Iterable<WorkspaceField>): void {
    if (!fields) {
      this.pageIndex = null;
      this.blocksByPageIndex = null;
      this.blockIndex = null;
      this.backlinksIndex = null;
      this.threadIndex = null;
      this.messagesByThreadIndex = null;
      this.searchBlocks = null;
      this.searchMessages = null;
      for (const field of Object.keys(this.db) as WorkspaceField[]) this.fieldVersions.set(field, (this.fieldVersions.get(field) ?? 0) + 1);
      return;
    }
    for (const field of fields) {
      this.fieldVersions.set(field, (this.fieldVersions.get(field) ?? 0) + 1);
      if (field === 'pages') {
        this.pageIndex = null;
      } else if (field === 'blocks') {
        this.blocksByPageIndex = null;
        this.blockIndex = null;
        this.backlinksIndex = null;
        this.searchBlocks = null;
      } else if (field === 'threads') {
        this.threadIndex = null;
      } else if (field === 'messages') {
        this.messagesByThreadIndex = null;
        this.searchMessages = null;
      }
    }
  }

  private getPageIndex(): Map<string, Page> {
    if (!this.pageIndex) {
      this.pageIndex = new Map(this.db.pages.map((p) => [p.id, p]));
    }
    return this.pageIndex;
  }

  private getBlocksByPageIndex(): Map<string, Block[]> {
    if (!this.blocksByPageIndex) {
      const map = new Map<string, Block[]>();
      for (const b of this.db.blocks) {
        let list = map.get(b.pageId);
        if (!list) {
          list = [];
          map.set(b.pageId, list);
        }
        list.push(b);
      }
      for (const list of map.values()) {
        list.sort((a, b) => a.orderKey - b.orderKey);
      }
      this.blocksByPageIndex = map;
    }
    return this.blocksByPageIndex;
  }

  private getBacklinksIndex(): Map<string, Set<string>> {
    if (!this.backlinksIndex) {
      const map = new Map<string, Set<string>>();
      for (const block of this.db.blocks) {
        const targets = extractBacklinkIds([block]);
        if (!targets.length) continue;
        for (const targetId of targets) {
          if (targetId === block.pageId) continue;
          let sources = map.get(targetId);
          if (!sources) {
            sources = new Set<string>();
            map.set(targetId, sources);
          }
          sources.add(block.pageId);
        }
      }
      this.backlinksIndex = map;
    }
    return this.backlinksIndex;
  }

  private getThreadIndex(): Map<string, ChatThread> {
    if (!this.threadIndex) {
      this.threadIndex = new Map(this.db.threads.map((t) => [t.id, t]));
    }
    return this.threadIndex;
  }

  private getMessagesByThreadIndex(): Map<string, ChatMessage[]> {
    if (!this.messagesByThreadIndex) {
      const map = new Map<string, ChatMessage[]>();
      for (const m of this.db.messages) {
        let list = map.get(m.threadId);
        if (!list) {
          list = [];
          map.set(m.threadId, list);
        }
        list.push(m);
      }
      for (const list of map.values()) {
        list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      }
      this.messagesByThreadIndex = map;
    }
    return this.messagesByThreadIndex;
  }

  private persist(...fields: WorkspaceField[]): void {
    fields.forEach((field) => {
      this.dirty.add(field);
      this.dirtyEntities.set(field, 'all');
    });
    this.invalidateIndexes(fields);
    if (!this.depth) this.flush();
  }

  /** Like persist(), but records exactly which entities of an array field changed so storage can skip the rest. */
  private persistEntities(field: WorkspaceField, keys: Iterable<string>): void {
    this.dirty.add(field);
    const current = this.dirtyEntities.get(field);
    if (current !== 'all') {
      const set = current ?? new Set<string>();
      for (const key of keys) set.add(key);
      this.dirtyEntities.set(field, set);
    }
    this.invalidateIndexes([field]);
    if (!this.depth) this.flush();
  }

  flush(): void {
    if (!this.dirty.size) return;
    try {
      const hints = new Map<WorkspaceField, ReadonlySet<string>>();
      for (const [field, keys] of this.dirtyEntities) if (keys !== 'all' && this.dirty.has(field)) hints.set(field, keys);
      const appended = this.events.append(this.db, this.dirty, this.eventContext, hints);
      if (appended.length) {
        this.dirty.add('eventCursor').add('workspaceEvents');
        this.dirtyEntities.set('eventCursor', 'all');
        const events = this.dirtyEntities.get('workspaceEvents');
        if (events !== 'all') {
          const set = events ?? new Set<string>();
          for (const event of appended) set.add(String(event.seq));
          this.dirtyEntities.set('workspaceEvents', set);
        }
      }
      for (const [field, keys] of this.dirtyEntities) if (keys !== 'all' && this.dirty.has(field)) hints.set(field, keys);
      this.persistence?.save(this.db, this.dirty, hints);
      this.dirty.clear();
      this.dirtyEntities.clear();
    } catch (error) {
      if (!this.depth) this.restoreCommitted(null);
      throw new WorkspacePersistenceError(error);
    }
  }

  private restoreCommitted(memoryBackup: WorkspaceDatabase | null) {
    const committed = this.persistence?.load() ?? memoryBackup;
    if (committed) {
      this.db = committed;
      this.events = new WorkspaceEvents(this.db);
    }
    this.invalidateIndexes();
    this.dirty.clear();
    this.dirtyEntities.clear();
  }

  eventsSince(after: number): { cursor: number; reset: boolean; events: WorkspaceEvent[] } {
    const cursor = this.db.eventCursor ?? 0;
    const history = this.db.workspaceEvents ?? [];
    const reset = after > cursor || after < (history[0]?.seq ?? cursor + 1) - 1;
    return { cursor, reset, events: reset ? [] : history.filter((event) => event.seq > after) };
  }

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
        if (!item || typeof item.id !== 'string' || !item.id.trim()) {
          throw new Error(`备份包含无效的 ${label} ID`);
        }
      }
    };
    assertNonEmptyIds(pages, 'page');
    assertNonEmptyIds(blocks, 'block');
    assertNonEmptyIds(revisions, 'revision');
    assertNonEmptyIds(threads, 'thread');
    assertNonEmptyIds(messages, 'message');
    assertNonEmptyIds(agents, 'agent');
    assertNonEmptyIds(attachments, 'attachment');

    const previous = this.db;
    const keptBlobPaths = new Set(attachments.map((a) => a.storagePath));
    const orphanedBlobs = previous.attachments
      .map((a) => a.storagePath)
      .filter((path) => path && !keptBlobPaths.has(path));
    const pendingBlobDeletes = [...new Set([...(previous.pendingBlobDeletes || []), ...orphanedBlobs])];

    let aiRuns: AiRunSnapshot[] = [];
    if (preserveThreadId) {
      const keptThread = previous.threads.find((t) => t.id === preserveThreadId);
      if (keptThread) {
        threads = [keptThread, ...threads.filter((t) => t.id !== preserveThreadId)];
        messages = [
          ...messages.filter((m) => m.threadId !== preserveThreadId),
          ...previous.messages.filter((m) => m.threadId === preserveThreadId),
        ];
        aiRuns = (previous.aiRuns || []).filter((r) => r.threadId === preserveThreadId);
      }
    }

    const projects = arrayField(cloned.projects);
    const rulePresets = arrayField(cloned.rulePresets);
    const outputStyles = arrayField(cloned.outputStyles);
    assertNonEmptyIds(projects, 'project');
    assertNonEmptyIds(rulePresets, 'rulePreset');
    assertNonEmptyIds(outputStyles, 'outputStyle');

    this.db = {
      ...seed,
      theme: cloned.theme === 'light' || cloned.theme === 'dark' || cloned.theme === 'system' ? cloned.theme : previous.theme,
      globalRules: typeof cloned.globalRules === 'string' ? cloned.globalRules.slice(0, 16_000) : (previous.globalRules ?? ''),
      defaultModelRef: typeof cloned.defaultModelRef === 'string' ? cloned.defaultModelRef : previous.defaultModelRef,
      fastModelRef: typeof cloned.fastModelRef === 'string' ? cloned.fastModelRef : previous.fastModelRef,
      aiAvatar: isAiAvatarId(cloned.aiAvatar) ? cloned.aiAvatar : normalizeAiAvatarId(previous.aiAvatar),
      pages,
      blocks,
      revisions,
      threads,
      messages,
      agents,
      projects: Array.isArray(cloned.projects) ? projects : (previous.projects || []),
      rulePresets: Array.isArray(cloned.rulePresets) ? rulePresets : seed.rulePresets,
      outputStyles: Array.isArray(cloned.outputStyles) ? outputStyles : seed.outputStyles,
      attachments,
      recent,
      aiRuns,
      appliedOps: {},
      toolOperations: {},
      providerVault: previous.providerVault,
      pendingBlobDeletes,
      eventCursor: previous.eventCursor || 0,
      workspaceEvents: previous.workspaceEvents || [],
    };
    this.ensureBuiltInAgents();
    this.invalidateIndexes();
    this.persist(...(Object.keys(this.db) as WorkspaceField[]));
  }

  private nextId(prefix: string): string {
    return prefix + '-' + crypto.randomUUID();
  }

  // ---- Theme & Settings ----

  getTheme(): ThemePreference {
    return this.db.theme;
  }

  setTheme(theme: ThemePreference): ThemePreference {
    this.db.theme = theme;
    this.persist('theme');
    return theme;
  }

  getGlobalRules(): string {
    return typeof this.db.globalRules === 'string' ? this.db.globalRules : '';
  }

  setGlobalRules(rules: string): string {
    const normalized = rules.slice(0, 16_000);
    this.db.globalRules = normalized;
    this.persist('globalRules');
    return normalized;
  }

  getDefaultModelRef(): string {
    return this.db.defaultModelRef;
  }

  setDefaultModelRef(modelRef: string): string {
    this.db.defaultModelRef = modelRef;
    this.persist('defaultModelRef');
    return modelRef;
  }

  /** Optional faster model used for inline AI editing; empty = use default model. */
  getFastModelRef(): string {
    return this.db.fastModelRef || '';
  }

  setFastModelRef(modelRef: string): string {
    this.db.fastModelRef = modelRef;
    this.persist('fastModelRef');
    return modelRef;
  }

  getAiAvatar(): AiAvatarId {
    return normalizeAiAvatarId(this.db.aiAvatar);
  }

  setAiAvatar(avatar: AiAvatarId): AiAvatarId {
    const normalized = normalizeAiAvatarId(avatar);
    this.db.aiAvatar = normalized;
    this.persist('aiAvatar');
    return normalized;
  }

  // ---- Recent Tracking ----

  touchRecent(kind: 'page' | 'thread', targetId: string): RecentItem[] {
    let title = '';
    let icon: string | null = null;
    if (kind === 'page') {
      const p = this.db.pages.find((x) => x.id === targetId && !x.deletedAt);
      if (!p) return this.getRecent();
      title = p.title || '无标题';
      icon = p.icon;
    } else {
      const t = this.db.threads.find((x) => x.id === targetId);
      if (!t) return this.getRecent();
      title = t.title || '新对话';
      icon = null;
    }
    const now = new Date().toISOString();
    this.db.recent = [
      { kind, targetId, title, icon, lastOpenedAt: now },
      ...this.db.recent.filter((r) => !(r.kind === kind && r.targetId === targetId)),
    ].slice(0, 20);
    this.persist('recent');
    return this.getRecent();
  }

  getRecent(): RecentItem[] {
    const activePageMap = new Map(
      this.db.pages.filter((p) => !p.deletedAt).map((p) => [p.id, p])
    );
    const threadMap = new Map(this.db.threads.map((t) => [t.id, t]));
    const out: RecentItem[] = [];
    for (const r of this.db.recent) {
      if (r.kind === 'page') {
        const p = activePageMap.get(r.targetId);
        if (p) out.push({ ...r, title: p.title || '无标题', icon: p.icon });
      } else {
        const t = threadMap.get(r.targetId);
        if (t) out.push({ ...r, title: t.title || '新对话', icon: null });
      }
    }
    return out.sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }

  // ---- Pages ----

  listActivePages(): Page[] {
    return this.db.pages
      .filter((p) => !p.deletedAt)
      .slice()
      .sort((a, b) => a.orderKey - b.orderKey || a.createdAt.localeCompare(b.createdAt));
  }

  listTrashedPages(): Page[] {
    return this.db.pages
      .filter((p) => !!p.deletedAt)
      .slice()
      .sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || ''));
  }

  getPage(pageId: string): PageWithBlocks | null {
    const pageMap = this.getPageIndex();
    const page = pageMap.get(pageId);
    if (!page) return null;
    const blocks = (this.getBlocksByPageIndex().get(pageId) ?? []).slice();
    const children = this.db.pages
      .filter((p) => p.parentId === pageId && !p.deletedAt)
      .sort((a, b) => a.orderKey - b.orderKey);

    const linkedBy = this.getBacklinksIndex().get(pageId);
    const backlinks: { pageId: string; title: string; icon: string | null }[] = [];
    if (linkedBy) {
      for (const sourceId of linkedBy) {
        const linkedPage = pageMap.get(sourceId);
        if (linkedPage && !linkedPage.deletedAt) {
          backlinks.push({ pageId: sourceId, title: linkedPage.title, icon: linkedPage.icon });
        }
      }
    }
    return { ...page, blocks, children, backlinks };
  }

  /** Metadata lookup without constructing blocks, children or backlinks. */
  getPageMeta(pageId: string): Page | null {
    return this.getPageIndex().get(pageId) ?? null;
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
    if (input.opId && Object.hasOwn(this.db.appliedOps, input.opId)) {
      const existing = this.getPage(this.db.appliedOps[input.opId].pageId);
      if (existing) return existing;
    }

    const parentId = input.parentId ?? null;
    if (parentId) {
      const parentExists = this.db.pages.some((p) => p.id === parentId && !p.deletedAt);
      if (!parentExists) {
        throw new Error('目标父页面不存在或已在回收站中');
      }
    }

    const siblings = this.db.pages.filter((p) => p.parentId === parentId && !p.deletedAt);
    const maxOrder = siblings.reduce((m, s) => Math.max(m, s.orderKey), 0);
    const now = new Date().toISOString();
    const id = this.nextId('page');

    const page: Page = {
      id,
      parentId,
      title: input.title?.trim() || '',
      icon: input.icon ?? null,
      coverKey: input.coverKey ?? null,
      orderKey: maxOrder + 1000,
      favorite: false,
      revision: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const initialBlocks: Block[] =
      input.blocks && input.blocks.length > 0
        ? input.blocks.map((b, idx) => ({
            id: b.id || this.nextId('blk'),
            pageId: id,
            parentBlockId: b.parentBlockId ?? null,
            orderKey: (idx + 1) * 1000,
            type: b.type,
            content: b.content ?? '',
            props: b.props ? { ...b.props } : {},
            updatedAt: now,
          }))
        : [
            {
              id: this.nextId('blk'),
              pageId: id,
              parentBlockId: null,
              orderKey: 1000,
              type: 'paragraph',
              content: '',
              props: {},
              updatedAt: now,
            },
          ];

    this.validateBlocks(initialBlocks, id);
    this.db.pages.push(page);
    this.db.blocks.push(...initialBlocks);
    this.persistEntities('pages', [page.id]);
    this.persistEntities('blocks', initialBlocks.map((block) => block.id));

    if (parentId) this.addSubpageLink(parentId, page, input.actor);

    this.db.revisions.unshift({
      id: this.nextId('rev'),
      pageId: id,
      baseRevision: 0,
      newRevision: 1,
      title: page.title,
      blocksSnapshot: initialBlocks.map((b) => ({ ...b, props: { ...b.props } })),
      actor: input.actor || 'user',
      summary: input.actor === 'ai' ? 'AI 创建页面' : '创建页面',
      createdAt: now,
    });
    this.persistEntities('revisions', [this.db.revisions[0].id]);

    if (input.opId) {
      this.recordAppliedOp(input.opId, { pageId: id, revision: 1, createdAt: now });
    }

    this.touchRecent('page', id);
    this.persist('appliedOps');
    return this.getPage(id)!;
  }

  private recordAppliedOp(opId: string, entry: { pageId: string; revision: number; createdAt: string; fingerprint?: string }) {
    const next = { ...this.db.appliedOps, [opId]: entry };
    const entries = Object.entries(next);
    if (entries.length > 500) {
      entries.sort((a, b) => b[1].createdAt.localeCompare(a[1].createdAt));
      this.db.appliedOps = Object.fromEntries(entries.slice(0, 500));
    } else {
      this.db.appliedOps = next;
    }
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
    if (this.db.blocks.some((block) => block.pageId === parentId && block.type === 'subpage' && block.props.targetPageId === page.id)) return;
    this.applyPageOps(parentId, { operations: [{ type: 'insert', block: {
      type: 'subpage', content: page.title, parentBlockId: null, props: { targetPageId: page.id },
    } }], actor, summary: '新增子页面链接' });
  }

  private validateBlocks(blocks: Block[], pageId: string) {
    const index = new Map(blocks.map((block) => [block.id, block]));
    this.blockIndex ??= new Map(this.db.blocks.map((block) => [block.id, block]));
    if (index.size !== blocks.length) throw new Error('内容块 ID 重复');
    for (const block of blocks) {
      const previous = this.blockIndex.get(block.id);
      if ((previous && previous.pageId !== pageId) || !isValidBlockType(block.type) || typeof block.content !== 'string') throw new Error('内容块无效');
      for (let cursor = block.parentBlockId, visited = new Set([block.id]); cursor;) {
        if (visited.has(cursor) || !index.has(cursor)) throw new Error('内容块层级无效');
        visited.add(cursor);
        cursor = index.get(cursor)!.parentBlockId;
      }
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
    const page = this.db.pages.find((p) => p.id === pageId && !p.deletedAt);
    if (!page) throw new PageUnavailableError();
    if (patch.baseRevision !== undefined && patch.baseRevision !== page.revision) throw new RevisionConflictError(this.getPage(pageId)!);

    if (patch.title !== undefined) page.title = patch.title;
    if (patch.icon !== undefined) page.icon = patch.icon;
    if (patch.coverKey !== undefined) page.coverKey = patch.coverKey;
    if (patch.favorite !== undefined) page.favorite = patch.favorite;

    if (patch.parentId !== undefined && patch.parentId !== page.parentId) {
      if (patch.parentId !== null && !this.db.pages.some((p) => p.id === patch.parentId && !p.deletedAt)) throw new Error('目标父页面不存在');
      if (wouldCreateCycle(this.db.pages, pageId, patch.parentId)) throw new Error('不能将页面移动到自身或其子页面下');
      const oldParent = page.parentId;
      page.parentId = patch.parentId;
      this.persistEntities('pages', [pageId]);
      if (oldParent && this.db.pages.some((p) => p.id === oldParent && !p.deletedAt)) {
        const links = this.db.blocks.filter((block) => block.pageId === oldParent && block.type === 'subpage' && block.props.targetPageId === pageId);
        if (links.length) this.applyPageOps(oldParent, { operations: links.map((block) => ({ type: 'delete', blockId: block.id })), actor: patch.actor, summary: '移动子页面链接' });
      }
      if (patch.parentId) this.addSubpageLink(patch.parentId, page, patch.actor);
    }

    const now = new Date().toISOString();
    page.revision += 1;
    page.updatedAt = now;
    this.persistEntities('pages', [pageId]);
    return this.getPage(pageId)!;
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
    const page = this.db.pages.find((p) => p.id === pageId && !p.deletedAt);
    if (!page) throw new PageUnavailableError();
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([input.baseRevision, input.title, input.operations])).digest('hex');
    const previousOp = input.opId && Object.hasOwn(this.db.appliedOps, input.opId) ? this.db.appliedOps[input.opId] : undefined;
    if (previousOp) {
      if (previousOp.pageId !== pageId || (previousOp.fingerprint && previousOp.fingerprint !== fingerprint)) {
        throw new Error('同一个操作 ID 不能用于不同的保存内容');
      }
      return { page: this.getPage(pageId)!, deduplicated: true, previousRevision: previousOp.revision - 1, appliedRevision: previousOp.revision };
    }
    if (input.baseRevision !== undefined && input.baseRevision !== page.revision) throw new RevisionConflictError(this.getPage(pageId)!);

    const prevRev = page.revision;
    const touchedRevisions: string[] = [];
    const now = new Date().toISOString();
    const existingBlocks = this.db.blocks.filter((b) => b.pageId === pageId).sort((a, b) => a.orderKey - b.orderKey);
    const titleBefore = page.title;
    const updatedBlocks = applyBlockOperations(
      existingBlocks,
      pageId,
      input.operations,
      now,
      () => this.nextId('blk')
    );

    this.validateBlocks(updatedBlocks, pageId);
    const cachedIds = this.blockIndex;
    const cachedByPage = this.blocksByPageIndex;
    const cachedBacklinks = this.backlinksIndex;
    const cachedSearch = this.searchBlocks;

    // Replace blocks for this page atomically in memory
    this.db.blocks = [
      ...this.db.blocks.filter((b) => b.pageId !== pageId),
      ...updatedBlocks,
    ];

    if (input.title !== undefined) page.title = input.title;

    page.revision += 1;
    page.updatedAt = now;

    // Preserve a content checkpoint even when the preceding revision changed only metadata.
    if (!this.db.revisions.some((revision) => revision.pageId === pageId && revision.newRevision === prevRev)) {
      this.db.revisions.unshift({
        id: this.nextId('rev'), pageId, baseRevision: Math.max(0, prevRev - 1), newRevision: prevRev,
        title: titleBefore, blocksSnapshot: existingBlocks, actor: 'system', summary: '编辑前快照', createdAt: now,
      });
      touchedRevisions.push(this.db.revisions[0].id);
    }
    this.db.revisions.unshift({
      id: this.nextId('rev'),
      pageId,
      baseRevision: prevRev,
      newRevision: page.revision,
      title: page.title,
      blocksSnapshot: updatedBlocks.map((b) => ({ ...b, props: { ...b.props } })),
      actor: input.actor || 'user',
      summary: input.summary || (input.actor === 'ai' ? 'AI 编辑内容块' : '编辑页面内容'),
      createdAt: now,
    });
    touchedRevisions.push(this.db.revisions[0].id);
    const pageRevs = this.db.revisions.filter((r) => r.pageId === pageId);
    if (pageRevs.length > 40) {
      const keepIds = new Set(pageRevs.slice(0, 40).map((r) => r.id));
      this.db.revisions = this.db.revisions.filter((r) => r.pageId !== pageId || keepIds.has(r.id));
    }

    if (input.opId) {
      this.recordAppliedOp(input.opId, { pageId, revision: page.revision, createdAt: now, fingerprint });
    }

    const beforeById = new Map(existingBlocks.map((block) => [block.id, block]));
    const changedBlocks = updatedBlocks.filter((block) => {
      const before = beforeById.get(block.id);
      return !before || before.updatedAt !== block.updatedAt || before.orderKey !== block.orderKey
        || before.parentBlockId !== block.parentBlockId || before.type !== block.type || before.content !== block.content
        || JSON.stringify(before.props) !== JSON.stringify(block.props);
    }).map((block) => block.id);
    this.persistEntities('pages', [pageId]);
    this.persistEntities('blocks', changedBlocks);
    this.persistEntities('revisions', touchedRevisions);
    this.persist('appliedOps');
    // A single-page edit only changes that page's index entries. Bulk operations still invalidate all.
    if (cachedIds) {
      for (const block of existingBlocks) cachedIds.delete(block.id);
      for (const block of updatedBlocks) cachedIds.set(block.id, block);
      this.blockIndex = cachedIds;
    }
    if (cachedByPage) { cachedByPage.set(pageId, updatedBlocks); this.blocksByPageIndex = cachedByPage; }
    if (cachedBacklinks) {
      const oldTargets = new Set(extractBacklinkIds(existingBlocks));
      const newTargets = new Set(extractBacklinkIds(updatedBlocks));
      for (const target of oldTargets) if (!newTargets.has(target)) {
        cachedBacklinks.get(target)?.delete(pageId);
        if (!cachedBacklinks.get(target)?.size) cachedBacklinks.delete(target);
      }
      for (const target of newTargets) if (target !== pageId) {
        const sources = cachedBacklinks.get(target) ?? new Set<string>();
        sources.add(pageId); cachedBacklinks.set(target, sources);
      }
      this.backlinksIndex = cachedBacklinks;
    }
    if (cachedSearch) {
      cachedSearch.set(pageId, updatedBlocks.map((block) => { const text = extractBlockPlainText(block); return { block, text, normalized: normalizeSearchText(text) }; }));
      this.searchBlocks = cachedSearch;
    }
    return { page: this.getPage(pageId)!, deduplicated: false, previousRevision: prevRev, appliedRevision: page.revision };
  }

  listPageRevisions(pageId: string): PageRevision[] {
    return this.db.revisions
      .filter((r) => r.pageId === pageId)
      .sort((a, b) => b.newRevision - a.newRevision);
  }

  restorePageRevision(pageId: string, revisionNumber: number, baseRevision?: number, actor: 'user' | 'ai' = 'user', opId?: string): PageWithBlocks {
    const rev = this.db.revisions.find((r) => r.pageId === pageId && r.newRevision === revisionNumber);
    if (!rev) throw new Error('未找到指定历史版本');
    const result = this.applyPageOps(pageId, {
      title: rev.title, baseRevision, opId,
      operations: [
        {
          type: 'replace_all',
          // Snapshots taken from storage-loaded state can list blocks in id order; replace_all numbers
          // blocks by array position, so restore them in their recorded document order.
          blocks: rev.blocksSnapshot
            .slice()
            .sort((a, b) => a.orderKey - b.orderKey)
            .map((b) => ({
              id: b.id,
              parentBlockId: b.parentBlockId,
              type: b.type,
              content: b.content,
              props: b.props,
            })),
        },
      ],
      actor,
      summary: `恢复至版本 r${revisionNumber}`,
    });
    return result.page;
  }

  trashPage(pageId: string, baseRevision?: number): Page {
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) throw new PageUnavailableError();
    if (baseRevision !== undefined && page.revision !== baseRevision) throw new RevisionConflictError(this.getPage(pageId)!);
    if (page.deletedAt) return page;
    const now = new Date().toISOString();
    const pending = [page];
    for (const target of pending) {
      target.deletedAt = now;
      target.trashRootId = pageId;
      target.revision += 1;
      target.updatedAt = now;
      pending.push(...this.db.pages.filter((p) => p.parentId === target.id && !p.deletedAt));
    }
    this.persist('pages');
    return page;
  }

  restorePage(pageId: string): Page {
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) throw new PageUnavailableError();
    if (!page.deletedAt) return page;
    if (page.parentId && !this.db.pages.some((parent) => parent.id === page.parentId && !parent.deletedAt)) page.parentId = null;
    const now = new Date().toISOString();
    const originalRoot = page.trashRootId;
    const pending = [page];
    for (const target of pending) {
      if (originalRoot) pending.push(...this.db.pages.filter((p) => p.parentId === target.id && p.deletedAt && p.trashRootId === originalRoot));
      target.deletedAt = null;
      delete target.trashRootId;
      target.revision += 1;
      target.updatedAt = now;
    }
    this.persist('pages');
    return page;
  }

  permanentlyDeletePage(pageId: string, allowActive = false, baseRevision?: number): void {
    if (!this.depth) return this.atomic(() => this.permanentlyDeletePage(pageId, allowActive, baseRevision));
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page || (!page.deletedAt && !allowActive)) throw new Error('目标页面不在回收站中');
    if (baseRevision !== undefined && page.revision !== baseRevision) throw new RevisionConflictError(this.getPage(pageId)!);
    const now = new Date().toISOString();
    const parentId = this.db.pages.some((p) => p.id === page.parentId && !p.deletedAt) ? page.parentId : null;
    for (const child of this.db.pages.filter((p) => p.parentId === pageId)) {
      child.parentId = parentId;
      child.revision += 1;
      child.updatedAt = now;
    }
    const referencing = new Map<string, BlockOperation[]>();
    for (const block of this.db.blocks) {
      if (block.pageId === pageId || !extractBacklinkIds([block]).includes(pageId)) continue;
      const commands = referencing.get(block.pageId) || [];
      if (block.props.targetPageId === pageId) {
        commands.push({ type: 'update', blockId: block.id, blockType: 'paragraph', props: {}, replaceProps: true });
      } else {
        const content = block.content.replace(/\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g, (match, id: string, label: string) => id === pageId ? label : match);
        commands.push({ type: 'update', blockId: block.id, content });
      }
      referencing.set(block.pageId, commands);
    }
    this.db.pages = this.db.pages.filter((p) => p.id !== pageId);
    this.db.blocks = this.db.blocks.filter((b) => b.pageId !== pageId);
    this.db.revisions = this.db.revisions.filter((r) => r.pageId !== pageId);
    this.db.recent = this.db.recent.filter((r) => !(r.kind === 'page' && r.targetId === pageId));
    this.db.appliedOps = Object.fromEntries(Object.entries(this.db.appliedOps).filter(([, op]) => op.pageId !== pageId));
    for (const thread of this.db.threads) {
      if (thread.linkedPageId === pageId) thread.linkedPageId = null;
      if (thread.scope?.pageIds.includes(pageId)) thread.scope = { ...thread.scope, pageIds: thread.scope.pageIds.filter((id) => id !== pageId) };
      if (thread.scope?.selection?.pageId === pageId) thread.scope = { ...thread.scope, selection: undefined };
    }
    const touchedExtra: WorkspaceField[] = [];
    if (Array.isArray(this.db.projects)) {
      let projectChanged = false;
      for (const project of this.db.projects) {
        if (project.knowledgePageIds.includes(pageId)) {
          project.knowledgePageIds = project.knowledgePageIds.filter((id) => id !== pageId);
          projectChanged = true;
        }
        if (project.defaultParentPageId === pageId) {
          project.defaultParentPageId = null;
          projectChanged = true;
        }
      }
      if (projectChanged) touchedExtra.push('projects');
    }
    if (Array.isArray(this.db.rulePresets)) {
      let presetChanged = false;
      for (const preset of this.db.rulePresets) {
        if (preset.targetParentPageId === pageId) {
          preset.targetParentPageId = null;
          presetChanged = true;
        }
        if (preset.targetPageId === pageId) {
          preset.targetPageId = null;
          presetChanged = true;
        }
      }
      if (presetChanged) touchedExtra.push('rulePresets');
    }
    this.persist('pages', 'blocks', 'revisions', 'recent', 'threads', 'appliedOps', ...touchedExtra);
    for (const [id, operations] of referencing) {
      if (this.db.pages.some((p) => p.id === id && !p.deletedAt)) this.applyPageOps(id, {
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
        if (!this.db.pages.some((page) => page.id === id && page.deletedAt)) continue;
        this.permanentlyDeletePage(id);
        deleted.push(id);
      }
      return deleted;
    });
  }

  // ---- Chat Threads & Messages ----

  listThreads(): ChatThread[] {
    return this.db.threads
      .map(({ contextCheckpoint: _checkpoint, ...thread }) => thread)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }

  getThread(threadId: string): ChatThreadWithMessages | null {
    const thread = this.getThreadIndex().get(threadId);
    if (!thread) return null;
    const messages = (this.getMessagesByThreadIndex().get(threadId) ?? []).slice();
    return { ...thread, messages };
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
      createdAt: now,
      updatedAt: now,
    };
    this.db.threads.unshift(thread);
    this.touchRecent('thread', thread.id);
    this.persistEntities('threads', [thread.id]);
    return thread;
  }

  updateThread(
    threadId: string,
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'reasoningEffort' | 'agentId' | 'scope' | 'pinned' | 'draft' | 'state' | 'linkedPageId' | 'projectId' | 'styleId' | 'activePresetId' | 'contextCheckpoint'>>
  ): ChatThread {
    if (!this.depth) return this.atomic(() => this.updateThread(threadId, patch));
    const thread = this.db.threads.find((t) => t.id === threadId);
    if (!thread) throw new Error('对话不存在');
    if (patch.title !== undefined) thread.title = patch.title;
    if (patch.modelRef !== undefined && patch.modelRef !== thread.modelRef) { thread.modelRef = patch.modelRef; thread.reasoningEffort = 'auto'; }
    if (patch.reasoningEffort !== undefined) thread.reasoningEffort = patch.reasoningEffort;
    if (patch.agentId !== undefined) thread.agentId = patch.agentId;
    if (patch.scope !== undefined) thread.scope = patch.scope;
    if (patch.pinned !== undefined) thread.pinned = patch.pinned;
    if (patch.draft !== undefined) thread.draft = patch.draft;
    if (patch.contextCheckpoint !== undefined) thread.contextCheckpoint = structuredClone(patch.contextCheckpoint);
    if (patch.state !== undefined) thread.state = patch.state;
    if (patch.linkedPageId !== undefined) thread.linkedPageId = patch.linkedPageId;
    if (patch.projectId !== undefined) {
      const next = patch.projectId && this.getProject(patch.projectId) ? patch.projectId : null;
      if (patch.projectId && !next) throw new Error('项目空间不存在');
      const preset = thread.activePresetId ? this.getRulePreset(thread.activePresetId) : null;
      // A preset bound to the old project must not follow the thread into another project.
      if (next !== (thread.projectId ?? null) && preset?.projectId && preset.projectId !== next) thread.activePresetId = null;
      thread.projectId = next;
    }
    // Dangling references would silently drop a permission (style) or a rule (preset): store none instead.
    if (patch.styleId !== undefined) thread.styleId = patch.styleId && this.getOutputStyle(patch.styleId) ? patch.styleId : null;
    if (patch.activePresetId !== undefined) thread.activePresetId = patch.activePresetId && this.getRulePreset(patch.activePresetId) ? patch.activePresetId : null;
    thread.updatedAt = new Date().toISOString();
    this.persistEntities('threads', [threadId]);
    return thread;
  }

  deleteThread(threadId: string): void {
    if (!this.depth) return this.atomic(() => this.deleteThread(threadId));
    const deletedRunIds = new Set((this.db.aiRuns || []).filter((run) => run.threadId === threadId).map((run) => run.runId));
    this.db.threads = this.db.threads.filter((t) => t.id !== threadId);
    this.db.messages = this.db.messages.filter((m) => m.threadId !== threadId);
    this.db.recent = this.db.recent.filter((r) => !(r.kind === 'thread' && r.targetId === threadId));
    this.db.aiRuns = (this.db.aiRuns || []).filter((run) => run.threadId !== threadId);
    if (deletedRunIds.size && this.db.toolOperations) {
      this.db.toolOperations = Object.fromEntries(
        Object.entries(this.db.toolOperations).filter(([, op]) => !deletedRunIds.has(op.taskId)),
      );
    }
    this.persist('threads', 'messages', 'recent', 'aiRuns', 'toolOperations');
  }

  addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string }): ChatMessage {
    const record: ChatMessage = {
      ...msg,
      id: msg.id || this.nextId('msg'),
      createdAt: msg.createdAt || new Date().toISOString(),
    };
    this.db.messages.push(record);
    const thread = this.db.threads.find((t) => t.id === msg.threadId);
    if (thread) {
      thread.updatedAt = record.createdAt;
    }
    // One flush for both fields: mark threads first, then persistEntities flushes.
    this.dirty.add('threads');
    if (this.dirtyEntities.get('threads') !== 'all') {
      const keys = this.dirtyEntities.get('threads') as Set<string> | undefined ?? new Set<string>();
      keys.add(msg.threadId);
      this.dirtyEntities.set('threads', keys);
    }
    this.invalidateIndexes(['threads']);
    this.persistEntities('messages', [record.id]);
    return record;
  }

  getMessage(messageId: string): ChatMessage | null {
    return this.db.messages.find((m) => m.id === messageId) ?? null;
  }

  updateMessage(messageId: string, patch: Partial<ChatMessage>): ChatMessage | null {
    const msg = this.db.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    Object.assign(msg, patch);
    this.persistEntities('messages', [messageId]);
    return msg;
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
    this.db.messages = this.db.messages.filter((m) => m.threadId !== threadId);
    this.addMessage({
      threadId,
      role: 'system',
      content: summaryText,
      status: 'complete',
      compactedMessages: original,
    });
    return this.getThread(threadId)!;
  }

  // ---- Personal Agents ----

  listAgents(): PersonalAgent[] {
    return this.db.agents.slice();
  }

  upsertAgent(input: {
    id?: string;
    name: string;
    icon: string;
    description: string;
    instructions: string;
    defaultScope: 'workspace' | 'page';
    capabilityProfile?: AgentCapabilityProfile;
    enableYoutube?: boolean;
  }): PersonalAgent {
    const normalizedProfile: AgentCapabilityProfile | undefined =
      input.capabilityProfile === 'dialogue_notes' || input.capabilityProfile === 'workspace_admin'
        ? input.capabilityProfile
        : undefined;
    const enableYoutube = typeof input.enableYoutube === 'boolean' ? input.enableYoutube : undefined;

    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined);
    if (input.id) {
      const existing = this.db.agents.find((a) => a.id === input.id);
      if (existing) {
        // Patch semantics: a field missing from the request keeps its stored value.
        existing.name = text(input.name, 60)?.trim() || existing.name;
        existing.icon = text(input.icon, 64) || existing.icon;
        existing.description = text(input.description, 400) ?? existing.description;
        existing.instructions = text(input.instructions, 16_000) ?? existing.instructions;
        if (input.defaultScope === 'workspace' || input.defaultScope === 'page') existing.defaultScope = input.defaultScope;
        if (normalizedProfile) {
          existing.capabilityProfile = existing.isDefault ? 'workspace_admin' : normalizedProfile;
        }
        if (enableYoutube !== undefined) {
          existing.enableYoutube = enableYoutube;
        }
        this.persist('agents');
        return existing;
      }
    }
    const agent: PersonalAgent = {
      id: this.nextId('agent'),
      name: text(input.name, 60)?.trim() || '自定义代理',
      icon: text(input.icon, 64) || '✦',
      description: text(input.description, 400) ?? '',
      instructions: text(input.instructions, 16_000) ?? '',
      defaultScope: input.defaultScope === 'page' ? 'page' : 'workspace',
      // A new assistant only gets workspace-wide write tools when that is asked for explicitly.
      capabilityProfile: normalizedProfile ?? 'dialogue_notes',
      ...(enableYoutube !== undefined ? { enableYoutube } : {}),
      createdAt: new Date().toISOString(),
    };
    this.db.agents.push(agent);
    this.persist('agents');
    return agent;
  }

  deleteAgent(agentId: string): void {
    const target = this.db.agents.find((a) => a.id === agentId);
    if (!target || target.isDefault) {
      throw new Error('默认个人 AI 不能删除');
    }
    // Built-in assistants are re-added on every start, so deleting one would only appear to work.
    if (BUILT_IN_AGENTS.some((agent) => agent.id === agentId)) throw new Error('内置 AI 助手不能删除');
    this.db.agents = this.db.agents.filter((a) => a.id !== agentId);
    // Keep thread references valid: their conversations continue with the default assistant.
    const fallback = this.db.agents.find((a) => a.isDefault)?.id ?? this.db.agents[0]?.id;
    const affected = this.db.threads.filter((thread) => thread.agentId === agentId);
    for (const thread of affected) if (fallback) thread.agentId = fallback;
    this.persist('agents', ...(affected.length ? ['threads' as const] : []));
  }

  // ---- Projects (Claude-style Knowledge & Rule Spaces) ----

  listProjects(): WorkspaceProject[] {
    return (this.db.projects || [])
      .slice()
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
  }

  getProject(projectId: string): WorkspaceProject | null {
    return (this.db.projects || []).find((p) => p.id === projectId) ?? null;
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
    pinned?: boolean;
  }): WorkspaceProject {
    if (!this.depth) return this.atomic(() => this.upsertProject(input));
    if (!Array.isArray(this.db.projects)) this.db.projects = [];
    // Validate everything before mutating, so a rejected request never leaves a half-applied record.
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
    const now = new Date().toISOString();
    const livePage = (id: unknown): id is string => typeof id === 'string' && Boolean(this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt);
    const validPageIds = (ids?: unknown[]) => (Array.isArray(ids) ? [...new Set(ids)].filter(livePage).slice(0, 30) : []);
    const validParent = (id?: string | null) => (id && livePage(id) ? id : null);
    // Dangling style/agent references would silently drop the project's permission or default assistant.
    const validStyle = (id?: string | null) => (id && this.getOutputStyle(id) ? id : null);
    const validAgent = (id?: string | null) => (id && this.db.agents.some((agent) => agent.id === id) ? id : null);

    if (input.id) {
      const existing = this.db.projects.find((p) => p.id === input.id);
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
      if (input.pinned !== undefined) existing.pinned = input.pinned;
      existing.updatedAt = now;
      this.persistEntities('projects', [existing.id]);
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
      pinned: Boolean(input.pinned),
      createdAt: now,
      updatedAt: now,
    };
    this.db.projects.unshift(project);
    this.persistEntities('projects', [project.id]);
    return project;
  }

  deleteProject(projectId: string): void {
    if (!this.depth) return this.atomic(() => this.deleteProject(projectId));
    if (!Array.isArray(this.db.projects)) return;
    // Presets bound to this project only make sense inside it. Keeping them as global presets would
    // leak the deleted project's rules into every other conversation.
    const removedPresets = new Set((this.db.rulePresets || []).filter((preset) => preset.projectId === projectId).map((preset) => preset.id));
    this.db.projects = this.db.projects.filter((p) => p.id !== projectId);
    this.db.rulePresets = (this.db.rulePresets || []).filter((preset) => !removedPresets.has(preset.id));
    for (const thread of this.db.threads) {
      if (thread.projectId === projectId) thread.projectId = null;
      if (thread.activePresetId && removedPresets.has(thread.activePresetId)) thread.activePresetId = null;
    }
    this.persist('projects', 'threads', 'rulePresets');
  }

  // ---- Rule & Template Presets ----

  listRulePresets(): RulePreset[] {
    return (this.db.rulePresets || []).slice();
  }

  getRulePreset(presetId: string): RulePreset | null {
    return (this.db.rulePresets || []).find((item) => item.id === presetId) ?? null;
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
    if (!this.depth) return this.atomic(() => this.upsertRulePreset(input));
    if (!Array.isArray(this.db.rulePresets)) this.db.rulePresets = [];
    for (const key of ['name', 'icon', 'description', 'triggerHint', 'promptInstruction', 'titleTemplate'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(key + ' 必须为字符串');
    }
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
      const existing = this.db.rulePresets.find((item) => item.id === input.id);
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
      this.persistEntities('rulePresets', [existing.id]);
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
    this.db.rulePresets.push(preset);
    this.persistEntities('rulePresets', [preset.id]);
    return preset;
  }

  deleteRulePreset(presetId: string): void {
    if (!Array.isArray(this.db.rulePresets)) return;
    const target = this.db.rulePresets.find((item) => item.id === presetId);
    // Built-ins are re-seeded when the list is empty; deleting them one by one would just resurrect them.
    if (!target || target.isBuiltIn) throw new Error('内置规则不能删除');
    this.db.rulePresets = this.db.rulePresets.filter((item) => item.id !== presetId);
    for (const thread of this.db.threads) {
      if (thread.activePresetId === presetId) thread.activePresetId = null;
    }
    this.persist('rulePresets', 'threads');
  }

  // ---- Output Styles ----

  listOutputStyles(): OutputStyle[] {
    return (this.db.outputStyles || []).slice();
  }

  getOutputStyle(styleId: string): OutputStyle | null {
    return (this.db.outputStyles || []).find((item) => item.id === styleId) ?? null;
  }

  upsertOutputStyle(input: {
    id?: string;
    name?: string;
    description?: string;
    instructions?: string;
    writeMode?: StyleWriteMode;
  }): OutputStyle {
    if (!this.depth) return this.atomic(() => this.upsertOutputStyle(input));
    if (!Array.isArray(this.db.outputStyles)) this.db.outputStyles = [];
    for (const key of ['name', 'description', 'instructions'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(key + ' 必须为字符串');
    }
    const writeMode: StyleWriteMode | undefined = input.writeMode !== undefined
      && ['inherit', 'read_only', 'create_only', 'auto_write'].includes(input.writeMode) ? input.writeMode : undefined;

    if (input.id) {
      const existing = this.db.outputStyles.find((item) => item.id === input.id);
      if (!existing) throw new Error('输出风格不存在');
      if (input.name !== undefined) existing.name = input.name.trim().slice(0, 48) || existing.name;
      if (input.description !== undefined) existing.description = input.description.slice(0, 200);
      if (input.instructions !== undefined) existing.instructions = input.instructions.slice(0, 8_000);
      // A built-in style's write boundary is what projects and threads rely on; it cannot be changed.
      if (writeMode && !existing.isBuiltIn) existing.writeMode = writeMode;
      this.persistEntities('outputStyles', [existing.id]);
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
    this.db.outputStyles.push(style);
    this.persistEntities('outputStyles', [style.id]);
    return style;
  }

  deleteOutputStyle(styleId: string): void {
    if (!Array.isArray(this.db.outputStyles)) return;
    const target = this.db.outputStyles.find((item) => item.id === styleId);
    if (!target || target.isBuiltIn) {
      throw new Error('内置输出风格不能删除');
    }
    this.db.outputStyles = this.db.outputStyles.filter((item) => item.id !== styleId);
    for (const thread of this.db.threads) {
      if (thread.styleId === styleId) thread.styleId = null;
    }
    for (const project of this.db.projects || []) {
      if (project.defaultStyleId === styleId) project.defaultStyleId = null;
    }
    this.persist('outputStyles', 'threads', 'projects');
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

  private computeSearch(query: string, kinds: ('page' | 'thread')[], limit: number) {
    const normQ = normalizeSearchText(query).trim();
    if (!normQ) {
      return { titleMatches: [], contentMatches: [] };
    }

    const titleMatches: SearchResultItem[] = [];
    const contentMatches: SearchResultItem[] = [];

    if (kinds.includes('page')) {
      const activePages = this.listActivePages();
      for (const page of activePages) {
        const normTitle = normalizeSearchText(page.title);
        if (normTitle.includes(normQ)) {
          titleMatches.push({
            kind: 'page',
            id: page.id,
            title: page.title || '无标题',
            icon: page.icon,
            matchedInTitle: true,
            updatedAt: page.updatedAt,
          });
        }
        if (!this.searchBlocks) {
          this.searchBlocks = new Map();
          for (const block of this.db.blocks) {
            const text = extractBlockPlainText(block);
            const list = this.searchBlocks.get(block.pageId) ?? [];
            list.push({ block, text, normalized: normalizeSearchText(text) });
            this.searchBlocks.set(block.pageId, list);
          }
        }
        for (const { block: blk, text, normalized } of this.searchBlocks.get(page.id) ?? []) {
          if (!text) continue;
          if (normalized.includes(normQ)) {
            contentMatches.push({
              kind: 'page',
              id: page.id,
              title: page.title || '无标题',
              icon: page.icon,
              matchedInTitle: false,
              blockId: blk.id,
              snippet: extractSnippet(text, query),
              updatedAt: page.updatedAt,
            });
            break; // one top snippet per page in body matches
          }
        }
      }
    }

    if (kinds.includes('thread')) {
      for (const thread of this.db.threads) {
        if (normalizeSearchText(thread.title).includes(normQ)) {
          titleMatches.push({
            kind: 'thread',
            id: thread.id,
            title: thread.title,
            icon: null,
            matchedInTitle: true,
            updatedAt: thread.updatedAt,
          });
        } else {
          if (!this.searchMessages) {
            this.searchMessages = new Map();
            for (const message of this.db.messages) {
              const list = this.searchMessages.get(message.threadId) ?? [];
              list.push({ message, normalized: normalizeSearchText(message.content) });
              this.searchMessages.set(message.threadId, list);
            }
          }
          for (const { message: m, normalized } of this.searchMessages.get(thread.id) ?? []) {
            if (normalized.includes(normQ)) {
              contentMatches.push({
                kind: 'thread',
                id: thread.id,
                title: thread.title,
                icon: null,
                matchedInTitle: false,
                snippet: extractSnippet(m.content, query),
                updatedAt: thread.updatedAt,
              });
              break;
            }
          }
        }
      }
    }

    titleMatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    contentMatches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      titleMatches: titleMatches.slice(0, limit),
      contentMatches: contentMatches.slice(0, limit),
    };
  }

  // ---- Attachments ----

  saveAttachmentRecord(record: AttachmentRecord): AttachmentRecord {
    const index = this.db.attachments.findIndex((item) => item.id === record.id);
    if (index < 0) this.db.attachments.push(record);
    else this.db.attachments[index] = record;
    this.persistEntities('attachments', [record.id]);
    return record;
  }

  getAttachment(id: string): AttachmentRecord | null {
    return this.db.attachments.find((a) => a.id === id) ?? null;
  }

  attachmentReferences(id: string): { pages: string[]; threads: string[]; revisions: string[] } {
    const attachment = this.getAttachment(id);
    if (!attachment) throw new Error('附件不存在');
    const referencedIn = (block: Block) => block.props.attachmentId === id || block.props.url === attachment.url;
    const readsAttachment = (message: ChatMessage): boolean => Boolean(message.attachments?.some((item) => item.id === id)
      || message.compactedMessages?.some(readsAttachment));
    return {
      pages: [...new Set(this.db.blocks.filter(referencedIn).map((block) => block.pageId))],
      threads: [...new Set(this.db.messages.filter(readsAttachment).map((message) => message.threadId))],
      revisions: this.db.revisions.filter((revision) => revision.blocksSnapshot.some(referencedIn)).map((revision) => revision.id),
    };
  }

  queueAttachmentDeletion(id: string) {
    const attachment = this.getAttachment(id);
    if (!attachment) return;
    if (Object.values(this.attachmentReferences(id)).some((references) => references.length)) throw new Error('附件仍被页面、对话或历史版本引用');
    this.db.attachments = this.db.attachments.filter((item) => item.id !== id);
    this.db.pendingBlobDeletes = [...(this.db.pendingBlobDeletes || []), attachment.storagePath];
    this.persist('attachments', 'pendingBlobDeletes');
  }

  pendingBlobDeletes(): string[] { return this.db.pendingBlobDeletes || []; }
  completeBlobDeletion(path: string) {
    this.db.pendingBlobDeletes = (this.db.pendingBlobDeletes || []).filter((item) => item !== path);
    this.persist('pendingBlobDeletes');
  }

  getProviderVault(): Record<string, string> { return this.db.providerVault || EMPTY_VAULT; }
  setProviderVault(vault: Record<string, string>) {
    this.db.providerVault = vault;
    this.persist('providerVault');
  }

  findResumedOperation(runId: string, fingerprint: string, effect?: string): ToolOperationRecord | undefined {
    const seen = new Set<string>();
    let current: string | undefined = runId;
    while (current && !seen.has(current)) {
      seen.add(current);
      const stored = this.listToolOperations(current).find((item) => item.receipt.status === 'success'
        && (item.fingerprint === fingerprint || (effect !== undefined && item.effect === effect)));
      if (stored) return stored;
      // Follow both "继续" and "重新生成" ancestry: a twice-regenerated reply must still see the first write.
      const run = this.listRuns().find((item) => item.runId === current);
      current = run?.continuationOf
        ?? (run?.regenerateOf ? this.listRuns().find((item) => item.assistantMessageId === run.regenerateOf)?.runId : undefined);
    }
    return undefined;
  }

  listAttachments(): AttachmentRecord[] {
    return this.db.attachments.slice();
  }

  listRuns(): AiRunSnapshot[] {
    return this.db.aiRuns || [];
  }

  saveRun(run: AiRunSnapshot): void {
    const retained = (this.db.aiRuns || []).filter((prior) => prior.runId !== run.runId);
    const active = retained.filter((prior) => prior.state === 'running' || prior.state === 'queued');
    const terminal = retained
      .filter((prior) => prior.state !== 'running' && prior.state !== 'queued')
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    this.db.aiRuns = [...terminal.slice(-399), ...active, structuredClone(run)];
    // Only this run changed (evicted old runs are detected by storage as missing keys).
    this.persistEntities('aiRuns', [run.runId]);
  }

  updateRunReceipt(assistantMessageId: string, opId: string, receipt: ToolReceipt): void {
    const runs = this.db.aiRuns || [];
    const changed: string[] = [];
    for (const run of runs) {
      if (run.assistantMessageId !== assistantMessageId) continue;
      const idx = run.receipts.findIndex((r) => r.opId === opId);
      if (idx >= 0) {
        run.receipts[idx] = structuredClone(receipt);
        changed.push(run.runId);
      }
    }
    if (changed.length) this.persistEntities('aiRuns', changed);
  }

  getToolOperation(id: string): ToolOperationRecord | undefined {
    return Object.hasOwn(this.db.toolOperations || {}, id) ? this.db.toolOperations?.[id] : undefined;
  }

  recordToolOperation(id: string, record: ToolOperationRecord): void {
    const next = { ...this.db.toolOperations, [id]: structuredClone(record) };
    const entries = Object.entries(next);
    if (entries.length > 500) {
      entries.sort((a, b) => b[1].executedAt.localeCompare(a[1].executedAt));
      this.db.toolOperations = Object.fromEntries(entries.slice(0, 500));
    } else {
      this.db.toolOperations = next;
    }
    this.persist('toolOperations');
  }

  listToolOperations(taskId?: string): ToolOperationRecord[] {
    return Object.values(this.db.toolOperations || {}).filter((op) => !taskId || op.taskId === taskId);
  }

  // ---- Import / Export ----

  importPages(items: ImportPreviewItem[], parentId: string | null = null, actor: 'user' | 'ai' = 'user'): Page[] {
    if (!this.depth) return this.atomic(() => this.importPages(items, parentId, actor), { source: actor });
    const created: Page[] = [];
    const tempToReal = new Map<string, string>();
    for (const item of items) {
      const resolvedParent = item.parentTempId ? tempToReal.get(item.parentTempId) ?? parentId : parentId;
      const p = this.createPage({
        parentId: resolvedParent,
        title: item.title,
        icon: item.icon,
        blocks: item.blocks,
        actor,
      });
      tempToReal.set(item.tempId, p.id);
      created.push(p);
    }
    return created;
  }

  getAiTelemetry() {
    return summarizeTelemetry(this.db.aiTelemetry);
  }

  recordAiTelemetry(event: AiTelemetryEvent): void {
    const state = this.db.aiTelemetry ?? createEmptyTelemetryState();
    this.db.aiTelemetry = recordTelemetryEvent(state, event);
    this.persist('aiTelemetry');
  }

  resetAiTelemetry() {
    this.db.aiTelemetry = createEmptyTelemetryState();
    this.persist('aiTelemetry');
    return summarizeTelemetry(this.db.aiTelemetry);
  }

  exportWorkspace(): {
    exportedAt: string;
    version: string;
    data: WorkspaceDatabase;
    markdownFiles: { pageId: string; fileName: string; markdown: string }[];
  } {
    const activePages = this.listActivePages();
    const markdownFiles = activePages.map((p) => {
      const pageBlocks = this.db.blocks.filter((b) => b.pageId === p.id).sort((a, b) => a.orderKey - b.orderKey);
      const safeName = (p.title || p.id).replace(/[\\/:*?"<>|]/g, '_');
      return {
        pageId: p.id,
        fileName: `${safeName}.md`,
        markdown: blocksToMarkdown(p.title, pageBlocks),
      };
    });
    return {
      exportedAt: new Date().toISOString(),
      version: '1.0',
      data: {
        ...this.db, providerVault: undefined, pendingBlobDeletes: undefined, workspaceEvents: undefined,
        aiRuns: undefined, toolOperations: undefined, aiTelemetry: undefined, appliedOps: {},
      },
      markdownFiles,
    };
  }
}
