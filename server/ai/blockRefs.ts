/**
 * Short block references for model-facing context.
 *
 * Block ids are `blk-<uuid>` (40 chars). In a rendered page they made up ~50% of the characters of every line and counted against the
 * per-page character caps, so pages were cut earlier than necessary (review F9). Context now shows `blk-` + the first 8 hex digits of the
 * uuid and every tool that takes a block id accepts that form: executeWorkspaceTool expands it back to the full id against the page(s)
 * named in the same call before anything else looks at the arguments. Full ids keep working everywhere (tool outputs still return them).
 *
 * Safety:
 * - A short ref is only shown when it is unique within the rendered page; otherwise the full id is shown.
 * - A short ref is only expanded when exactly one block of the referenced page(s) starts with it; otherwise the argument is left
 *   untouched and the tool fails with its normal "block not found" error. Nothing is guessed.
 * - Only well-known id-bearing argument names are expanded, never free text (`content`, `markdown`, `find`, ...).
 */
const FULL_BLOCK_ID = /^(blk-[0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHORT_BLOCK_REF = /^blk-[0-9a-f]{8}$/;

/** Argument names that carry one block id. */
const BLOCK_ID_KEYS = new Set(['blockId', 'block_id', 'afterBlockId', 'after_block_id', 'parentBlockId', 'parent_block_id', 'heading_id', 'headingId']);
/**
 * Argument names that carry a LIST of block ids: an array, or one string with ids separated by whitespace or commas. The reorder
 * operation of patch_blocks reads `blockIds`, `block_ids`, `ids` and `order` and splits a string on /[\s,，]+/ (parseOperations in tools.ts).
 * Keep this set equal to what the tool layer accepts, otherwise a ref the context shows is silently ignored in that shape.
 */
const BLOCK_ID_LIST_KEYS = new Set(['blockIds', 'block_ids', 'ids', 'order']);

/** Returns the display form of a block id within one page: the short ref when unique among `blocks`, otherwise the full id. */
export function blockRefFormatter(blocks: readonly { id: string }[]): (id: string) => string {
  const counts = new Map<string, number>();
  for (const id of new Set(blocks.map((block) => block.id))) {
    const short = FULL_BLOCK_ID.exec(id)?.[1];
    if (short) counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return (id) => {
    const short = FULL_BLOCK_ID.exec(id)?.[1];
    return short && counts.get(short) === 1 ? short : id;
  };
}

type Args = Record<string, unknown>;

/** Page ids a call refers to, used to resolve short block refs. */
function referencedPageIds(args: Args): string[] {
  const ids: string[] = [];
  if (typeof args.page_id === 'string') ids.push(args.page_id.trim());
  if (Array.isArray(args.page_ids)) for (const id of args.page_ids) if (typeof id === 'string') ids.push(id.trim());
  return ids;
}

/**
 * Expands short block refs in the id-bearing arguments of one tool call. Returns the same object when nothing needs expanding, so the
 * (rare) full-id path costs a single scan and keeps idempotency fingerprints unchanged.
 */
export function expandBlockRefs(args: Args, blocksOfPage: (pageId: string) => readonly { id: string }[] | undefined): Args {
  const pageIds = referencedPageIds(args);
  if (!pageIds.length) return args;
  let candidates: string[] | undefined;
  const resolve = (value: string): string => {
    if (!SHORT_BLOCK_REF.test(value)) return value;
    candidates ??= pageIds.flatMap((pageId) => blocksOfPage(pageId)?.map((block) => block.id) ?? []);
    const matches = candidates.filter((id) => id.startsWith(value + '-'));
    return matches.length === 1 ? matches[0] : value;
  };
  let changed = false;
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if (!key) return value;
      // Each separated token of a list string is resolved on its own; separators are kept, unresolved tokens stay as they are.
      const next = BLOCK_ID_KEYS.has(key) ? resolve(value) : BLOCK_ID_LIST_KEYS.has(key) ? value.replace(/[^\s,，]+/g, resolve) : value;
      if (next !== value) changed = true;
      return next;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Args).map(([entryKey, entry]) => [entryKey, walk(entry, entryKey)]));
    }
    return value;
  };
  const expanded = walk(args) as Args;
  return changed ? expanded : args;
}
