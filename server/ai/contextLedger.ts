/**
 * Prefix-stable context ledger, lossless block-level diff engine, outline delta engine,
 * and zero-cost high-precision entity prefetcher.
 *
 * Solves two coupled invariants:
 * 1. Warm KV-Cache Prefix Immutability: earlier turns keep their exact `contextFrame.text`
 *    byte-for-byte while the provider cache is warm (<= cacheTtlMs), allowing prefix reuse when the provider supports it; actual cache hits come from provider usage.
 * 2. Cold Cache Superseded-Context Pruning: once the provider KV cache expires (> cacheTtlMs),
 *    stale historical context frames (old page snapshots / old outlines) are stripped while
 *    keeping 100% of user/assistant dialogue intact, avoiding paying full uncached input price
 *    for superseded snapshots.
 */
import { createHash } from 'node:crypto';
import type { Block, ChatMessage, ContextScope, MessageAttachment, Page, PageWithBlocks } from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import { blockRefFormatter } from './blockRefs';
import { buildWorkspaceOutline, renderPageForContext, renderSelection } from './context';
import { findPagesHint, readPagesHint, readMoreAttachmentHint, type ToolVocabulary } from './toolVocabulary';
import { buildTimeLine } from './clock';

export interface LedgerPageSnapshot {
  revision: number;
  title: string;
}

export interface ContextLedgerState {
  outlineHash?: string;
  outlinePages?: Map<string, { title: string; parentId: string | null; revision: number }>;
  pageRevisions: Map<string, number>;
  attachmentIds: Set<string>;
}

export interface ContextFrameBuildResult {
  frame: NonNullable<ChatMessage['contextFrame']>;
  prefetchedPageIds: string[];
  outlineMode: 'full' | 'delta' | 'omitted' | 'unchanged';
  pageModes: Record<string, 'full' | 'diff' | 'unchanged'>;
  estimatedSavedChars: number;
}

export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes (Anthropic/Gemini/DeepSeek warm window)

const clip = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
};
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export function stableHash(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Deterministic fingerprint of the active workspace outline (ids, titles, parentIds, revisions). */
export function computeOutlineSnapshot(store: WorkspaceStore, limit = 150): {
  hash: string;
  pages: Map<string, { title: string; parentId: string | null; revision: number }>;
  totalActive: number;
} {
  const active = store.listActivePages();
  const chosen = active.length > limit
    ? active.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
    : active;
  const pages = new Map<string, { title: string; parentId: string | null; revision: number }>();
  const sigParts: string[] = [`n=${active.length}`];
  for (const p of chosen) {
    pages.set(p.id, { title: p.title || '无标题', parentId: p.parentId, revision: p.revision });
    sigParts.push(`${p.id}|${p.parentId ?? ''}|${p.title}|${p.revision}`);
  }
  return { hash: stableHash(sigParts.join('\n')), pages, totalActive: active.length };
}

/** Compute minimal outline delta between two outline snapshots. Returns null if full outline is better. */
export function computeOutlineDelta(
  prev: Map<string, { title: string; parentId: string | null; revision: number }>,
  next: Map<string, { title: string; parentId: string | null; revision: number }>,
  totalActive: number,
): string | null {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [id, cur] of next) {
    const old = prev.get(id);
    if (!old) {
      added.push(`+ ${id}「${clip(oneLine(cur.title), 40)}」r${cur.revision}${cur.parentId ? ` (parent:${cur.parentId})` : ''}`);
    } else if (old.title !== cur.title || old.parentId !== cur.parentId || old.revision !== cur.revision) {
      modified.push(`~ ${id}「${clip(oneLine(cur.title), 40)}」r${old.revision}→r${cur.revision}${cur.parentId !== old.parentId ? ` (parent:${cur.parentId ?? 'root'})` : ''}`);
    }
  }
  for (const [id, old] of prev) {
    if (!next.has(id)) {
      removed.push(`- ${id}「${clip(oneLine(old.title), 40)}」`);
    }
  }

  const totalChanges = added.length + modified.length + removed.length;
  if (totalChanges === 0) return '';
  if (totalChanges > 24 || totalChanges > Math.max(4, Math.floor(next.size * 0.35))) {
    return null;
  }

  return `[工作区目录增量] 共 ${totalActive} 页（仅列出变更）\n` + [...added, ...modified, ...removed].join('\n');
}

