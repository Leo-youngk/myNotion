import type { BlockOperation, PageWithBlocks } from '../types/workspace';
import { offlineStore } from './offlineStore';
import { applyEditingOperations, diffPageBlocks, editablePage, type EditingBlock, type PageContent } from './pageMerge';

/**
 * On-device format of a page's offline state.
 *
 * Version 2 keeps the server snapshot under its own key and writes it only when it changed, and stores
 * a draft as the operations that turn its base into the draft. A keystroke save therefore writes a few
 * hundred bytes instead of the page (up to three times). Records without `v` are the previous format
 * (snapshot, full draft and full job in one value) and are still read.
 */

export interface LocalDraft extends PageContent {
  sequence: number;
  draftId: string;
  base: PageWithBlocks;
  summary: string;
}

export interface SyncJob {
  opId: string;
  draft: LocalDraft;
  operations: BlockOperation[];
}

export interface CacheRecord {
  snapshot?: PageWithBlocks;
  draft?: LocalDraft;
  job?: SyncJob;
  blocked?: 'conflict' | 'missing';
}

export const RECORD_PREFIX = 'page-sync:';
const SNAPSHOT_PREFIX = 'page-sync-snapshot:';
const KEPT_SUFFIX = ':kept';

export const recordKey = (pageId: string) => RECORD_PREFIX + pageId;
/** A record that could not be decoded is copied here before anything can overwrite it. */
export const UNREADABLE_PREFIX = 'page-sync-unreadable:';
/**
 * Holds a draft that had to be set aside (never discarded) when two drafts of one page could not be combined.
 * Keyed by the draft's id, so a later overlap on the same page sets its own draft aside instead of replacing this one.
 */
export const keptDraftKey = (pageId: string, draftId: string) => RECORD_PREFIX + pageId + KEPT_SUFFIX + ':' + draftId;
export const snapshotKey = (pageId: string) => SNAPSHOT_PREFIX + pageId;
export const pageIdFromKey = (key: string) => key.slice(RECORD_PREFIX.length).replace(/:kept(?::[^:]*)?$/, '');

type StoredDraftHead = Omit<LocalDraft, 'blocks' | 'base'> & { baseRevision: number; base?: PageWithBlocks };
interface StoredRecord {
  v: 2;
  pageId: string;
  snapshotRevision?: number;
  draft?: StoredDraftHead & { operations: BlockOperation[] };
  job?: { opId: string; operations: BlockOperation[]; draft: StoredDraftHead };
  blocked?: CacheRecord['blocked'];
}

const baseBlockCache = new WeakMap<PageWithBlocks, EditingBlock[]>();
/** Editing blocks of a server page, computed once per page object. */
export function baseBlocksOf(page: PageWithBlocks): EditingBlock[] {
  let blocks = baseBlockCache.get(page);
  if (!blocks) baseBlockCache.set(page, blocks = editablePage(page).blocks);
  return blocks;
}

/** What identifies the stored snapshot; the snapshot is rewritten only when this changes. */
export const snapshotMark = (page: PageWithBlocks | undefined) => page ? `${page.revision}|${page.updatedAt}|${page.deletedAt ?? ''}` : undefined;

const encodeHead = ({ title, summary, sequence, draftId, base }: LocalDraft, snapshot: PageWithBlocks | undefined): StoredDraftHead => ({
  title, summary, sequence, draftId, baseRevision: base.revision,
  ...(base === snapshot || snapshot && snapshotMark(snapshot) === snapshotMark(base) ? {} : { base }),
});

function decodeDraft(head: StoredDraftHead, operations: BlockOperation[], snapshot: PageWithBlocks | undefined): LocalDraft {
  const base = head.base ?? snapshot;
  if (!base || base.revision !== head.baseRevision) throw new Error('本地草稿的基准版本缺失');
  const { baseRevision: _baseRevision, base: _base, ...rest } = head;
  void _baseRevision; void _base;
  return { ...rest, base, blocks: applyEditingOperations(baseBlocksOf(base), operations) };
}

export function encodeRecord(
  pageId: string,
  record: CacheRecord,
  persistedSnapshotMark: string | undefined,
  keptDraft?: LocalDraft,
): { entries: [string, unknown][]; snapshotMark: string | undefined } {
  const { snapshot, draft, job, blocked } = record;
  const stored: StoredRecord = { v: 2, pageId, ...(snapshot ? { snapshotRevision: snapshot.revision } : {}), ...(blocked ? { blocked } : {}) };
  if (draft) stored.draft = { ...encodeHead(draft, snapshot), operations: diffPageBlocks(baseBlocksOf(draft.base), draft.blocks) };
  if (job) stored.job = { opId: job.opId, operations: job.operations, draft: encodeHead(job.draft, snapshot) };
  const entries: [string, unknown][] = [];
  const mark = snapshotMark(snapshot);
  if (snapshot && mark !== persistedSnapshotMark) entries.push([snapshotKey(pageId), snapshot]);
  entries.push([recordKey(pageId), stored]);
  if (keptDraft) entries.push([keptDraftKey(pageId, keptDraft.draftId), { draft: keptDraft, blocked: 'conflict' } satisfies CacheRecord]);
  return { entries, snapshotMark: snapshot ? mark : persistedSnapshotMark };
}

/** Reads a stored record in either format. Throws when a draft cannot be rebuilt, so it is never overwritten by accident. */
export async function loadRecord(key: string): Promise<{ record: CacheRecord; snapshotMark: string | undefined } | undefined> {
  const value = await offlineStore.read<StoredRecord | CacheRecord>(key);
  if (!value) return undefined;
  if (!('v' in value)) return { record: value as CacheRecord, snapshotMark: undefined };
  const snapshot = value.snapshotRevision === undefined ? undefined : await offlineStore.read<PageWithBlocks>(snapshotKey(value.pageId));
  if (value.snapshotRevision !== undefined && snapshot?.revision !== value.snapshotRevision) throw new Error('本地页面快照缺失');
  const record: CacheRecord = { snapshot, blocked: value.blocked };
  if (value.draft) record.draft = decodeDraft(value.draft, value.draft.operations, snapshot);
  if (value.job) record.job = { opId: value.job.opId, operations: value.job.operations, draft: decodeDraft(value.job.draft, value.job.operations, snapshot) };
  return { record, snapshotMark: snapshotMark(snapshot) };
}

/** Pages with an offline record, as raw keys (current and set-aside drafts). */
export const listRecordKeys = async (): Promise<string[]> => (await offlineStore.keys(RECORD_PREFIX)).map(String);
