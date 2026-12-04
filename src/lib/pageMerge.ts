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
  return { title: page.title, blocks: page.blocks.map(editableBlock) };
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
const structure = (blocks: EditingBlock[]) => blocks.map(({ id, parentBlockId }) => [id, parentBlockId]);

function sameBlock(left: EditingBlock, right: EditingBlock): boolean {
  return left === right || left.id === right.id && left.parentBlockId === right.parentBlockId
    && left.type === right.type && left.content === right.content && same(left.props, right.props);
}

export function sameEditingBlocks(left: EditingBlock[], right: EditingBlock[]): boolean {
  return left === right || left.length === right.length && left.every((block, i) => sameBlock(block, right[i]));
}

export function mergePageContent(base: PageContent, local: PageContent, remote: PageContent): PageContent | null {
  const baseShape = structure(base.blocks);
  const localShape = structure(local.blocks);
  const remoteShape = structure(remote.blocks);
  if (local.title !== base.title && remote.title !== base.title && local.title !== remote.title) return null;
  if (!same(localShape, baseShape) && !same(remoteShape, baseShape) && !same(localShape, remoteShape)) return null;

  const maps = [base, local, remote].map((page) => new Map(page.blocks.map((block) => [block.id, block])));
  const result = new Map<string, EditingBlock>();
  for (const id of new Set(maps.flatMap((map) => [...map.keys()]))) {
    const original = maps[0].get(id);
    const draft = maps[1].get(id);
    const server = maps[2].get(id);
    if (!same(draft, original) && !same(server, original) && !same(draft, server)) return null;
    const merged = same(draft, original) ? server : draft;
    if (merged) result.set(id, merged);
  }

  const order = same(localShape, baseShape) ? remote.blocks : local.blocks;
  return {
    title: local.title === base.title ? remote.title : local.title,
    blocks: order.flatMap(({ id }) => result.has(id) ? [result.get(id)!] : []),
  };
}

export function diffPageBlocks(base: EditingBlock[], next: EditingBlock[]): BlockOperation[] {
  if (!same(structure(base), structure(next))) return [{ type: 'replace_all', blocks: next }];
  const operations: BlockOperation[] = [];
  next.forEach((block, index) => {
    if (sameBlock(block, base[index])) return;
    operations.push({ type: 'update', blockId: block.id, blockType: block.type, content: block.content, props: block.props, replaceProps: true });
  });
  return operations;
}
