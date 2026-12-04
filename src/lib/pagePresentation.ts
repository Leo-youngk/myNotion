import type { Block } from '../types/workspace';
import type { EditorSelectionBookmark } from '../editor/NotionEditor';

interface PagePresentation {
  blocks: Block[];
  width: number;
  node: HTMLElement;
  scrollTop: number;
  selection?: EditorSelectionBookmark;
  anchor?: { id: string; offset: number };
}

// DOM copies are ephemeral, bounded, and never written to browser/server storage.
const presentations = new Map<string, PagePresentation>();
const MAX_PRESENTATIONS = 5;
let generation = 0;
const contentRect = (node: HTMLElement) => (node.querySelector<HTMLElement>('.bn-block-content') ?? node).getBoundingClientRect();

export function clearPagePresentations() { generation++; presentations.clear(); }
export function pagePresentationGeneration() { return generation; }

export function canMountEditorImmediately(blocks: readonly Block[]) {
  if (blocks.length > 40) return false;
  let textSize = 0;
  let tableCells = 0;
  for (const block of blocks) {
    textSize += block.content.length;
    tableCells += block.props.rows?.reduce((count, row) => count + row.length, 0) ?? 0;
    if (textSize > 12_000 || tableCells > 200) return false;
  }
  return true;
}

export function getPagePresentation(pageId: string, blocks: Block[]) {
  const cached = presentations.get(pageId);
  if (!cached || cached.blocks !== blocks) return undefined;
  presentations.delete(pageId);
  presentations.set(pageId, cached);
  return cached;
}

export function capturePagePresentation(
  pageId: string,
  blocks: Block[],
  scroller: HTMLElement,
  selection?: EditorSelectionBookmark,
  sessionGeneration = generation,
) {
  if (sessionGeneration !== generation) return;
  const source = scroller.querySelector<HTMLElement>('[data-mynotion-editor]');
  if (!source) return;
  const blockNodes = source.querySelectorAll<HTMLElement>('.bn-block-outer[data-id]');
  // Keep large documents out of the DOM cache; their structured blocks remain cached separately.
  if (blockNodes.length > 1200) { presentations.delete(pageId); return; }
  const top = scroller.getBoundingClientRect().top;
  const anchor = Array.from(blockNodes).find((node) => contentRect(node).bottom > top);
  const node = source.cloneNode(true) as HTMLElement;
  node.removeAttribute('data-mynotion-editor');
  node.inert = true;
  node.querySelectorAll('[contenteditable]').forEach((el) => el.removeAttribute('contenteditable'));
  node.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  presentations.delete(pageId);
  presentations.set(pageId, {
    blocks, node, width: source.getBoundingClientRect().width, scrollTop: scroller.scrollTop, selection,
    anchor: anchor ? { id: anchor.dataset.id!, offset: contentRect(anchor).top - top } : undefined,
  });
  while (presentations.size > MAX_PRESENTATIONS) presentations.delete(presentations.keys().next().value!);
}

export function restorePagePosition(scroller: HTMLElement, top: number, anchor?: PagePresentation['anchor']) {
  const target = anchor && Array.from(scroller.querySelectorAll<HTMLElement>('.bn-block-outer[data-id]'))
    .find((node) => node.dataset.id === anchor.id);
  scroller.scrollTop = target && anchor
    ? scroller.scrollTop + contentRect(target).top - scroller.getBoundingClientRect().top - anchor.offset
    : top;
}
