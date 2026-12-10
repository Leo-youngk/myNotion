import type { Block, BlockInput, BlockOperation, PageWithBlocks } from '../types/workspace';

export type EditingBlock = BlockInput & { id: string };
export interface PageContent {
  title: string;
  blocks: EditingBlock[];
}

export function editableBlock({ id, parentBlockId, type, content, props }: Block): EditingBlock {
  return { id, parentBlockId, type, content, props };
}

export function editablePage(page: PageWithBlocks): PageContent {
  const ordered = page.blocks.every((block, i) => i === 0 || page.blocks[i - 1].orderKey <= block.orderKey)
    ? page.blocks
    : page.blocks.slice().sort((a, b) => a.orderKey - b.orderKey);
  return { title: page.title, blocks: ordered.map(editableBlock) };
}

function canonicalValue(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalValue);
  const obj = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) sorted[key] = canonicalValue(v);
  }
  return sorted;
}

export const canonicalEqual = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
const same = canonicalEqual;

function sameBlock(left: EditingBlock, right: EditingBlock): boolean {
  return left === right || left.id === right.id && (left.parentBlockId ?? null) === (right.parentBlockId ?? null)
    && left.type === right.type && left.content === right.content && same(left.props, right.props);
}

export function sameEditingBlocks(left: EditingBlock[], right: EditingBlock[]): boolean {
  return left === right || left.length === right.length && left.every((block, i) => sameBlock(block, right[i]));
}

/**
 * Ids of the longest run of `order` that keeps the relative order it has in `basePosition`.
 * Which block counts as "moved" is ambiguous (moving one block down equals moving the blocks it passed up), so
 * `pinned` ids that can be kept together are always part of the run.
 */
export function stableIds(order: string[], basePosition: Map<string, number>, pinned: readonly string[] = []): Set<string> {
  const items = order.filter((id) => basePosition.has(id));
  const position = (id: string) => basePosition.get(id)!;
  // Longest increasing run of items[from, to) with base positions strictly between `low` and `high`.
  const longest = (from: number, to: number, low: number, high: number): string[] => {
    const tails: number[] = []; // index into `items` of the smallest tail of an increasing run of each length
    const previous = new Map<number, number>();
    for (let i = from; i < to; i++) {
      const value = position(items[i]);
      if (value <= low || value >= high) continue;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (position(items[tails[mid]]) < value) lo = mid + 1;
        else hi = mid;
      }
      previous.set(i, lo > 0 ? tails[lo - 1] : -1);
      tails[lo] = i;
    }
    const run: string[] = [];
    for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = previous.get(i) ?? -1) run.push(items[i]);
    return run;
  };
  const anchors: number[] = [];
  for (const index of pinned.map((id) => items.indexOf(id)).filter((i) => i >= 0).sort((a, b) => a - b)) {
    if (!anchors.length || position(items[anchors[anchors.length - 1]]) < position(items[index])) anchors.push(index);
  }
  const stable = new Set<string>();
  let from = 0;
  let low = -Infinity;
  for (const anchor of [...anchors, items.length]) {
    const atEnd = anchor === items.length;
    for (const id of longest(from, anchor, low, atEnd ? Infinity : position(items[anchor]))) stable.add(id);
    if (!atEnd) { stable.add(items[anchor]); low = position(items[anchor]); from = anchor + 1; }
  }
  return stable;
}
/**
 * Orders the surviving blocks of a three-way merge.
 * A block that is new, or moved relative to the base, is "placed": it follows the nearest surviving
 * predecessor in the list of the side that placed it. Everything else keeps its base order.
 * Concurrent placements after the same block keep the local side first. Returns null when both sides
 * moved one block to different places, or when placements depend on each other in a cycle.
 */
