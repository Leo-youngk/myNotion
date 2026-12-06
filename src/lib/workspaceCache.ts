import type {
  BootstrapPayload,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  PageWithBlocks,
  ToolReceipt,
} from '../types/workspace';
import { api } from './api';
import { offlineStore } from './offlineStore';
import { SharedRead } from './sharedRead';

const MAX_CACHED_THREADS = 40;
const MAX_CACHED_PAGES = 40;
const PREFETCH_COOLDOWN_MS = 1_500;

function mergeToolReceipts(
  localReceipts: readonly ToolReceipt[] | undefined,
  incomingReceipts: readonly ToolReceipt[] | undefined,
): ToolReceipt[] | undefined {
  if (!localReceipts?.length && !incomingReceipts?.length) return incomingReceipts ? [...incomingReceipts] : localReceipts ? [...localReceipts] : undefined;
  const confirmedOriginals = new Set<string>();
  for (const r of [...(localReceipts || []), ...(incomingReceipts || [])]) {
    const m = /^confirm-(.+):confirmed$/.exec(r.opId);
    if (m) confirmedOriginals.add(m[1]);
  }
  const byOp = new Map<string, ToolReceipt>();
  const order: string[] = [];
  const put = (r: ToolReceipt) => {
    if (r.status === 'pending_confirmation' && confirmedOriginals.has(r.opId)) return;
    const key = r.uiCardId ? 'ui:' + r.uiCardId : r.opId;
    const prev = byOp.get(key);
    if (!prev) {
      order.push(key);
      byOp.set(key, r);
      return;
    }
    if (prev.status !== 'pending_confirmation' && r.status === 'pending_confirmation') return;
    if (r.uiCardId && prev.status === 'cancelled' && r.status !== 'cancelled') return;
    byOp.set(key, r);
  };
  for (const r of localReceipts || []) put(r);
  for (const r of incomingReceipts || []) put(r);
  return order.map((id) => byOp.get(id)!);
}

const copyMessages = (messages: readonly ChatMessage[]) => messages.map(message => message.toolReceipts?.some(r => r.uiCardId)
  ? { ...message, toolReceipts: mergeToolReceipts(undefined, message.toolReceipts) } : message);

/**
 * Pure message reconciliation for stale-while-revalidate chat history:
 * - Respects thread compaction snapshots directly (including repeated compactions).
 * - Prevents stale cached responses from truncating an active or just-finished assistant turn.
 * - Preserves chronological order by `createdAt`.
 */