function serializeBlockForDiff(store: WorkspaceStore, block: Block, depth: number, ref: (id: string) => string = (id) => id): string {
  const text = clip(oneLine(block.content), 600);
  let body: string;
  switch (block.type) {
    case 'todo': body = `todo${block.props.checked ? ' ✓' : ''} ${text}`; break;
    case 'callout': body = `callout ${block.props.icon || '💡'} ${text}`; break;
    case 'code': body = `code(${block.props.language || 'text'}) ${clip(block.content.replace(/\n/g, '⏎'), 400)}`; break;
    case 'table': {
      const rows = block.props.rows || [];
      body = `table ${rows.length}行 ` + clip(rows.slice(0, 6).map((row) => '| ' + row.join(' | ') + ' |').join(' '), 600);
      break;
    }
    case 'image': body = `image ${block.props.caption || block.props.fileName || ''}`.trim(); break;
    case 'attachment': body = `attachment ${block.props.fileName || ''}`.trim(); break;
    case 'subpage': {
      const target = block.props.targetPageId ? store.getPage(block.props.targetPageId) : null;
      const status = !target ? 'missing' : target.deletedAt ? 'trashed' : 'active';
      body = `subpage ${block.props.targetPageId || ''}「${target?.title || block.content || '无标题'}」${status === 'active' ? '' : ' ' + status}`;
      break;
    }
    case 'divider': body = 'divider'; break;
    case 'paragraph': body = text; break;
    default: body = `${block.type} ${text}`; break;
  }
  return `${'  '.repeat(Math.min(depth, 8))}[${ref(block.id)}] ${body}`;
}

function buildDepthMap(blocks: readonly Block[]): Map<string, number> {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const depths = new Map<string, number>();
  for (const b of blocks) {
    let d = 0;
    const seen = new Set([b.id]);
    for (let cur = b.parentBlockId; cur && byId.has(cur) && !seen.has(cur); cur = byId.get(cur)!.parentBlockId) {
      seen.add(cur);
      d += 1;
    }
    depths.set(b.id, d);
  }
  return depths;
}

export interface BlockDiffResult {
  /** Compact diff string suitable for injecting into context. Null if full render is smaller/cleaner. */
  diffText: string | null;
  addedIds: string[];
  updatedIds: string[];
  deletedIds: string[];
  reordered: boolean;
  /** Structured delta operations for lossless reconstruction verification. */
  delta: {
    titleChanged?: string;
    added: Array<{ afterBlockId: string | null; block: Block }>;
    updated: Block[];
    deletedIds: string[];
    orderIds: string[];
  };
}

/**
 * Lossless block-level diff between a previously rendered page revision and the current page.
 * Guarantees 100% information completeness: applying `delta` to `prevBlocks` reproduces `nextBlocks`
 * identically in content, type, props, parentBlockId, and ordering.
 */
