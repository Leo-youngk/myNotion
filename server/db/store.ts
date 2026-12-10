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
  WebSearchMode,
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
    const cloned = structuredClone(db);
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
    this.db.threads.unshift(thread);
    this.touchRecent('thread', thread.id);
    this.persistEntities('threads', [thread.id]);
    return thread;
  }

  updateThread(
    threadId: string,
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'reasoningEffort' | 'agentId' | 'scope' | 'pinned' | 'draft' | 'state' | 'linkedPageId' | 'projectId' | 'styleId' | 'activePresetId' | 'webSearchMode' | 'contextCheckpoint'>>
  ): ChatThread {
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
    if (patch.projectId !== undefined) thread.projectId = patch.projectId;
    if (patch.styleId !== undefined) thread.styleId = patch.styleId;
    if (patch.activePresetId !== undefined) thread.activePresetId = patch.activePresetId;
    if (patch.webSearchMode !== undefined) thread.webSearchMode = patch.webSearchMode;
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

    if (input.id) {
      const existing = this.db.agents.find((a) => a.id === input.id);
      if (existing) {
        existing.name = input.name.trim() || existing.name;
        existing.icon = input.icon || existing.icon;
        existing.description = input.description;
        existing.instructions = input.instructions;
        existing.defaultScope = input.defaultScope;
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
      name: input.name.trim() || '自定义代理',
      icon: input.icon || '✦',
      description: input.description,
      instructions: input.instructions,
      defaultScope: input.defaultScope,
      capabilityProfile: normalizedProfile ?? 'workspace_admin',
      ...(enableYoutube !== undefined ? { enableYoutube } : {}),
      createdAt: new Date().toISOString(),
    };
    this.db.agents.push(agent);
    this.persist('agents');
    return agent;
  }

  deleteAgent(agentId: string): void {
    if (!this.depth) return this.atomic(() => this.deleteAgent(agentId));
    const target = this.db.agents.find((a) => a.id === agentId);
    if (!target || target.isDefault) {
      throw new Error('默认个人 AI 不能删除');
    }
    this.db.agents = this.db.agents.filter((a) => a.id !== agentId);
    const touched: WorkspaceField[] = ['agents'];
    let threadsChanged = false;
    for (const thread of this.db.threads) {
      if (thread.agentId === agentId) {
        thread.agentId = DEFAULT_ADMIN_AGENT_ID;
        threadsChanged = true;
      }
    }
    if (threadsChanged) touched.push('threads');
    let projectsChanged = false;
    for (const project of this.db.projects || []) {
      if (project.defaultAgentId === agentId) {
        project.defaultAgentId = null;
        projectsChanged = true;
      }
    }
    if (projectsChanged) touched.push('projects');
    this.persist(...touched);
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
    name: string;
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
    if (!Array.isArray(this.db.projects)) this.db.projects = [];
    const now = new Date().toISOString();
    const validPageIds = (ids?: string[]) =>
      Array.isArray(ids)
        ? [...new Set(ids)].filter((id) => typeof id === 'string' && Boolean(this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt)).slice(0, 30)
        : [];
    const validParent = (id?: string | null) =>
      id && this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt ? id : null;
    const validWebMode = (mode?: WebSearchMode | null): WebSearchMode | null =>
      mode && ['auto', 'force', 'deep_research', 'off'].includes(mode) ? mode : null;

    if (input.id) {
      const existing = this.db.projects.find((p) => p.id === input.id);
      if (existing) {
        existing.name = (input.name ?? existing.name).trim().slice(0, 80) || existing.name;
        if (input.icon !== undefined) existing.icon = input.icon.trim().slice(0, 32) || 'folder';
        if (input.description !== undefined) existing.description = input.description.slice(0, 400);
        if (input.instructions !== undefined) existing.instructions = input.instructions.slice(0, 16_000);
        if (input.knowledgePageIds !== undefined) existing.knowledgePageIds = validPageIds(input.knowledgePageIds);
        if (input.defaultParentPageId !== undefined) existing.defaultParentPageId = validParent(input.defaultParentPageId);
        if (input.defaultStyleId !== undefined) existing.defaultStyleId = input.defaultStyleId || null;
        if (input.defaultAgentId !== undefined) existing.defaultAgentId = input.defaultAgentId || null;
        if (input.defaultModelRef !== undefined) existing.defaultModelRef = input.defaultModelRef || null;
        if (input.defaultWebSearchMode !== undefined) existing.defaultWebSearchMode = validWebMode(input.defaultWebSearchMode);
        if (input.pinned !== undefined) existing.pinned = Boolean(input.pinned);
        existing.updatedAt = now;
        this.persistEntities('projects', [existing.id]);
        return existing;
      }
    }

    const project: WorkspaceProject = {
      id: this.nextId('proj'),
      name: (input.name || '').trim().slice(0, 80) || '新项目空间',
      icon: (input.icon || '').trim().slice(0, 32) || 'folder',
      description: (input.description || '').slice(0, 400),
      instructions: (input.instructions || '').slice(0, 16_000),
      knowledgePageIds: validPageIds(input.knowledgePageIds),
      defaultParentPageId: validParent(input.defaultParentPageId),
      defaultStyleId: input.defaultStyleId || null,
      defaultAgentId: input.defaultAgentId || null,
      defaultModelRef: input.defaultModelRef || null,
      defaultWebSearchMode: validWebMode(input.defaultWebSearchMode),
      pinned: Boolean(input.pinned),
      createdAt: now,
      updatedAt: now,
    };
    this.db.projects.unshift(project);
    this.persistEntities('projects', [project.id]);
    return project;
  }

  /** Atomically creates a new reference note and binds it to the project's knowledge base. */
  createProjectKnowledgePage(
    projectId: string,
    input: { title?: string; icon?: string | null; parentId?: string | null; blocks?: import('../../src/types/workspace').BlockInput[] } = {},
  ): { page: PageWithBlocks; project: WorkspaceProject } {
    return this.atomic(() => {
      const project = this.getProject(projectId);
      if (!project) throw new Error('项目空间不存在');
      const existingActiveCount = project.knowledgePageIds.filter((id) => {
        const meta = this.getPageMeta(id);
        return Boolean(meta && !meta.deletedAt);
      }).length;
      if (existingActiveCount >= 30) {
        throw new Error('单个项目最多绑定 30 篇参考笔记');
      }
      const fallbackParent = project.defaultParentPageId && this.getPageMeta(project.defaultParentPageId) && !this.getPageMeta(project.defaultParentPageId)?.deletedAt
        ? project.defaultParentPageId
        : null;
      const parentId = input.parentId !== undefined ? input.parentId : fallbackParent;
      const page = this.createPage({
        title: (input.title || `${project.name} 参考笔记`).trim().slice(0, 120),
        icon: input.icon ?? 'symbol:file-text',
        parentId,
        blocks: input.blocks,
        actor: 'user',
      });
      const updated = this.upsertProject({
        id: project.id,
        name: project.name,
        knowledgePageIds: [...project.knowledgePageIds, page.id],
      });
      return { page, project: updated };
    }, { source: 'user' });
  }

  deleteProject(projectId: string): void {
    if (!this.depth) return this.atomic(() => this.deleteProject(projectId));
    if (!Array.isArray(this.db.projects)) return;
    this.db.projects = this.db.projects.filter((p) => p.id !== projectId);
    for (const thread of this.db.threads) {
      if (thread.projectId === projectId) thread.projectId = null;
    }
    if (Array.isArray(this.db.rulePresets)) {
      for (const preset of this.db.rulePresets) {
        if (preset.projectId === projectId) preset.projectId = null;
      }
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
    name: string;
    icon?: string;
    description?: string;
    triggerHint?: string;
    promptInstruction: string;
    structureOutline?: string[];
    titleTemplate?: string;
    targetParentPageId?: string | null;
    targetPageId?: string | null;
    writePolicy: RuleWritePolicy;
    showInQuickActions?: boolean;
    projectId?: string | null;
  }): RulePreset {
    if (!Array.isArray(this.db.rulePresets)) this.db.rulePresets = [];
    const now = new Date().toISOString();
    const policy: RuleWritePolicy = ['chat_only', 'create_new', 'append_target', 'ask_first'].includes(input.writePolicy)
      ? input.writePolicy
      : 'create_new';
    const outline = Array.isArray(input.structureOutline)
      ? input.structureOutline.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
      : undefined;
    const validPage = (id?: string | null) =>
      id && this.getPageMeta(id) && !this.getPageMeta(id)?.deletedAt ? id : null;

    if (input.id) {
      const existing = this.db.rulePresets.find((item) => item.id === input.id);
      if (existing) {
        existing.name = (input.name || existing.name).trim().slice(0, 60) || existing.name;
        if (input.icon !== undefined) existing.icon = input.icon.trim().slice(0, 32) || 'file-text';
        if (input.description !== undefined) existing.description = input.description.slice(0, 240);
        if (input.triggerHint !== undefined) existing.triggerHint = input.triggerHint.slice(0, 200);
        existing.promptInstruction = (input.promptInstruction ?? existing.promptInstruction).slice(0, 12_000);
        if (outline !== undefined) existing.structureOutline = outline;
        if (input.titleTemplate !== undefined) existing.titleTemplate = input.titleTemplate.slice(0, 120);
        if (input.targetParentPageId !== undefined) existing.targetParentPageId = validPage(input.targetParentPageId);
        if (input.targetPageId !== undefined) existing.targetPageId = validPage(input.targetPageId);
        existing.writePolicy = policy;
        if (input.showInQuickActions !== undefined) existing.showInQuickActions = Boolean(input.showInQuickActions);
        if (input.projectId !== undefined) existing.projectId = input.projectId || null;
        existing.updatedAt = now;
        this.persistEntities('rulePresets', [existing.id]);
        return existing;
      }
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
      writePolicy: policy,
      showInQuickActions: input.showInQuickActions ?? true,
      projectId: input.projectId || null,
      isBuiltIn: false,
      updatedAt: now,
    };
    this.db.rulePresets.push(preset);
    this.persistEntities('rulePresets', [preset.id]);
    return preset;
  }

  deleteRulePreset(presetId: string): void {
    if (!Array.isArray(this.db.rulePresets)) return;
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
    name: string;
    description?: string;
    instructions: string;
    writeMode: StyleWriteMode;
  }): OutputStyle {
    if (!Array.isArray(this.db.outputStyles)) this.db.outputStyles = [];
    const writeMode: StyleWriteMode = ['inherit', 'read_only', 'create_only', 'auto_write'].includes(input.writeMode)
      ? input.writeMode
      : 'inherit';

    if (input.id) {
      const existing = this.db.outputStyles.find((item) => item.id === input.id);
      if (existing) {
        existing.name = (input.name || existing.name).trim().slice(0, 48) || existing.name;
        if (input.description !== undefined) existing.description = input.description.slice(0, 200);
        existing.instructions = (input.instructions ?? existing.instructions).slice(0, 8_000);
        existing.writeMode = writeMode;
        this.persistEntities('outputStyles', [existing.id]);
        return existing;
      }
    }

    const style: OutputStyle = {
      id: this.nextId('style'),
      name: (input.name || '').trim().slice(0, 48) || '自定义风格',
      description: (input.description || '').slice(0, 200),
      instructions: (input.instructions || '').slice(0, 8_000),
      writeMode,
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

  getWebSearchConfig() {
    return this.db.webSearchConfig ? { ...this.db.webSearchConfig } : undefined;
  }

  setWebSearchConfig(config: NonNullable<WorkspaceDatabase['webSearchConfig']>) {
    this.db.webSearchConfig = { ...config };
    this.persist('webSearchConfig');
  }

  getWebSearchUsage() {
    return this.db.webSearchUsage ? { ...this.db.webSearchUsage } : undefined;
  }

  setWebSearchUsage(usage: NonNullable<WorkspaceDatabase['webSearchUsage']>) {
    this.db.webSearchUsage = { ...usage };
    this.persist('webSearchUsage');
  }

  findResumedOperation(runId: string, fingerprint: string): ToolOperationRecord | undefined {
    const seen = new Set<string>();
    let current: string | undefined = runId;
    while (current && !seen.has(current)) {
      seen.add(current);
      const stored = this.listToolOperations(current).find((item) => item.fingerprint === fingerprint && item.receipt.status === 'success');
      if (stored) return stored;
      current = this.listRuns().find((run) => run.runId === current)?.continuationOf;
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
