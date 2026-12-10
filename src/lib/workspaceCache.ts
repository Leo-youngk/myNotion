import type {
  BootstrapPayload,
  ChatMessage,
  ChatThread,
  ChatThreadWithMessages,
  PageWithBlocks,
  ToolReceipt,
} from '../types/workspace';
import { api } from './api';
import { optimisticSends, type OptimisticSends } from './chatOutbox';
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

/** Structural equality for plain JSON values; a missing key equals an `undefined` value. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of Object.keys(left)) if (!sameValue(left[key], right[key])) return false;
  for (const key of Object.keys(right)) if (!(key in left) && right[key] !== undefined) return false;
  return true;
}

function mergeOneMessage(prev: ChatMessage, next: ChatMessage, optimistic: Pick<OptimisticSends, 'owns'>): ChatMessage {
  const prevTerminal = prev.status === 'complete' || prev.status === 'error' || prev.status === 'interrupted';
  const nextTerminal = next.status === 'complete' || next.status === 'error' || next.status === 'interrupted';

  // Prefer whichever has terminal status; if both streaming or both terminal, prefer richer content/receipts.
  const content =
    next.content.length >= prev.content.length || (nextTerminal && !prevTerminal && next.content.length > 0)
      ? next.content
      : prev.content;
  const status = nextTerminal ? next.status : prevTerminal ? prev.status : next.status;
  return {
    // The server copy is authoritative for server-owned fields. Spreading `prev` here would make an
    // optimistic field (e.g. `supersededBy` of a regenerate that never started) impossible to clear.
    ...next,
    content,
    status,
    toolReceipts: mergeToolReceipts(prev.toolReceipts, next.toolReceipts),
    usage: next.usage ?? prev.usage,
    contextInfo: next.contextInfo ?? prev.contextInfo,
    modelRef: next.modelRef ?? prev.modelRef,
    error: status === 'complete' ? undefined : (next.error ?? prev.error),
    supersededBy: next.supersededBy ?? (optimistic.owns(prev.supersededBy) ? prev.supersededBy : undefined),
  };
}

/**
 * Pure message reconciliation for stale-while-revalidate chat history. The server list decides which
 * messages exist:
 * - A local message the server does not list is dropped, unless it is an optimistic message of a send
 *   that is still pending or was acknowledged moments ago (see `chatOutbox`). A failed send therefore
 *   never leaves a ghost prompt or a reply that streams forever.
 * - For messages on both sides the server copy wins, except that text and receipts never go backwards:
 *   a stale server read cannot truncate an active or just-finished assistant turn.
 * - Respects thread compaction snapshots directly (including repeated compactions).
 * - Reuses the previous message object whenever nothing changed, so memoized rows do not re-render
 *   (and re-parse their Markdown) after every refresh; returns `local` itself when nothing changed.
 * - Preserves chronological order by `createdAt`.
 */
export function mergeThreadMessages(
  local: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
  optimistic: Pick<OptimisticSends, 'owns'> = optimisticSends,
): ChatMessage[] {
  if (!local.length) return copyMessages(incoming);
  if (!incoming.length) return copyMessages(local.filter((message) => optimistic.owns(message.id)));

  // If incoming contains a newer compacted summary message that local doesn't have, trust the compacted timeline.
  const incomingCompacted = incoming.find((m) => m.role === 'system' && Array.isArray(m.compactedMessages));
  if (incomingCompacted && !local.some((m) => m.id === incomingCompacted.id)) {
    return copyMessages(incoming);
  }

  const localById = new Map<string, ChatMessage>();
  for (const msg of local) localById.set(msg.id, msg);

  const merged: ChatMessage[] = [];
  const listed = new Set<string>();
  for (const next of incoming) {
    listed.add(next.id);
    const prev = localById.get(next.id);
    if (!prev) { merged.push(next); continue; }
    const candidate = mergeOneMessage(prev, next, optimistic);
    merged.push(sameValue(prev, candidate) ? prev : candidate);
  }
  for (const msg of local) if (!listed.has(msg.id) && optimistic.owns(msg.id)) merged.push(msg);

  merged.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (merged.length === local.length && merged.every((message, index) => message === local[index])) return local as ChatMessage[];
  return merged;
}

type LatestRun = ChatThreadWithMessages['latestRun'];

/** Which run snapshot a thread record should keep: the newer run, and within a run the later state. */
function newerRun(existing: LatestRun, incoming: LatestRun): LatestRun {
  if (!existing || !incoming) return incoming === undefined ? existing : incoming;
  if (existing.runId === incoming.runId) {
    const incomingDone = incoming.state !== 'queued' && incoming.state !== 'running';
    const existingDone = existing.state !== 'queued' && existing.state !== 'running';
    if (incomingDone !== existingDone) return incomingDone ? incoming : existing;
    return incoming.seq >= existing.seq ? incoming : existing;
  }
  return incoming.startedAt >= existing.startedAt ? incoming : existing;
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
    latestRun: newerRun(existing.latestRun, incoming.latestRun),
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
    prev.workspaceEpoch !== next.workspaceEpoch ||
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

  /**
   * Removes the optimistic messages of a send that failed for good, and un-hides the reply a failed
   * regenerate had optimistically superseded. Works on the cached copy of any thread, whether or not
   * the panel that sent it is still showing it.
   */
  discardOptimisticSend(threadId: string, messageIds: readonly string[], supersededMessageId?: string): void {
    const existing = this.entries.get(threadId);
    if (!existing) return;
    const drop = new Set(messageIds.filter(Boolean));
    let changed = false;
    const messages: ChatMessage[] = [];
    for (const message of existing.messages) {
      if (drop.has(message.id)) { changed = true; continue; }
      if (message.id === supersededMessageId && message.supersededBy && drop.has(message.supersededBy)) {
        changed = true;
        messages.push({ ...message, supersededBy: undefined });
        continue;
      }
      messages.push(message);
    }
    if (!changed) return;
    const record = { ...existing, messages };
    lruSet(this.entries, threadId, record, MAX_CACHED_THREADS, (evicted) => this.fetchedAt.delete(evicted));
    void offlineStore.setThread(record);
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