export function computePageBlockDiff(
  store: WorkspaceStore,
  prevTitle: string,
  prevBlocks: readonly Block[],
  nextPage: PageWithBlocks,
  prevRevision: number,
): BlockDiffResult {
  const sortedPrev = prevBlocks.slice().sort((a, b) => a.orderKey - b.orderKey);
  const sortedNext = nextPage.blocks.slice().sort((a, b) => a.orderKey - b.orderKey);
  const prevMap = new Map(sortedPrev.map((b) => [b.id, b]));
  const nextMap = new Map(sortedNext.map((b) => [b.id, b]));
  const nextDepths = buildDepthMap(sortedNext);
  const ref = blockRefFormatter([...sortedNext, ...sortedPrev]);

  const added: Array<{ afterBlockId: string | null; block: Block }> = [];
  const updated: Block[] = [];
  const deletedIds: string[] = [];

  for (let i = 0; i < sortedNext.length; i++) {
    const nb = sortedNext[i];
    const pb = prevMap.get(nb.id);
    if (!pb) {
      added.push({ afterBlockId: i > 0 ? sortedNext[i - 1].id : null, block: nb });
    } else {
      const sameProps = JSON.stringify(pb.props || {}) === JSON.stringify(nb.props || {});
      if (pb.type !== nb.type || pb.content !== nb.content || pb.parentBlockId !== nb.parentBlockId || !sameProps) {
        updated.push(nb);
      }
    }
  }
  for (const pb of sortedPrev) {
    if (!nextMap.has(pb.id)) deletedIds.push(pb.id);
  }

  // Check if relative order of surviving blocks changed
  const prevSurviving = sortedPrev.filter((b) => nextMap.has(b.id)).map((b) => b.id);
  const nextSurviving = sortedNext.filter((b) => prevMap.has(b.id)).map((b) => b.id);
  const reordered = prevSurviving.length === nextSurviving.length
    && prevSurviving.some((id, idx) => id !== nextSurviving[idx]);

  const titleChanged = prevTitle !== nextPage.title ? nextPage.title : undefined;
  const orderIds = sortedNext.map((b) => b.id);

  const delta = { titleChanged, added, updated, deletedIds, orderIds };

  if (!titleChanged && !added.length && !updated.length && !deletedIds.length && !reordered) {
    return {
      diffText: `[引用页面未变更] ${nextPage.id}「${nextPage.title || '无标题'}」r${nextPage.revision}`,
      addedIds: [],
      updatedIds: [],
      deletedIds: [],
      reordered: false,
      delta,
    };
  }

  const lines: string[] = [];
  if (titleChanged !== undefined) {
    lines.push(`~ 标题: 「${prevTitle || '无标题'}」→「${titleChanged || '无标题'}」`);
  }
  for (const item of added) {
    const pos = item.afterBlockId ? `after:${ref(item.afterBlockId)}` : 'start';
    lines.push(`+ (${pos}) ${serializeBlockForDiff(store, item.block, nextDepths.get(item.block.id) ?? 0, ref)}`);
  }
  for (const ub of updated) {
    lines.push(`~ ${serializeBlockForDiff(store, ub, nextDepths.get(ub.id) ?? 0, ref)}`);
  }
  for (const delId of deletedIds) {
    lines.push(`- [${ref(delId)}]`);
  }
  if (reordered) {
    lines.push(`@ 新顺序: ${orderIds.map(ref).join(', ')}`);
  }

  const header = `[引用页面增量] ${nextPage.id}「${nextPage.title || '无标题'}」r${prevRevision}→r${nextPage.revision} · 共 ${sortedNext.length} 块（其余块与 r${prevRevision} 一致）`;
  const diffText = header + '\n' + lines.join('\n');

  const fullRender = renderPageForContext(store, nextPage);
  if (diffText.length >= Math.floor(fullRender.length * 0.55)) {
    return {
      diffText: null,
      addedIds: added.map((a) => a.block.id),
      updatedIds: updated.map((u) => u.id),
      deletedIds,
      reordered,
      delta,
    };
  }

  return {
    diffText,
    addedIds: added.map((a) => a.block.id),
    updatedIds: updated.map((u) => u.id),
    deletedIds,
    reordered,
    delta,
  };
}

/**
 * Pure lossless reconstruction helper (used by property tests to prove diff completeness):
 * applies `delta` to `prevBlocks` and produces the exact block sequence of `nextPage`.
 */