export function mergeThreadMessages(
  local: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): ChatMessage[] {
  if (!local.length) return copyMessages(incoming);
  if (!incoming.length) return copyMessages(local);

  // If incoming contains a newer compacted summary message that local doesn't have, trust the compacted timeline.
  const incomingCompacted = incoming.find((m) => m.role === 'system' && Array.isArray(m.compactedMessages));
  if (incomingCompacted && !local.some((m) => m.id === incomingCompacted.id)) {
    return copyMessages(incoming);
  }

  const byId = new Map<string, ChatMessage>();
  for (const msg of local) {
    byId.set(msg.id, msg);
  }

  for (const next of incoming) {
    const prev = byId.get(next.id);
    if (!prev) {
      byId.set(next.id, next);
      continue;
    }

    const prevTerminal = prev.status === 'complete' || prev.status === 'error' || prev.status === 'interrupted';
    const nextTerminal = next.status === 'complete' || next.status === 'error' || next.status === 'interrupted';

    // Prefer whichever has terminal status; if both streaming or both terminal, prefer richer content/receipts.
    const pickContent =
      next.content.length >= prev.content.length || (nextTerminal && !prevTerminal && next.content.length > 0)
        ? next.content
        : prev.content;
    const pickReceipts = mergeToolReceipts(prev.toolReceipts, next.toolReceipts);
    const pickStatus = nextTerminal ? next.status : prevTerminal ? prev.status : next.status;

    byId.set(next.id, {
      ...prev,
      ...next,
      content: pickContent,
      status: pickStatus,
      toolReceipts: pickReceipts,
      usage: next.usage ?? prev.usage,
      error: pickStatus === 'complete' ? undefined : (next.error ?? prev.error),
    });
  }

  return Array.from(byId.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function mergeThreadRecord(
  existing: ChatThreadWithMessages | undefined,
  incoming: ChatThreadWithMessages,
): ChatThreadWithMessages {
  if (!existing) return incoming;
  const incomingNewer = incoming.updatedAt.localeCompare(existing.updatedAt) >= 0;
  return {
    ...(incomingNewer ? existing : incoming),
    ...(incomingNewer ? incoming : existing),
    messages: mergeThreadMessages(existing.messages, incoming.messages),
    latestRun: incoming.latestRun !== undefined ? incoming.latestRun : existing.latestRun,
  };
}

/**
 * Computes the slice window for progressive rendering of long chat histories.
 * Always keeps the latest `visibleCount` messages immediately mounted.
 */
export function computeVisibleMessageWindow(
  total: number,
  visibleCount: number,
): { startIndex: number; hiddenCount: number } {
  if (total <= 0 || visibleCount <= 0) return { startIndex: 0, hiddenCount: 0 };
  const startIndex = Math.max(0, total - visibleCount);
  return { startIndex, hiddenCount: startIndex };
}

/**
 * Fast structural diff for BootstrapPayload, avoiding full JSON.stringify on every refresh.
 */
export function hasBootstrapChanged(prev: BootstrapPayload | null, next: BootstrapPayload): boolean {
  if (!prev) return true;
  if (
    prev.eventCursor !== next.eventCursor ||
    prev.theme !== next.theme ||
    prev.defaultModelRef !== next.defaultModelRef ||
    prev.fastModelRef !== next.fastModelRef ||
    prev.aiAvatar !== next.aiAvatar ||
    prev.pages.length !== next.pages.length ||
    prev.trashedPages.length !== next.trashedPages.length ||
    prev.threads.length !== next.threads.length ||
    prev.recent.length !== next.recent.length ||
    prev.agents.length !== next.agents.length ||
    prev.providers.length !== next.providers.length
  ) {
    return true;
  }

  for (let i = 0; i < next.pages.length; i++) {
    const a = prev.pages[i];
    const b = next.pages[i];
    if (
      a.id !== b.id ||
      a.revision !== b.revision ||
      a.title !== b.title ||
      a.icon !== b.icon ||
      a.coverKey !== b.coverKey ||
      a.favorite !== b.favorite ||
      a.parentId !== b.parentId ||
      a.orderKey !== b.orderKey
    ) {
      return true;
    }
  }

  for (let i = 0; i < next.trashedPages.length; i++) {
    const a = prev.trashedPages[i];
    const b = next.trashedPages[i];
    if (a.id !== b.id || a.revision !== b.revision || a.title !== b.title || a.deletedAt !== b.deletedAt) {
      return true;
    }
  }

  for (let i = 0; i < next.threads.length; i++) {
    const a = prev.threads[i];
    const b = next.threads[i];
    if (
      a.id !== b.id ||
      a.updatedAt !== b.updatedAt ||
      a.title !== b.title ||
      a.pinned !== b.pinned ||
      a.state !== b.state ||
      a.agentId !== b.agentId ||
      a.modelRef !== b.modelRef ||
      a.reasoningEffort !== b.reasoningEffort
    ) {
      return true;
    }
  }

  for (let i = 0; i < next.agents.length; i++) {
    const a = prev.agents[i];
    const b = next.agents[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.icon !== b.icon ||
      a.description !== b.description ||
      a.capabilityProfile !== b.capabilityProfile ||
      a.defaultScope !== b.defaultScope ||
      a.instructions !== b.instructions
    ) {
      return true;
    }
  }

  for (let i = 0; i < next.providers.length; i++) {
    const a = prev.providers[i];
    const b = next.providers[i];
    if (
      a.id !== b.id ||
      a.configured !== b.configured ||
      a.baseUrlDisplay !== b.baseUrlDisplay ||
      a.models.length !== b.models.length
    ) {
      return true;
    }
    for (let j = 0; j < b.models.length; j++) {
      if (a.models[j].id !== b.models[j].id || a.models[j].label !== b.models[j].label || JSON.stringify(a.models[j].reasoning) !== JSON.stringify(b.models[j].reasoning)) {
        return true;
      }
    }
  }

  for (let i = 0; i < next.recent.length; i++) {
    const a = prev.recent[i];
    const b = next.recent[i];
    if (a.targetId !== b.targetId || a.lastOpenedAt !== b.lastOpenedAt || a.title !== b.title || a.icon !== b.icon) {
      return true;
    }
  }

  return false;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number, onEvict?: (evicted: K) => void) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      onEvict?.(oldest);
    }
  }
}