function mergeOrder(base: string[], local: string[], remote: string[], alive: Set<string>): string[] | null {
  const basePosition = new Map(base.map((id, i) => [id, i]));
  const sides = [local, remote].map((ids) => {
    const present = ids.filter((id) => alive.has(id));
    const stable = stableIds(present, basePosition);
    return { present, placed: present.filter((id) => !stable.has(id)) };
  });
  const moved = new Set(sides.flatMap((side) => side.placed));
  const after = new Map<string | null, string[]>();
  const anchorOfPlaced = new Map<string, string | null>();
  for (const { present, placed } of sides) {
    const placedSet = new Set(placed);
    let anchor: string | null = null;
    for (const id of present) {
      if (placedSet.has(id)) {
        if (anchorOfPlaced.has(id)) {
          if (anchorOfPlaced.get(id) !== anchor) return null;
        } else {
          anchorOfPlaced.set(id, anchor);
          const list = after.get(anchor);
          if (list) list.push(id);
          else after.set(anchor, [id]);
        }
      }
      anchor = id;
    }
  }
  const result: string[] = [];
  const visited = new Set<string>();
  let cyclic = false;
  const emit = (anchor: string | null) => {
    for (const id of after.get(anchor) ?? []) {
      if (visited.has(id)) { cyclic = true; return; }
      visited.add(id);
      result.push(id);
      emit(id);
    }
  };
  emit(null);
  for (const id of base) {
    if (!alive.has(id) || moved.has(id)) continue;
    visited.add(id);
    result.push(id);
    emit(id);
  }
  return cyclic || result.length !== alive.size ? null : result;
}

/**
 * Three-way merge of two edited versions of one page.
 * Blocks merge by id: a block changed on one side takes that change, a block changed identically on
 * both sides is kept, and a block changed differently on both sides (or deleted on one side and
 * edited on the other) is a conflict. Block order merges as inserts, deletes and moves of disjoint
 * blocks. Returns null on any conflict, so that nothing is ever overwritten silently.
 */
export function mergePageContent(base: PageContent, local: PageContent, remote: PageContent): PageContent | null {
  if (local.title !== base.title && remote.title !== base.title && local.title !== remote.title) return null;
  const title = local.title === base.title ? remote.title : local.title;

  const maps = [base, local, remote].map((page) => new Map(page.blocks.map((block) => [block.id, block])));
  const merged = new Map<string, EditingBlock>();
  for (const id of new Set(maps.flatMap((map) => [...map.keys()]))) {
    const original = maps[0].get(id);
    const draft = maps[1].get(id);
    const server = maps[2].get(id);
    if (!same(draft, original) && !same(server, original) && !same(draft, server)) return null;
    const winner = same(draft, original) ? server : draft;
    if (winner) merged.set(id, winner);
  }
  for (const block of merged.values()) {
    if (block.parentBlockId && !merged.has(block.parentBlockId)) return null;
  }

  let order: string[] | null;
  if (sameEditingBlocks(local.blocks, base.blocks)) order = remote.blocks.map((block) => block.id).filter((id) => merged.has(id));
  else if (sameEditingBlocks(remote.blocks, base.blocks)) order = local.blocks.map((block) => block.id).filter((id) => merged.has(id));
  else order = mergeOrder(base.blocks.map((b) => b.id), local.blocks.map((b) => b.id), remote.blocks.map((b) => b.id), new Set(merged.keys()));
  if (!order) return null;
  return { title, blocks: order.map((id) => merged.get(id)!) };
}

function updateOperation(original: EditingBlock, next: EditingBlock): BlockOperation {
  const operation: Extract<BlockOperation, { type: 'update' }> = { type: 'update', blockId: next.id };
  if (original.content !== next.content) operation.content = next.content;
  if (original.type !== next.type) operation.blockType = next.type;
  if ((original.parentBlockId ?? null) !== (next.parentBlockId ?? null)) operation.parentBlockId = next.parentBlockId ?? null;
  if (!same(original.props, next.props)) {
    operation.props = next.props;
    operation.replaceProps = true;
  }
  return operation;
}