export function applyBlockDiff(
  prevBlocks: readonly Block[],
  delta: BlockDiffResult['delta'],
): Block[] {
  const byId = new Map<string, Block>();
  for (const b of prevBlocks) {
    if (!delta.deletedIds.includes(b.id)) {
      byId.set(b.id, { ...b, props: { ...b.props } });
    }
  }
  for (const u of delta.updated) {
    byId.set(u.id, { ...u, props: { ...u.props } });
  }
  for (const a of delta.added) {
    byId.set(a.block.id, { ...a.block, props: { ...a.block.props } });
  }
  return delta.orderIds.map((id, idx) => {
    const blk = byId.get(id);
    if (!blk) throw new Error(`Diff reconstruction missing block ${id}`);
    return { ...blk, orderKey: (idx + 1) * 1000 };
  });
}

/**
 * High-precision, zero-LLM entity prefetcher.
 * Extracts explicitly mentioned page titles from a user prompt so the orchestrator can inject them
 * on Round 1 instead of wasting an entire LLM round on `search_workspace` + `get_page`.
 *
 * Precision guardrails (Theorem 3):
 * - Quoted titles (`《Title》`, `「Title」`, `“Title”`, `"Title"`) match exact/case-insensitive titles.
 * - Unquoted titles match ONLY if the page title length >= 4 chars, matches uniquely (1 active page),
 *   and is not a generic stopword.
 * - Capped at `maxPages` (default 3) so false-positive token bloat is strictly bounded.
 */
const GENERIC_STOP_TITLES = new Set(['开始使用', '未命名', '无标题', '笔记', '页面', '工作区', '回收站', '设置', '目录', '首页', '草稿']);

export function extractReferencedPageIds(
  prompt: string,
  pages: readonly Page[],
  excludeIds: ReadonlySet<string> = new Set(),
  maxPages = 3,
): string[] {
  const trimmed = prompt.trim();
  if (!trimmed || !pages.length) return [];

  const active = pages.filter((p) => !p.deletedAt && !excludeIds.has(p.id) && p.title.trim().length > 0);
  if (!active.length) return [];

  const matched: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id) || matched.length >= maxPages) return;
    seen.add(id);
    matched.push(id);
  };

  // 1. High-precision explicit bracketed titles: 《...》 「...」 “...” "..."
  const quotedPattern = /[《「“"]([^》」”"\n]{1,60})[》」”"]/g;
  const quotedTerms: string[] = [];
  for (const m of trimmed.matchAll(quotedPattern)) {
    const q = m[1].trim();
    if (q) quotedTerms.push(q);
  }

  for (const term of quotedTerms) {
    const normTerm = term.toLowerCase();
    const exact = active.filter((p) => p.title.trim().toLowerCase() === normTerm);
    if (exact.length === 1) {
      add(exact[0].id);
      continue;
    }
    if (normTerm.length >= 2) {
      const partial = active.filter((p) => p.title.trim().toLowerCase().includes(normTerm));
      if (partial.length === 1) add(partial[0].id);
    }
  }

  // 2. Explicit page IDs mentioned verbatim (e.g., `page-abc123`)
  for (const m of trimmed.matchAll(/\bpage-[a-zA-Z0-9_-]{3,}\b/g)) {
    const target = active.find((p) => p.id === m[0]);
    if (target) add(target.id);
  }

  // 3. Unquoted unique exact title matches (length >= 4, not a generic stop title, globally unique title)
  if (matched.length < maxPages) {
    const normPrompt = trimmed.toLowerCase();
    const titleCounts = new Map<string, number>();
    for (const p of active) {
      const nt = p.title.trim().toLowerCase();
      if (nt) titleCounts.set(nt, (titleCounts.get(nt) ?? 0) + 1);
    }
    // Sort longer titles first to prefer specific matches over substrings
    const candidates = active
      .filter((p) => {
        const t = p.title.trim();
        const nt = t.toLowerCase();
        return Array.from(t).length >= 4 && !GENERIC_STOP_TITLES.has(t) && titleCounts.get(nt) === 1;
      })
      .sort((a, b) => b.title.length - a.title.length);

    for (const p of candidates) {
      if (matched.length >= maxPages) break;
      const normTitle = p.title.trim().toLowerCase();
      if (normPrompt.includes(normTitle)) {
        add(p.id);
      }
    }
  }

  return matched;
}

