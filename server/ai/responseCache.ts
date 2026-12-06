/**
 * Revision-Bound Read-Only Response Cache + In-Flight Singleflight Coalescing.
 *
 * Guarantees ZERO stale reads (Theorem 1 — Read-Set Revision Soundness):
 * Every cached chat response stores the exact set of workspace entities it depended on
 * (`pageRevisions`, optional `outlineHash`, `attachmentHashes`, `dateKey`). Before serving
 * any cached response, every entity in `readSet` is validated in O(1) against live `WorkspaceStore`.
 * Any revision change, deletion, or outline mutation immediately invalidates that entry.
 *
 * Also provides an LRU + TTL content-addressed cache for stateless inline AI (`/api/ai/complete`)
 * completions, eliminating duplicate API calls on repeated rewrites/proofreads/translations.
 */
import type { WorkspaceStore } from '../db/store';
import { computeOutlineSnapshot, stableHash } from './contextLedger';

export interface ResponseReadSet {
  /** If true, response depended on the workspace catalog/outline. */
  outlineHash?: string;
  pageContextHashes?: Record<string, string>;
  /** Exact pageId -> revision of every page present in context or read by tools during the run. */
  pageRevisions: Record<string, number>;
  /** Exact attachmentId -> hash of every attachment read during the run. */
  attachmentHashes?: Record<string, string>;
}

export interface CachedChatResponse {
  key: string;
  text: string;
  modelRef: string;
  readSet: ResponseReadSet;
  createdAtMs: number;
  hits: number;
  originalOutputTokens: number;
}

export interface ChatCacheLookupParams {
  modelRef: string;
  agentId: string;
  agentInstructions: string;
  capabilityProfile: string;
  scopeKey: string;
  prompt: string;
  priorHistoryHash: string;
  dateKey: string;
  hasAttachments: boolean;
  providerFingerprint?: string;
  reasoningEffort?: string;
}

export interface InlineCacheKeyParams {
  modelRef: string;
  action: string;
  instruction?: string;
  text: string;
  pageTitle?: string;
  surroundingContext?: string;
  requestFingerprint?: string;
}

export interface CachedInlineResponse {
  text: string;
  createdAtMs: number;
  hits: number;
}

const DEFAULT_CHAT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_INLINE_TTL_MS = 30 * 60 * 1000;
const MAX_CHAT_ENTRIES = 500;
const MAX_INLINE_ENTRIES = 1_000;

export function normalizePromptForCache(prompt: string): string {
  return prompt;
}

export function buildChatCacheKey(params: ChatCacheLookupParams): string {
  const payload = JSON.stringify([
    params.modelRef, params.providerFingerprint, params.reasoningEffort,
    params.agentId,
    stableHash(params.agentInstructions || ''),
    params.capabilityProfile,
    params.scopeKey,
    normalizePromptForCache(params.prompt),
    params.priorHistoryHash,
    params.dateKey,
    params.hasAttachments ? 'att' : 'noatt',
  ]);
  return 'chat:' + stableHash(payload) + ':' + payload.length;
}

export function buildInlineCacheKey(params: InlineCacheKeyParams): string {
  const payload = JSON.stringify([
    params.modelRef,
    params.action, params.requestFingerprint,
    (params.instruction || '').trim(),
    params.text,
    params.pageTitle || '',
    params.surroundingContext || '',
  ]);
  return 'inline:' + stableHash(payload) + ':' + payload.length;
}

/** Validate that every workspace entity in `readSet` still has the exact same revision/hash. */
export function isReadSetFresh(store: WorkspaceStore, readSet: ResponseReadSet): boolean {
  if (readSet.outlineHash) {
    const currentOutline = computeOutlineSnapshot(store);
    if (currentOutline.hash !== readSet.outlineHash) return false;
  }
  for (const [pageId, expectedRev] of Object.entries(readSet.pageRevisions)) {
    const page = store.getPage(pageId);
    if (!page || page.deletedAt || page.revision !== expectedRev) return false;
  }
  for (const [id, hash] of Object.entries(readSet.pageContextHashes || {})) {
    if (stableHash(JSON.stringify(store.getPage(id))) !== hash) return false;
  }
  if (readSet.attachmentHashes) {
    for (const [attId, expectedHash] of Object.entries(readSet.attachmentHashes)) {
      const att = store.getAttachment(attId);
      if (!att || att.hash !== expectedHash) return false;
    }
  }
  return true;
}