class ThreadCache {
  private entries = new Map<string, ChatThreadWithMessages>();
  private fetchedAt = new Map<string, number>();
  private reads = new SharedRead<ChatThreadWithMessages>();
  private generation = 0;

  getSync(threadId: string | null): ChatThreadWithMessages | undefined {
    if (!threadId) return undefined;
    const hit = this.entries.get(threadId);
    if (hit) {
      // Touch for LRU recency
      this.entries.delete(threadId);
      this.entries.set(threadId, hit);
    }
    return hit;
  }

  set(thread: ChatThreadWithMessages, persistToIdb = true): ChatThreadWithMessages {
    const merged = mergeThreadRecord(this.entries.get(thread.id), thread);
    lruSet(this.entries, thread.id, merged, MAX_CACHED_THREADS, (evicted) => this.fetchedAt.delete(evicted));
    if (persistToIdb) {
      void offlineStore.setThread(merged);
    }
    return merged;
  }

  /**
   * Immediately persists live/sent/completed messages from AiChatPanel to RAM + IndexedDB
   * so closing & reopening a thread right after chatting is 0ms and never loses messages.
   */
  commitLive(
    threadId: string,
    meta: Partial<ChatThread> & { modelRef: string; agentId: string; scope: ChatThread['scope'] },
    messages: ChatMessage[],
    latestRun?: ChatThreadWithMessages['latestRun'],
  ): ChatThreadWithMessages {
    const existing = this.entries.get(threadId);
    const now = new Date().toISOString();
    const fallbackTitle =
      existing?.title ||
      meta.title ||
      messages.find((m) => m.role === 'user')?.content.replace(/\s+/g, ' ').slice(0, 26) ||
      '新对话';
    const record: ChatThreadWithMessages = {
      id: threadId,
      title: fallbackTitle,
      modelRef: meta.modelRef || existing?.modelRef || '',
      reasoningEffort: meta.reasoningEffort ?? existing?.reasoningEffort ?? 'auto',
      agentId: meta.agentId || existing?.agentId || 'agent-personal',
      scope: meta.scope || existing?.scope || { mode: 'workspace', pageIds: [] },
      pinned: meta.pinned ?? existing?.pinned ?? false,
      draft: meta.draft ?? existing?.draft ?? '',
      state: meta.state ?? existing?.state ?? 'idle',
      linkedPageId: meta.linkedPageId !== undefined ? meta.linkedPageId : existing?.linkedPageId ?? null,
      createdAt: existing?.createdAt || now,
      // Preserve server updatedAt when available so client clock skew cannot mask fresher server metadata.
      updatedAt: meta.updatedAt ?? existing?.updatedAt ?? now,
      messages: messages.slice(),
      latestRun: latestRun !== undefined ? latestRun : existing?.latestRun,
    };
    lruSet(this.entries, threadId, record, MAX_CACHED_THREADS, (evicted) => this.fetchedAt.delete(evicted));
    void offlineStore.setThread(record);
    return record;
  }

  /** Replace cached messages cleanly (used after server-side compactThread). */
  replaceExact(thread: ChatThreadWithMessages): ChatThreadWithMessages {
    lruSet(this.entries, thread.id, thread, MAX_CACHED_THREADS, (evicted) => this.fetchedAt.delete(evicted));
    this.fetchedAt.set(thread.id, Date.now());
    void offlineStore.setThread(thread);
    return thread;
  }

  remove(threadId: string): void {
    this.generation++;
    this.entries.delete(threadId);
    this.fetchedAt.delete(threadId);
    this.reads.invalidate(threadId);
    void offlineStore.removeThread(threadId);
  }