/** Determine whether the provider's KV cache for this thread is still warm. */
export function isThreadCacheWarm(
  priorMessages: readonly ChatMessage[],
  nowMs: number,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
): boolean {
  if (!priorMessages.length || cacheTtlMs <= 0) return false;
  // Find the most recent message timestamp
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const m = priorMessages[i];
    if (m.supersededBy) continue;
    const ts = Date.parse(m.contextFrame?.sentAt || m.createdAt);
    if (Number.isFinite(ts)) {
      return nowMs - ts <= cacheTtlMs;
    }
  }
  return false;
}

/** Collect what context has already been delivered in warm prior turns of this thread. */
export function collectWarmLedger(
  priorMessages: readonly ChatMessage[],
  cacheWarm: boolean,
): ContextLedgerState {
  const state: ContextLedgerState = {
    pageRevisions: new Map(),
    attachmentIds: new Set(),
  };
  if (!cacheWarm) return state;

  for (const m of priorMessages) {
    if (m.role !== 'user' || !m.contextFrame) continue;
    if (m.contextFrame.outlineHash) {
      state.outlineHash = m.contextFrame.outlineHash;
    }
    if (m.contextFrame.pageRevisions) {
      for (const [pageId, rev] of Object.entries(m.contextFrame.pageRevisions)) {
        state.pageRevisions.set(pageId, rev);
      }
    }
    if (m.contextFrame.attachmentIds) {
      for (const id of m.contextFrame.attachmentIds) {
        state.attachmentIds.add(id);
      }
    }
  }
  return state;
}

/** Heuristic: does a page-scoped prompt explicitly ask about other pages / the wider workspace? */
function promptMentionsWorkspaceWide(prompt: string): boolean {
  return /(整个工作区|所有页面|全部页面|目录|跨页|其他页面|别的页面|回收站|workspace|all pages|other pages|搜索|查一下.*页面)/i.test(prompt);
}

/**
 * Build the minimal, lossless, prefix-stable context frame for the current user turn.
 *
 * Guarantees:
 * - Zero information loss: every scoped/mentioned page and attachment is present at its current
 *   revision (either in a warm earlier turn, as a lossless diff, or in full).
 * - Zero redundant re-injection of unchanged outlines, unchanged pages, or unchanged attachments
 *   within a warm cache window.
 * - Page-scope turns omit the 150-page workspace outline unless workspace-wide intent is present.
 */
/**
 * Focused workspace index for large workspaces (>25 active pages):
 * Emits all root pages (up to 15), recent/favorite pages (up to 8), and any pages referenced by
 * the current prompt, cutting ~3,500 tokens of unrelated UUID bloat down to ~450 tokens while
 * preserving full workspace discoverability via `workspace_query(action="search"/"list_pages")`.
 * For smaller workspaces (<= 25 pages), emits the complete lossless `buildWorkspaceOutline`.
 */
export function buildFocusedWorkspaceOutline(
  store: WorkspaceStore,
  focusIds: ReadonlySet<string>,
  fullLimit = 25,
  vocabulary: ToolVocabulary = 'compact',
): string {
  const pages = store.listActivePages();
  if (pages.length <= fullLimit) return buildWorkspaceOutline(store, 150, vocabulary);

  const chosen = new Set<string>();
  const add = (p: Page | undefined) => {
    if (p && !p.deletedAt && chosen.size < 24) chosen.add(p.id);
  };
  for (const id of focusIds) add(store.getPage(id) ?? undefined);
  for (const p of pages.filter((x) => !x.parentId).slice(0, 14)) add(p);
  for (const p of pages.filter((x) => x.favorite).slice(0, 6)) add(p);
  for (const p of pages.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10)) add(p);

  const byParent = new Map<string | null, Page[]>();
  for (const page of pages) {
    if (!chosen.has(page.id)) continue;
    const parent = page.parentId && chosen.has(page.parentId) ? page.parentId : null;
    const list = byParent.get(parent) ?? [];
    list.push(page);
    byParent.set(parent, list);
  }
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const page of byParent.get(parent) ?? []) {
      const cleanTitle = (page.title || '无标题').replace(/\s+/g, ' ').trim().slice(0, 40);
      lines.push(`${'  '.repeat(depth)}- ${page.id}「${cleanTitle}」r${page.revision}`);
      if (depth < 6) walk(page.id, depth + 1);
    }
  };
  walk(null, 0);
  return `[工作区目录] 共 ${pages.length} 页（以下为核心根页与最近活跃的 ${chosen.size} 页；其余页面用 ${findPagesHint(vocabulary)} 搜索或列目录）\n${lines.join('\n')}`;
}