/**
 * Smallest operation list that turns `base` into `next` under the server's operation semantics:
 * updates of changed blocks (also re-parenting, so surviving children are not cascaded away),
 * deletes of removed blocks, inserts of new blocks after their predecessor, and one `reorder`
 * only when the surviving order still differs afterwards. Never `replace_all` unless `next`
 * refers to a parent that does not exist.
 */
export function diffPageBlocks(base: EditingBlock[], next: EditingBlock[]): BlockOperation[] {
  const nextIds = new Set(next.map((block) => block.id));
  if (next.some((block) => block.parentBlockId && !nextIds.has(block.parentBlockId))) return [{ type: 'replace_all', blocks: next }];
  const baseById = new Map(base.map((block) => [block.id, block]));
  const operations: BlockOperation[] = [];

  for (const block of next) {
    const original = baseById.get(block.id);
    if (original && !sameBlock(original, block)) operations.push(updateOperation(original, block));
  }
  const removed = new Set(base.filter((block) => !nextIds.has(block.id)).map((block) => block.id));
  for (const block of base) {
    if (removed.has(block.id) && !(block.parentBlockId && removed.has(block.parentBlockId))) operations.push({ type: 'delete', blockId: block.id });
  }

  const order = base.filter((block) => !removed.has(block.id)).map((block) => block.id);
  let previous: string | null = null;
  for (const block of next) {
    if (!baseById.has(block.id)) {
      operations.push({ type: 'insert', afterBlockId: previous, block: { ...block } });
      order.splice(previous === null ? 0 : order.indexOf(previous) + 1, 0, block.id);
    }
    previous = block.id;
  }
  if (order.some((id, i) => id !== next[i].id)) operations.push({ type: 'reorder', blockIds: next.map((block) => block.id) });
  return operations;
}

/** Applies operations produced by `diffPageBlocks` (same semantics as the server) to editing blocks. */
export function applyEditingOperations(base: EditingBlock[], operations: BlockOperation[]): EditingBlock[] {
  let list = base.slice();
  for (const operation of operations) {
    if (operation.type === 'replace_all') {
      list = operation.blocks.map((block, i) => ({ ...block, id: block.id ?? `replaced-${i}`, parentBlockId: block.parentBlockId ?? null }));
    } else if (operation.type === 'insert') {
      const block = { ...operation.block, id: operation.block.id ?? '', parentBlockId: operation.block.parentBlockId ?? null };
      const index = operation.afterBlockId === null ? 0
        : operation.afterBlockId === undefined ? list.length
          : list.findIndex((item) => item.id === operation.afterBlockId) + 1 || list.length;
      list.splice(index, 0, block);
    } else if (operation.type === 'update') {
      list = list.map((block) => block.id !== operation.blockId ? block : {
        ...block,
        ...(operation.content !== undefined ? { content: operation.content } : {}),
        ...(operation.blockType !== undefined ? { type: operation.blockType } : {}),
        ...(operation.parentBlockId !== undefined ? { parentBlockId: operation.parentBlockId } : {}),
        ...(operation.props !== undefined ? { props: operation.replaceProps ? { ...operation.props } : { ...block.props, ...operation.props } } : {}),
      });
    } else if (operation.type === 'delete') {
      const removed = new Set([operation.blockId]);
      for (let size = 0; size !== removed.size;) {
        size = removed.size;
        for (const block of list) if (block.parentBlockId && removed.has(block.parentBlockId)) removed.add(block.id);
      }
      list = list.filter((block) => !removed.has(block.id));
    } else {
      const byId = new Map(list.map((block) => [block.id, block]));
      const ordered: EditingBlock[] = [];
      for (const id of operation.blockIds) {
        const block = byId.get(id);
        if (block) { ordered.push(block); byId.delete(id); }
      }
      list = [...ordered, ...byId.values()];
    }
  }
  return list;
}
