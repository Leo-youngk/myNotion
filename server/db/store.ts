import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttachmentRecord,
  Block,
  BlockOperation,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  ContextScope,
  ImportPreviewItem,
  Page,
  PageRevision,
  PageWithBlocks,
  PersonalAgent,
  RecentItem,
  SearchResultItem,
  ThemePreference,
} from '../../src/types/workspace';
import {
  applyBlockOperations,
  blocksToMarkdown,
  extractBacklinkIds,
  extractBlockPlainText,
  extractSnippet,
  normalizeSearchText,
  wouldCreateCycle,
} from '../../src/lib/workspaceLogic';
import { createSeedDatabase, type WorkspaceDatabase } from './seed';

export class RevisionConflictError extends Error {
  currentPage: PageWithBlocks;
  constructor(currentPage: PageWithBlocks) {
    super('页面版本冲突，已被其他操作更新');
    this.name = 'RevisionConflictError';
    this.currentPage = currentPage;
  }
}

export class WorkspaceStore {
  private db: WorkspaceDatabase;
  private filePath: string | null;
  private persistSeq = 0;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dataFilePath: string | null = path.resolve(process.cwd(), '.data', 'workspace.json')) {
    this.filePath = dataFilePath;
    this.db = this.load();
  }

  private load(): WorkspaceDatabase {
    if (!this.filePath) {
      return createSeedDatabase();
    }
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw) as WorkspaceDatabase;
        if (parsed && Array.isArray(parsed.pages) && Array.isArray(parsed.blocks)) {
          return parsed;
        }
      }
    } catch (err) {
      console.error('Failed to read workspace store, recreating seed:', err);
    }
    const seed = createSeedDatabase();
    this.db = seed;
    this.writeNow();
    return seed;
  }

  private persist(): void {
    if (!this.filePath) return;
    // Coalesce bursts of writes (e.g. one per streamed AI token) into a single disk write.
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.writeNow();
    }, 250);
  }

  /** Writes pending state to disk immediately (call on shutdown). */
  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.writeNow();
  }

  private writeNow(): void {
    if (!this.filePath) return;
    let tmp = '';
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      this.persistSeq += 1;
      tmp = `${this.filePath}.${process.pid}.${Date.now()}.${this.persistSeq}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.db), 'utf-8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error('Failed to persist workspace store:', err);
      if (tmp && fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  private nextId(prefix: string): string {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }

  // ---- Theme & Settings ----

  getTheme(): ThemePreference {
    return this.db.theme;
  }

  setTheme(theme: ThemePreference): ThemePreference {
    this.db.theme = theme;
    this.persist();
    return theme;
  }

  getDefaultModelRef(): string {
    return this.db.defaultModelRef;
  }

  setDefaultModelRef(modelRef: string): string {
    this.db.defaultModelRef = modelRef;
    this.persist();
    return modelRef;
  }

  /** Optional faster model used for inline AI editing; empty = use default model. */
  getFastModelRef(): string {
    return this.db.fastModelRef || '';
  }

  setFastModelRef(modelRef: string): string {
    this.db.fastModelRef = modelRef;
    this.persist();
    return modelRef;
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
    this.persist();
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
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) return null;
    const blocks = this.db.blocks
      .filter((b) => b.pageId === pageId)
      .sort((a, b) => a.orderKey - b.orderKey);
    const children = this.db.pages
      .filter((p) => p.parentId === pageId && !p.deletedAt)
      .sort((a, b) => a.orderKey - b.orderKey);

    // Compute backlinks from other active pages
    const backlinks: { pageId: string; title: string; icon: string | null }[] = [];
    const activePages = this.listActivePages();
    for (const candidate of activePages) {
      if (candidate.id === pageId) continue;
      const candBlocks = this.db.blocks.filter((b) => b.pageId === candidate.id);
      const refs = extractBacklinkIds(candBlocks);
      if (refs.includes(pageId)) {
        backlinks.push({ pageId: candidate.id, title: candidate.title, icon: candidate.icon });
      }
    }

    return { ...page, blocks, children, backlinks };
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
    if (input.opId && this.db.appliedOps[input.opId]) {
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
      title: input.title?.trim() || '无标题',
      icon: input.icon ?? null,
      coverKey: input.coverKey ?? null,
      orderKey: maxOrder + 1000,
      favorite: false,
      revision: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.db.pages.push(page);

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

    this.db.blocks.push(...initialBlocks);

    // If created inside a parent page, also append a subpage link block in the parent
    if (parentId) {
      const parentBlocks = this.db.blocks.filter((b) => b.pageId === parentId);
      const maxParentOrder = parentBlocks.reduce((m, b) => Math.max(m, b.orderKey), 0);
      this.db.blocks.push({
        id: this.nextId('blk'),
        pageId: parentId,
        parentBlockId: null,
        orderKey: maxParentOrder + 1000,
        type: 'subpage',
        content: page.title,
        props: { targetPageId: id },
        updatedAt: now,
      });
    }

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

    if (input.opId) {
      this.db.appliedOps[input.opId] = { pageId: id, revision: 1, createdAt: now };
    }

    this.touchRecent('page', id);
    this.persist();
    return this.getPage(id)!;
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
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) throw new Error('页面不存在');

    if (patch.baseRevision !== undefined && patch.baseRevision !== page.revision) {
      throw new RevisionConflictError(this.getPage(pageId)!);
    }

    if (patch.parentId !== undefined && patch.parentId !== page.parentId) {
      if (patch.parentId !== null) {
        const targetParent = this.db.pages.find((p) => p.id === patch.parentId && !p.deletedAt);
        if (!targetParent) throw new Error('目标父页面不存在');
      }
      if (wouldCreateCycle(this.db.pages, pageId, patch.parentId)) {
        throw new Error('不能将页面移动到自身或其子页面下');
      }
      page.parentId = patch.parentId;
    }

    if (patch.title !== undefined) {
      page.title = patch.title;
      // Sync subpage reference block text
      for (const b of this.db.blocks) {
        if (b.type === 'subpage' && b.props.targetPageId === pageId) {
          b.content = patch.title || '无标题';
        }
      }
    }
    if (patch.icon !== undefined) page.icon = patch.icon;
    if (patch.coverKey !== undefined) page.coverKey = patch.coverKey;
    if (patch.favorite !== undefined) page.favorite = patch.favorite;

    const now = new Date().toISOString();
    page.revision += 1;
    page.updatedAt = now;
    this.persist();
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
  ): { page: PageWithBlocks; deduplicated: boolean; previousRevision: number } {
    if (input.opId && this.db.appliedOps[input.opId]) {
      const existing = this.getPage(pageId);
      if (existing) {
        return { page: existing, deduplicated: true, previousRevision: Math.max(1, existing.revision - 1) };
      }
    }

    const page = this.db.pages.find((p) => p.id === pageId && !p.deletedAt);
    if (!page) throw new Error('页面不存在或已删除');

    if (input.baseRevision !== undefined && input.baseRevision !== page.revision) {
      throw new RevisionConflictError(this.getPage(pageId)!);
    }

    const prevRev = page.revision;
    const now = new Date().toISOString();
    const existingBlocks = this.db.blocks.filter((b) => b.pageId === pageId);
    const updatedBlocks = applyBlockOperations(
      existingBlocks,
      pageId,
      input.operations,
      now,
      () => this.nextId('blk')
    );

    // Replace blocks for this page atomically in memory
    this.db.blocks = [
      ...this.db.blocks.filter((b) => b.pageId !== pageId),
      ...updatedBlocks,
    ];

    if (input.title !== undefined) {
      page.title = input.title;
      for (const b of this.db.blocks) {
        if (b.type === 'subpage' && b.props.targetPageId === pageId) {
          b.content = input.title || '无标题';
        }
      }
    }

    page.revision += 1;
    page.updatedAt = now;

    // Record revision snapshot (keep last 40 per page)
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
    const pageRevs = this.db.revisions.filter((r) => r.pageId === pageId);
    if (pageRevs.length > 40) {
      const keepIds = new Set(pageRevs.slice(0, 40).map((r) => r.id));
      this.db.revisions = this.db.revisions.filter((r) => r.pageId !== pageId || keepIds.has(r.id));
    }

    if (input.opId) {
      this.db.appliedOps[input.opId] = { pageId, revision: page.revision, createdAt: now };
    }

    this.persist();
    return { page: this.getPage(pageId)!, deduplicated: false, previousRevision: prevRev };
  }

  listPageRevisions(pageId: string): PageRevision[] {
    return this.db.revisions
      .filter((r) => r.pageId === pageId)
      .sort((a, b) => b.newRevision - a.newRevision);
  }

  restorePageRevision(pageId: string, revisionNumber: number): PageWithBlocks {
    const rev = this.db.revisions.find((r) => r.pageId === pageId && r.newRevision === revisionNumber);
    if (!rev) throw new Error('未找到指定历史版本');
    const result = this.applyPageOps(pageId, {
      title: rev.title,
      operations: [
        {
          type: 'replace_all',
          blocks: rev.blocksSnapshot.map((b) => ({
            id: b.id,
            parentBlockId: b.parentBlockId,
            type: b.type,
            content: b.content,
            props: b.props,
          })),
        },
      ],
      actor: 'user',
      summary: `恢复至版本 r${revisionNumber}`,
    });
    return result.page;
  }

  trashPage(pageId: string): Page {
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) throw new Error('页面不存在');
    const now = new Date().toISOString();
    // Soft-delete page and its descendants
    const toTrash = new Set<string>([pageId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of this.db.pages) {
        if (p.parentId && toTrash.has(p.parentId) && !toTrash.has(p.id)) {
          toTrash.add(p.id);
          changed = true;
        }
      }
    }
    for (const p of this.db.pages) {
      if (toTrash.has(p.id)) {
        p.deletedAt = now;
        p.favorite = false;
      }
    }
    this.persist();
    return page;
  }

  restorePage(pageId: string): Page {
    const page = this.db.pages.find((p) => p.id === pageId);
    if (!page) throw new Error('页面不存在');
    // If parent is still trashed, move to root
    if (page.parentId) {
      const parent = this.db.pages.find((p) => p.id === page.parentId);
      if (!parent || parent.deletedAt) {
        page.parentId = null;
      }
    }
    page.deletedAt = null;
    page.updatedAt = new Date().toISOString();
    this.persist();
    return page;
  }

  permanentlyDeletePage(pageId: string): void {
    const page = this.db.pages.find((p) => p.id === pageId && p.deletedAt);
    if (!page) throw new Error('仅支持永久删除回收站中的页面');
    this.db.pages = this.db.pages.filter((p) => p.id !== pageId);
    this.db.blocks = this.db.blocks.filter((b) => b.pageId !== pageId);
    this.db.revisions = this.db.revisions.filter((r) => r.pageId !== pageId);
    this.db.recent = this.db.recent.filter((r) => !(r.kind === 'page' && r.targetId === pageId));
    this.persist();
  }

  // ---- Chat Threads & Messages ----

  listThreads(): ChatThread[] {
    return this.db.threads
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }

  getThread(threadId: string): ChatThreadWithMessages | null {
    const thread = this.db.threads.find((t) => t.id === threadId);
    if (!thread) return null;
    const messages = this.db.messages
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { ...thread, messages };
  }

  createThread(input: {
    id?: string;
    title: string;
    modelRef: string;
    agentId: string;
    scope: ContextScope;
    linkedPageId?: string | null;
  }): ChatThread {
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
      createdAt: now,
      updatedAt: now,
    };
    this.db.threads.unshift(thread);
    this.touchRecent('thread', thread.id);
    this.persist();
    return thread;
  }

  updateThread(
    threadId: string,
    patch: Partial<Pick<ChatThread, 'title' | 'modelRef' | 'agentId' | 'scope' | 'pinned' | 'draft' | 'state' | 'linkedPageId'>>
  ): ChatThread {
    const thread = this.db.threads.find((t) => t.id === threadId);
    if (!thread) throw new Error('对话不存在');
    if (patch.title !== undefined) thread.title = patch.title;
    if (patch.modelRef !== undefined) thread.modelRef = patch.modelRef;
    if (patch.agentId !== undefined) thread.agentId = patch.agentId;
    if (patch.scope !== undefined) thread.scope = patch.scope;
    if (patch.pinned !== undefined) thread.pinned = patch.pinned;
    if (patch.draft !== undefined) thread.draft = patch.draft;
    if (patch.state !== undefined) thread.state = patch.state;
    if (patch.linkedPageId !== undefined) thread.linkedPageId = patch.linkedPageId;
    thread.updatedAt = new Date().toISOString();
    this.persist();
    return thread;
  }

  deleteThread(threadId: string): void {
    this.db.threads = this.db.threads.filter((t) => t.id !== threadId);
    this.db.messages = this.db.messages.filter((m) => m.threadId !== threadId);
    this.db.recent = this.db.recent.filter((r) => !(r.kind === 'thread' && r.targetId === threadId));
    this.persist();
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
    this.persist();
    return record;
  }

  updateMessage(messageId: string, patch: Partial<ChatMessage>): ChatMessage | null {
    const msg = this.db.messages.find((m) => m.id === messageId);
    if (!msg) return null;
    Object.assign(msg, patch);
    this.persist();
    return msg;
  }

  compactThread(threadId: string, summaryText: string): ChatThreadWithMessages {
    const thread = this.getThread(threadId);
    if (!thread) throw new Error('对话不存在');
    if (thread.messages.length <= 2) return thread;
    const original = thread.messages.slice();
    this.db.messages = this.db.messages.filter((m) => m.threadId !== threadId);
    this.addMessage({
      threadId,
      role: 'system',
      content: summaryText,
      status: 'complete',
      compactedMessages: original,
    });
    this.persist();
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
  }): PersonalAgent {
    if (input.id) {
      const existing = this.db.agents.find((a) => a.id === input.id);
      if (existing) {
        existing.name = input.name.trim() || existing.name;
        existing.icon = input.icon || existing.icon;
        existing.description = input.description;
        existing.instructions = input.instructions;
        existing.defaultScope = input.defaultScope;
        this.persist();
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
      createdAt: new Date().toISOString(),
    };
    this.db.agents.push(agent);
    this.persist();
    return agent;
  }

  deleteAgent(agentId: string): void {
    const target = this.db.agents.find((a) => a.id === agentId);
    if (!target || target.isDefault) {
      throw new Error('默认个人 AI 不能删除');
    }
    this.db.agents = this.db.agents.filter((a) => a.id !== agentId);
    this.persist();
  }

  // ---- Search (Pages + Blocks + Threads with CN Simplified/Traditional normalization) ----

  searchWorkspace(
    query: string,
    kinds: ('page' | 'thread')[] = ['page', 'thread'],
    limit = 30
  ): { titleMatches: SearchResultItem[]; contentMatches: SearchResultItem[] } {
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
        const pageBlocks = this.db.blocks.filter((b) => b.pageId === page.id);
        for (const blk of pageBlocks) {
          const text = extractBlockPlainText(blk);
          if (!text) continue;
          if (normalizeSearchText(text).includes(normQ)) {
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
          const threadMsgs = this.db.messages.filter((m) => m.threadId === thread.id);
          for (const m of threadMsgs) {
            if (normalizeSearchText(m.content).includes(normQ)) {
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
    this.db.attachments.push(record);
    this.persist();
    return record;
  }

  getAttachment(id: string): AttachmentRecord | null {
    return this.db.attachments.find((a) => a.id === id) ?? null;
  }

  // ---- Import / Export ----

  importPages(items: ImportPreviewItem[], parentId: string | null = null): Page[] {
    const created: Page[] = [];
    const tempToReal = new Map<string, string>();
    for (const item of items) {
      const resolvedParent = item.parentTempId ? tempToReal.get(item.parentTempId) ?? parentId : parentId;
      const p = this.createPage({
        parentId: resolvedParent,
        title: item.title,
        icon: item.icon,
        blocks: item.blocks,
        actor: 'user',
      });
      tempToReal.set(item.tempId, p.id);
      created.push(p);
    }
    return created;
  }

  exportWorkspace(): {
    exportedAt: string;
    version: string;
    data: WorkspaceDatabase;
    markdownFiles: { pageId: string; fileName: string; markdown: string }[];
  } {
    const activePages = this.listActivePages();
    const markdownFiles = activePages.map((p) => {
      const pageBlocks = this.db.blocks.filter((b) => b.pageId === p.id);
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
      data: this.db,
      markdownFiles,
    };
  }
}