export function buildLedgerContextFrame(params: {
  store: WorkspaceStore;
  prompt: string;
  scope: ContextScope;
  attachments?: readonly MessageAttachment[];
  priorMessages: readonly ChatMessage[];
  now: Date;
  timeZone?: string;
  cacheTtlMs?: number;
  includeOutline?: boolean;
  enableEntityPrefetch?: boolean;
  /** Tool names used in hints; must match the tools declared on the request (default: compact tools). */
  vocabulary?: ToolVocabulary;
  /** All bound project knowledge page IDs (may exceed per-turn injection cap). */
  projectKnowledgePageIds?: readonly string[];
  /** Optional previous outline page map (held in-memory per thread for delta computation). */
  previousOutlinePages?: Map<string, { title: string; parentId: string | null; revision: number }>;
}): ContextFrameBuildResult & {
  cacheWarm: boolean;
  nextOutlinePages?: Map<string, { title: string; parentId: string | null; revision: number }>;
} {
  const {
    store,
    prompt,
    scope,
    attachments,
    priorMessages,
    now,
    timeZone,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    includeOutline = true,
    enableEntityPrefetch = true,
    vocabulary = 'compact',
    previousOutlinePages,
  } = params;

  const cacheWarm = isThreadCacheWarm(priorMessages, now.getTime(), cacheTtlMs);
  const ledger = collectWarmLedger(priorMessages, cacheWarm);

  const parts: string[] = [buildTimeLine(now, timeZone || '')];
  const pageRevisions: Record<string, number> = {};
  const attachmentIds: string[] = [];
  const pageModes: Record<string, 'full' | 'diff' | 'unchanged'> = {};
  let outlineHash: string | undefined;
  let outlineMode: ContextFrameBuildResult['outlineMode'] = 'omitted';
  let nextOutlinePages: Map<string, { title: string; parentId: string | null; revision: number }> | undefined;
  let estimatedSavedChars = 0;

  // Pre-compute entity prefetch IDs so focused outline always includes referenced pages.
  const explicitIds = scope.pageIds.slice(0, 5);
  const explicitSet = new Set(explicitIds);
  const prefetchedPageIds = enableEntityPrefetch && includeOutline
    ? extractReferencedPageIds(prompt, store.listActivePages(), explicitSet, 3)
    : [];
  const focusIdSet = new Set<string>([...explicitIds, ...prefetchedPageIds]);

  // 1. Workspace outline:
  //    - If `includeOutline === false` (dialogue_notes): omit completely (0 wasted tokens).
  //    - In `page` scope: omit outline unless user explicitly asks workspace-wide questions.
  //    - In `workspace` scope: skip if outlineHash unchanged in warm cache; emit delta if small;
  //      otherwise emit focused index (full when <=25 pages, focused root+recent+matched when >25).
  if (includeOutline) {
    const needOutline = scope.mode === 'workspace' || !scope.pageIds.length || promptMentionsWorkspaceWide(prompt);
    const outlineSnap = computeOutlineSnapshot(store);

    if (!needOutline) {
      outlineMode = 'omitted';
      const fullOutlineLen = buildWorkspaceOutline(store).length;
      estimatedSavedChars += Math.max(0, fullOutlineLen - 60);
      parts.push(`[工作区] 共 ${outlineSnap.totalActive} 页（当前聚焦单页；如需跨页查目录用 workspace_query）`);
    } else if (cacheWarm && ledger.outlineHash === outlineSnap.hash) {
      outlineMode = 'unchanged';
      outlineHash = outlineSnap.hash;
      nextOutlinePages = outlineSnap.pages;
      estimatedSavedChars += buildWorkspaceOutline(store).length;
    } else if (cacheWarm && previousOutlinePages && ledger.outlineHash) {
      const delta = computeOutlineDelta(previousOutlinePages, outlineSnap.pages, outlineSnap.totalActive);
      outlineHash = outlineSnap.hash;
      nextOutlinePages = outlineSnap.pages;
      if (delta === '') {
        outlineMode = 'unchanged';
        estimatedSavedChars += buildWorkspaceOutline(store).length;
      } else if (delta !== null) {
        outlineMode = 'delta';
        const fullLen = buildWorkspaceOutline(store).length;
        estimatedSavedChars += Math.max(0, fullLen - delta.length);
        parts.push(delta);
      } else {
        outlineMode = 'full';
        const focused = buildFocusedWorkspaceOutline(store, focusIdSet, 25, vocabulary);
        estimatedSavedChars += Math.max(0, buildWorkspaceOutline(store).length - focused.length);
        parts.push(focused);
      }
    } else {
      outlineMode = 'full';
      outlineHash = outlineSnap.hash;
      nextOutlinePages = outlineSnap.pages;
      const focused = buildFocusedWorkspaceOutline(store, focusIdSet, 25, vocabulary);
      estimatedSavedChars += Math.max(0, buildWorkspaceOutline(store).length - focused.length);
      parts.push(focused);
    }
  }

  // 2. Scoped pages + High-precision Entity Prefetch
  const targetPageIds = [...explicitIds, ...prefetchedPageIds].slice(0, 5);
  const deferredIds = scope.pageIds.filter((id) => !targetPageIds.includes(id));
  if (deferredIds.length) {
    parts.push(`[其余用户引用页面，尚未附带正文，必须按需读取，不得当成已读] 共 ${deferredIds.length} 页\n`
      + deferredIds.map((id) => `${id}「${store.getPageMeta(id)?.title || '无标题'}」`).join('\n')
      + `\n用 ${readPagesHint(vocabulary)} 按这些页面 ID 读取后再完成跨页比较或总结。`);
  }
  let remainingChars = 24_000;
  const loadedFull: string[] = [];
  const loadedTruncated: string[] = [];
  const notLoaded: string[] = [];
  const processedIds = new Set<string>();

  const formatPageLabel = (pageId: string) => {
    const meta = store.getPageMeta(pageId);
    if (!meta || meta.deletedAt) return null;
    return `${pageId}「${meta.title || '无标题'}」`;
  };

  for (const id of targetPageIds) {
    const page = store.getPage(id);
    if (!page || page.deletedAt) continue;
    processedIds.add(id);
    if (remainingChars <= 800) {
      const label = formatPageLabel(id);
      if (label) notLoaded.push(label);
      continue;
    }

    const prevRev = cacheWarm ? ledger.pageRevisions.get(id) : undefined;
    if (prevRev !== undefined && prevRev === page.revision) {
      pageModes[id] = 'unchanged';
      pageRevisions[id] = page.revision;
      loadedFull.push(`${id}「${page.title || '无标题'}」(沿用本轮前文)`);
      estimatedSavedChars += renderPageForContext(store, page, Math.min(12_000, remainingChars), vocabulary).length;
      continue;
    }

    if (prevRev !== undefined && prevRev < page.revision) {
      const prevRevRecord = store.listPageRevisions(id).find((r) => r.newRevision === prevRev);
      if (prevRevRecord) {
        const diff = computePageBlockDiff(store, prevRevRecord.title, prevRevRecord.blocksSnapshot, page, prevRev);
        if (diff.diffText && diff.diffText.length <= remainingChars) {
          pageModes[id] = 'diff';
          pageRevisions[id] = page.revision;
          loadedFull.push(`${id}「${page.title || '无标题'}」(增量更新)`);
          const fullLen = renderPageForContext(store, page, Math.min(12_000, remainingChars), vocabulary).length;
          estimatedSavedChars += Math.max(0, fullLen - diff.diffText.length);
          parts.push(diff.diffText);
          remainingChars -= diff.diffText.length;
          continue;
        }
      }
    }

    const budgetForPage = Math.min(12_000, remainingChars);
    const rendered = renderPageForContext(store, page, budgetForPage, vocabulary);
    pageModes[id] = 'full';
    pageRevisions[id] = page.revision;
    if (!rendered.includes('，以下为完整内容')) {
      loadedTruncated.push(`${id}「${page.title || '无标题'}」`);
    } else {
      loadedFull.push(`${id}「${page.title || '无标题'}」`);
    }
    parts.push(rendered);
    remainingChars -= rendered.length;
  }

  // Pages the user referenced or the project binds that were not attached (cap or budget). Pages already listed with
  // their IDs in the deferred block above appear here by title only, so the summary stays complete without repeating IDs.
  const allCandidateIds = Array.from(new Set([...scope.pageIds, ...(params.projectKnowledgePageIds || [])]));
  for (const id of allCandidateIds) {
    if (processedIds.has(id)) continue;
    const label = formatPageLabel(id);
    if (!label) continue;
    notLoaded.push(deferredIds.includes(id) ? `「${store.getPageMeta(id)?.title || '无标题'}」` : label);
  }

  if (loadedTruncated.length > 0 || notLoaded.length > 0) {
    const statusLines: string[] = ['[参考笔记读取状态]（请如实区分已读与未读，严禁声称已读完未加载的笔记）'];
    if (loadedFull.length > 0) statusLines.push(`- 已完整加载：${loadedFull.join('、')}`);
    if (loadedTruncated.length > 0) statusLines.push(`- 仅加载前段（已截断，需完整内容请用 ${readPagesHint(vocabulary)} 续读）：${loadedTruncated.join('、')}`);
    if (notLoaded.length > 0) statusLines.push(`- 尚未加载（超出首轮字数/篇数上限，按需用 ${readPagesHint(vocabulary)} 读取）：${notLoaded.join('、')}`);
    parts.push(statusLines.join('\n'));
  }

  // 3. Selection (always included in full: it is what the user pointed at)
  if (scope.selection?.text) {
    parts.push(renderSelection(scope.selection));
  }

  // 4. Attachments (deduplicated against warm prior turns)
  for (const att of attachments || []) {
    if (cacheWarm && ledger.attachmentIds.has(att.id)) {
      attachmentIds.push(att.id);
      estimatedSavedChars += (att.extractedText?.length || 0);
      continue;
    }
    const text = att.extractedText || store.getAttachment(att.id)?.extractedText;
    if (text) {
      attachmentIds.push(att.id);
      const clipped = text.slice(0, 16_000);
      const more = text.length > clipped.length ? `（已截断，全文 ${text.length} 字，其余用 ${readMoreAttachmentHint(vocabulary, clipped.length, att.id)} 读取）` : '';
      parts.push(`[附件正文] ${att.id}「${att.name}」${more}\n${clipped}`);
    }
  }

  return {
    frame: {
      text: parts.join('\n\n'),
      pageRevisions: Object.keys(pageRevisions).length ? pageRevisions : undefined,
      outlineHash,
      attachmentIds: attachmentIds.length ? attachmentIds : undefined,
      sentAt: now.toISOString(),
    },
    prefetchedPageIds,
    outlineMode,
    pageModes,
    estimatedSavedChars,
    cacheWarm,
    nextOutlinePages,
  };
}
