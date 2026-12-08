import { blockToNode, getNodeById } from '@blocknote/core';
import type { Block } from '../types/workspace';
import { canonicalEqual, sameEditingBlocks, stableIds, type EditingBlock } from '../lib/pageMerge';
import { blocksToBlockNote } from './convert';
import type { NotionBlock, NotionEditor, NotionPartialBlock } from './schema';

const TEXT_PROP_DEFAULTS = {
  textColor: 'default',
  backgroundColor: 'default',
  textAlignment: 'left',
} as const;

/** BlockNote reports every prop; workspace blocks store only the non-default ones. */
export function withBlockNoteDefaults(block: NotionPartialBlock): NotionPartialBlock {
  const b = block as unknown as { type?: string; props?: Record<string, unknown> };
  const props = b.props || {};
  switch (b.type) {
    case 'paragraph':
    case 'bulletListItem':
    case 'numberedListItem':
    case 'toggleListItem':
    case 'quote':
      return { ...block, props: { ...TEXT_PROP_DEFAULTS, ...props } } as NotionPartialBlock;
    case 'heading':
      return { ...block, props: { ...TEXT_PROP_DEFAULTS, isToggleable: false, ...props } } as NotionPartialBlock;
    case 'checkListItem':
      return { ...block, props: { ...TEXT_PROP_DEFAULTS, checked: false, ...props } } as NotionPartialBlock;
    case 'callout':
      return { ...block, props: { icon: '💡', textColor: 'default', backgroundColor: 'default', ...props } } as NotionPartialBlock;
    case 'image':
      return {
        ...block,
        props: { backgroundColor: 'default', textAlignment: 'left', url: '', caption: '', name: '', ...props },
      } as NotionPartialBlock;
    default:
      return block;
  }
}

/** Editing blocks as stored blocks in document order, which is what the conversion to BlockNote reads. */
export const withOrder = (blocks: EditingBlock[]): Block[] => blocks.map((block, index) => ({ ...block, pageId: '', orderKey: (index + 1) * 1000, updatedAt: '' }) as Block);

interface LevelPlan {
  parentId: string | null;
  current: NotionBlock[];
  target: NotionBlock[];
  kept: Set<string>;
  children: Map<string, LevelPlan>;
}

/** Blocks the selection touches (and their ancestors). They are never removed and re-inserted just to move another block. */
function selectedBlockIds(editor: NotionEditor): string[] {
  const selection = editor.prosemirrorView?.state.selection as undefined | { $anchor: PmPosition; $head: PmPosition; node?: { type: { name: string }; attrs: { id?: string } } };
  const ids = new Set<string>();
  if (!selection) return [];
  if (selection.node?.type.name === 'blockContainer' && selection.node.attrs.id) ids.add(selection.node.attrs.id);
  for (const position of [selection.$anchor, selection.$head]) {
    for (let depth = position.depth; depth > 0; depth--) {
      const node = position.node(depth);
      if (node.type.name === 'blockContainer' && node.attrs.id) ids.add(node.attrs.id);
    }
  }
  return [...ids];
}

interface PmPosition { depth: number; node(depth: number): { type: { name: string }; attrs: { id?: string } } }

/** Decides, level by level, which blocks stay in place. Blocks outside the longest unchanged run are removed and inserted again. */
function planLevel(current: NotionBlock[], target: NotionBlock[], parentId: string | null, removals: string[], pinned: readonly string[]): LevelPlan {
  const position = new Map(current.map((block, index) => [block.id, index]));
  const kept = stableIds(target.flatMap((block) => block.id ? [block.id] : []), position, pinned);
  for (const block of current) if (!kept.has(block.id)) removals.push(block.id);
  const children = new Map<string, LevelPlan>();
  for (const block of target) {
    if (!block.id || !kept.has(block.id)) continue;
    const existing = current[position.get(block.id)!];
    children.set(block.id, planLevel(existing.children as NotionBlock[], (block.children ?? []) as NotionBlock[], block.id, removals, pinned));
  }
  return { parentId, current, target, kept, children };
}

/**
 * Rewrites the text of one block with the smallest replacement (common prefix and suffix stay), so ProseMirror
 * maps a caret inside the block instead of resetting it. Only for blocks whose type and props are unchanged.
 */