  fetchFresh(threadId: string): Promise<ChatThreadWithMessages> {
    return this.reads.run(threadId, () => api.getThread(threadId), (fresh) => {
      this.fetchedAt.set(threadId, Date.now());
      return this.set(fresh, true);
    });
  }

  prefetch(threadId: string): void {
    if (!threadId) return;
    const last = this.fetchedAt.get(threadId) ?? 0;
    if (Date.now() - last < PREFETCH_COOLDOWN_MS && this.entries.has(threadId)) return;
    void this.fetchFresh(threadId).catch(() => {});
  }

  /** Hydrate from IndexedDB if not already in RAM. */
  async hydrateFromIdb(threadId: string): Promise<ChatThreadWithMessages | undefined> {
    const mem = this.getSync(threadId);
    if (mem) return mem;
    const generation = this.generation;
    const cached = await offlineStore.getThread(threadId);
    if (generation !== this.generation) return undefined;
    if (cached && !this.entries.has(threadId)) {
      lruSet(this.entries, threadId, cached, MAX_CACHED_THREADS, (evicted) => this.fetchedAt.delete(evicted));
    }
    return this.entries.get(threadId) ?? cached;
  }

  clear(): void {
    this.entries.clear();
    this.fetchedAt.clear();
    this.generation++;
    this.reads.clear();
  }
}

export class PageMemoryCache {
  private entries = new Map<string, PageWithBlocks>();
  private fetchedAt = new Map<string, number>();
  private reads = new SharedRead<PageWithBlocks>();
  // Keep the validated SERVER snapshot separate from the displayed local draft.
  private validation = new Map<string, { etag: string; page: PageWithBlocks }>();

  getSync(pageId: string | null): PageWithBlocks | undefined {
    if (!pageId) return undefined;
    const hit = this.entries.get(pageId);
    if (hit) {
      this.entries.delete(pageId);
      this.entries.set(pageId, hit);
    }
    return hit;
  }

  set(page: PageWithBlocks): void {
    const existing = this.entries.get(page.id);
    if (existing && existing.revision > page.revision) return;
    lruSet(this.entries, page.id, page, MAX_CACHED_PAGES, (evicted) => {
      this.fetchedAt.delete(evicted);
      this.validation.delete(evicted);
    });
  }

  remove(pageId: string): void {
    this.entries.delete(pageId);
    this.fetchedAt.delete(pageId);
    this.reads.invalidate(pageId);
    this.validation.delete(pageId);
  }

  invalidate(pageId: string): void {
    this.fetchedAt.delete(pageId);
    this.reads.invalidate(pageId);
  }

  fetchFresh(pageId: string): Promise<PageWithBlocks> {
    let etag: string | null = null;
    return this.reads.run(pageId, () => api.getPage(pageId, this.validation.get(pageId), (value) => { etag = value; }), (page) => {
      if (etag) this.validation.set(pageId, { etag, page });
      else this.validation.delete(pageId);
      this.fetchedAt.set(pageId, Date.now());
      this.set(page);
      return this.getSync(pageId)!;
    });
  }

  /** Opening a just-prefetched page joins the same request or reuses its fresh response. */
  load(pageId: string): Promise<PageWithBlocks> {
    const cached = this.getSync(pageId);
    if (cached && Date.now() - (this.fetchedAt.get(pageId) ?? 0) < PREFETCH_COOLDOWN_MS) return Promise.resolve(cached);
    return this.fetchFresh(pageId);
  }

  commit(page: PageWithBlocks): void {
    this.invalidate(page.id);
    this.validation.delete(page.id);
    this.set(page);
    this.fetchedAt.set(page.id, Date.now());
  }

  prefetch(pageId: string, onFetched?: (page: PageWithBlocks) => void): void {
    if (!pageId) return;
    const last = this.fetchedAt.get(pageId) ?? 0;
    if (Date.now() - last < PREFETCH_COOLDOWN_MS && this.entries.has(pageId)) return;
    void this.fetchFresh(pageId).then(onFetched).catch(() => {});
  }

  clear(): void {
    this.entries.clear();
    this.fetchedAt.clear();
    this.reads.clear();
    this.validation.clear();
  }
}

export const threadCache = new ThreadCache();
export const pageCache = new PageMemoryCache();