export class RevisionBoundResponseCache {
  private chatEntries = new Map<string, CachedChatResponse>();
  private inlineEntries = new Map<string, CachedInlineResponse>();
  private inFlightChat = new Map<string, Promise<CachedChatResponse | null>>();

  constructor(
    private readonly chatTtlMs = DEFAULT_CHAT_TTL_MS,
    private readonly inlineTtlMs = DEFAULT_INLINE_TTL_MS,
  ) {}

  getChat(store: WorkspaceStore, key: string, nowMs = Date.now()): CachedChatResponse | null {
    const entry = this.chatEntries.get(key);
    if (!entry) return null;
    if (nowMs - entry.createdAtMs > this.chatTtlMs) {
      this.chatEntries.delete(key);
      return null;
    }
    if (!isReadSetFresh(store, entry.readSet)) {
      this.chatEntries.delete(key);
      return null;
    }
    // Touch LRU order
    this.chatEntries.delete(key);
    entry.hits += 1;
    this.chatEntries.set(key, entry);
    return entry;
  }

  setChat(entry: Omit<CachedChatResponse, 'hits' | 'createdAtMs'>, nowMs = Date.now()): void {
    if (entry.text.length > 100_000) return;
    while ([...this.chatEntries.values()].reduce((n,e) => n + e.text.length,0) + entry.text.length > 2_000_000 && this.chatEntries.size) this.chatEntries.delete(this.chatEntries.keys().next().value!);
    if (this.chatEntries.has(entry.key)) this.chatEntries.delete(entry.key);
    this.chatEntries.set(entry.key, { ...entry, createdAtMs: nowMs, hits: 0 });
    while (this.chatEntries.size > MAX_CHAT_ENTRIES) {
      const oldest = this.chatEntries.keys().next().value;
      if (oldest === undefined) break;
      this.chatEntries.delete(oldest);
    }
  }

  getInFlightChat(key: string): Promise<CachedChatResponse | null> | undefined {
    return this.inFlightChat.get(key);
  }

  trackInFlightChat(key: string, promise: Promise<CachedChatResponse | null>): void {
    this.inFlightChat.set(key, promise);
    const cleanup = () => { if (this.inFlightChat.get(key) === promise) this.inFlightChat.delete(key); };
    void promise.then(cleanup, cleanup);
  }

  getInline(key: string, nowMs = Date.now()): CachedInlineResponse | null {
    const entry = this.inlineEntries.get(key);
    if (!entry) return null;
    if (nowMs - entry.createdAtMs > this.inlineTtlMs) {
      this.inlineEntries.delete(key);
      return null;
    }
    this.inlineEntries.delete(key);
    entry.hits += 1;
    this.inlineEntries.set(key, entry);
    return entry;
  }

  setInline(key: string, text: string, nowMs = Date.now()): void {
    if (text.length > 100_000) return;
    while ([...this.inlineEntries.values()].reduce((n,e) => n + e.text.length,0) + text.length > 1_000_000 && this.inlineEntries.size) this.inlineEntries.delete(this.inlineEntries.keys().next().value!);
    if (this.inlineEntries.has(key)) this.inlineEntries.delete(key);
    this.inlineEntries.set(key, { text, createdAtMs: nowMs, hits: 0 });
    while (this.inlineEntries.size > MAX_INLINE_ENTRIES) {
      const oldest = this.inlineEntries.keys().next().value;
      if (oldest === undefined) break;
      this.inlineEntries.delete(oldest);
    }
  }

  clear(): void {
    this.chatEntries.clear();
    this.inlineEntries.clear();
    this.inFlightChat.clear();
  }

  stats() {
    return {
      chatEntries: this.chatEntries.size,
      inlineEntries: this.inlineEntries.size,
      inFlight: this.inFlightChat.size,
    };
  }
}

export const sharedResponseCache = new RevisionBoundResponseCache();