function patchInlineContent(editor: NotionEditor, tr: Parameters<Parameters<NotionEditor['transact']>[0]>[0], target: NotionBlock): boolean {
  const found = getNodeById(target.id, tr.doc);
  const content = found?.node.firstChild;
  if (!found || !content) return false;
  const wanted = blockToNode({ id: target.id, type: target.type, props: target.props, content: target.content } as never, editor.pmSchema).firstChild;
  if (!wanted || wanted.type !== content.type || !content.type.inlineContent) return false;
  const before = content.content;
  const after = wanted.content;
  const start = before.findDiffStart(after);
  if (start === null || start === undefined) return true;
  const ends = before.findDiffEnd(after)!;
  const overlap = start - Math.min(ends.a, ends.b);
  const endBefore = ends.a + Math.max(0, overlap);
  const endAfter = ends.b + Math.max(0, overlap);
  const contentStart = found.posBeforeNode + 2; // the block container and the block content each open once
  tr.replaceWith(contentStart + start, contentStart + endBefore, after.cut(start, endAfter));
  return true;
}

/**
 * Brings the editor to `target` with the fewest changes: unchanged blocks are not touched, text edits replace only the
 * changed characters, and added, removed or moved blocks are inserted or removed on their own. The transaction is
 * not added to the undo history. Selections and carets map through the steps, so a caret in an unchanged block (or in
 * unchanged text) stays where it is.
 */
export function reconcileEditor(
  editor: NotionEditor,
  readDocument: (doc: NotionBlock[]) => { blocks: EditingBlock[] },
  target: EditingBlock[],
): void {
  const tree = blocksToBlockNote(withOrder(target)) as NotionBlock[];
  const currentTree = editor.document as NotionBlock[];
  const currentById = new Map(readDocument(currentTree).blocks.map((block) => [block.id, block]));
  const targetById = new Map(target.map((block) => [block.id, block]));
  const removals: string[] = [];
  const plan = planLevel(currentTree, tree, null, removals, selectedBlockIds(editor));

  const replaceAll = () => editor.replaceBlocks(editor.document, tree as NotionPartialBlock[]);
  if (plan.kept.size === 0) {
    editor.transact((tr) => { tr.setMeta('addToHistory', false); replaceAll(); });
    return;
  }

  const apply = (level: LevelPlan, tr: Parameters<Parameters<NotionEditor['transact']>[0]>[0]) => {
    const remaining = level.current.filter((block) => level.kept.has(block.id));
    if (remaining.length === 0) {
      if (level.target.length && level.parentId !== null) editor.updateBlock(level.parentId, { children: level.target } as never);
      return;
    }
    let previous: string | null = null;
    let batch: NotionBlock[] = [];
    const flush = () => {
      if (!batch.length) return;
      const inserted: { id: string }[] = previous
        ? editor.insertBlocks(batch as NotionPartialBlock[], previous, 'after')
        : editor.insertBlocks(batch as NotionPartialBlock[], remaining[0].id, 'before');
      previous = inserted[inserted.length - 1].id;
      batch = [];
    };
    for (const block of level.target) {
      if (!block.id || !level.kept.has(block.id)) { batch.push(block); continue; }
      flush();
      const existing = currentById.get(block.id);
      const wanted = targetById.get(block.id);
      if (!existing || !wanted || !sameEditingBlocks([existing], [wanted])) {
        const { children, ...fields } = withBlockNoteDefaults(block as NotionPartialBlock) as Record<string, unknown>;
        void children;
        const live = level.current.find((candidate) => candidate.id === block.id)!;
        const sameShape = live.type === block.type && canonicalEqual(live.props, (fields as { props?: unknown }).props)
          && Array.isArray(live.content) && Array.isArray(block.content);
        if (!(sameShape && patchInlineContent(editor, tr, block))) editor.updateBlock(block.id, fields as NotionPartialBlock);
      }
      previous = block.id;
      apply(level.children.get(block.id)!, tr);
    }
    flush();
  };

  const run = () => editor.transact((tr) => {
    tr.setMeta('addToHistory', false);
    if (removals.length) editor.removeBlocks(removals);
    apply(plan, tr);
  });
  try {
    run();
  } catch {
    editor.transact((tr) => { tr.setMeta('addToHistory', false); replaceAll(); });
    return;
  }
  // Safety net: if BlockNote normalized the structure differently, fall back to one full replacement.
  const applied = readDocument(editor.document as NotionBlock[]).blocks;
  if (applied.length !== target.length || applied.some((block, index) => block.id !== target[index].id || block.parentBlockId !== target[index].parentBlockId)) {
    editor.transact((tr) => { tr.setMeta('addToHistory', false); replaceAll(); });
  }
}
