/**
 * Context the orchestrator prefetches into the latest user message (never into the system prompt, so the
 * cached prefix stays stable): workspace outline, attached pages with block IDs, ready attachment text,
 * plus compact notes about earlier tool results and thread-title derivation.
 */
import type { Block, Page, PageWithBlocks, ToolReceipt } from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import { blockRefFormatter } from './blockRefs';
import { findPagesHint, readMorePageHint, type ToolVocabulary } from './toolVocabulary';

const clip = (text: string, max: number) => {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
};
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Indented page tree with IDs and revisions, capped to the most recently updated pages. */
export function buildWorkspaceOutline(store: WorkspaceStore, limit = 150, vocabulary: ToolVocabulary = 'compact'): string {
  const pages = store.listActivePages();
  if (!pages.length) return '[工作区目录] 目前没有页面';
  const chosen = pages.length > limit
    ? new Set(pages.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit).map((page) => page.id))
    : new Set(pages.map((page) => page.id));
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
      const orphan = depth === 0 && page.parentId && !chosen.has(page.parentId) ? `（父页面 ${page.parentId}）` : '';
      lines.push(`${'  '.repeat(depth)}- ${page.id}「${clip(oneLine(page.title || '无标题'), 40)}」r${page.revision}${orphan}`);
      if (depth < 12) walk(page.id, depth + 1);
    }
  };
  walk(null, 0);
  const header = pages.length > limit
    ? `[工作区目录] 共 ${pages.length} 页，以下为最近更新的 ${limit} 页（缩进表示子页面），其余用 ${findPagesHint(vocabulary)} 查询`
    : `[工作区目录] 共 ${pages.length} 页（缩进表示子页面）`;
  return header + '\n' + lines.join('\n');
}

function blockLine(store: WorkspaceStore, block: Block): string {
  const text = clip(oneLine(block.content), 600);
  switch (block.type) {
    case 'todo': return `todo${block.props.checked ? ' ✓' : ''} ${text}`;
    case 'callout': return `callout ${block.props.icon || '💡'} ${text}`;
    case 'code': return `code(${block.props.language || 'text'}) ${clip(block.content.replace(/\n/g, '⏎'), 400)}`;
    case 'table': {
      const rows = block.props.rows || [];
      return `table ${rows.length}行 ` + clip(rows.slice(0, 6).map((row) => '| ' + row.join(' | ') + ' |').join(' '), 600);
    }
    case 'image': return `image ${block.props.caption || block.props.fileName || ''}`.trim();
    case 'attachment': return `attachment ${block.props.fileName || ''}`.trim();
    case 'subpage': {
      const target = block.props.targetPageId ? store.getPage(block.props.targetPageId) : null;
      const status = !target ? 'missing' : target.deletedAt ? 'trashed' : 'active';
      return `subpage ${block.props.targetPageId || ''}「${target?.title || block.content || '无标题'}」${status === 'active' ? '' : ' ' + status}`;
    }
    case 'divider': return 'divider';
    case 'paragraph': return text;
    default: return `${block.type} ${text}`;
  }
}

/** Compact Markdown-like rendering with block IDs so the model can patch without a get_page round. */
export function renderPageForContext(store: WorkspaceStore, page: PageWithBlocks, maxChars = 12_000, vocabulary: ToolVocabulary = 'compact'): string {
  const byId = new Map(page.blocks.map((block) => [block.id, block]));
  const depthOf = (block: Block) => {
    let depth = 0;
    const seen = new Set([block.id]);
    for (let cursor = block.parentBlockId; cursor && byId.has(cursor) && !seen.has(cursor); cursor = byId.get(cursor)!.parentBlockId) {
      seen.add(cursor);
      depth += 1;
    }
    return depth;
  };
  const ref = blockRefFormatter(page.blocks);
  const lines: string[] = [];
  let used = 0;
  let shown = 0;
  for (const block of page.blocks) {
    const line = `${'  '.repeat(Math.min(depthOf(block), 8))}[${ref(block.id)}] ${blockLine(store, block)}`;
    if (used + line.length > maxChars && shown > 0) break;
    lines.push(line);
    used += line.length + 1;
    shown += 1;
  }
  const rest = page.blocks.length - shown;
  const header = `[引用页面] ${page.id}「${page.title || '无标题'}」r${page.revision} · 共 ${page.blocks.length} 块`
    + (rest > 0 ? `，以下为前 ${shown} 块，其余用 ${readMorePageHint(vocabulary, shown, page.id)} 读取` : '，以下为完整内容')
    + '（每行：[块ID] 类型 内容；段落省略类型；缩进表示子块；块ID可直接用于工具参数）';
  return header + '\n' + (lines.join('\n') || '（空白页面）');
}

/**
 * The user's selection, in full. It is the user's own text and the thing they asked about, so it is never clipped silently:
 * `startRun` accepts up to 40,000 characters and a longer selection is marked there; anything over the input budget is rejected
 * visibly by AiRequestBudget instead of being cut.
 */
export function renderSelection(selection: { pageId: string; blockId: string; text: string }): string {
  return `[选中片段] ${selection.pageId}/${selection.blockId}（共 ${Array.from(selection.text).length} 字，以下为完整选区）：\n${selection.text}`;
}

/** One-line memory of what an earlier assistant turn changed, e.g. "[已执行] create_page page-x「日记」r2". */
export function buildReceiptNote(receipts: readonly ToolReceipt[] | undefined): string {
  const items = (receipts || []).filter((receipt) =>
    (receipt.status === 'success' && (receipt.workspaceChanged || receipt.clientAction))
    || receipt.status === 'pending_confirmation' || receipt.status === 'cancelled');
  if (!items.length) return '';
  const parts = items.slice(-12).map((receipt) => {
    const target = [receipt.pageId, receipt.pageTitle !== undefined ? '「' + clip(receipt.pageTitle || '无标题', 30) + '」' : '', receipt.revision ? 'r' + receipt.revision : '']
      .filter(Boolean).join('');
    const status = receipt.status === 'success' ? '' : receipt.status === 'pending_confirmation' ? '（待用户确认）' : '（已取消）';
    return [receipt.toolName, target || clip(receipt.summary, 40)].filter(Boolean).join(' ') + status;
  });
  return '\n[已执行] ' + parts.join('；');
}

/** Thread title from the first prompt: whole code points, first sentence, about 20 characters. */
export function deriveThreadTitle(prompt: string, max = 20): string {
  const trimmed = prompt.trim();
  const sentence = trimmed.split(/[。！？!?；;\n]/).map((part) => part.trim()).find(Boolean) ?? trimmed;
  const chars = Array.from(sentence.replace(/\s+/g, ' ').trim());
  if (chars.length <= max) return chars.join('') || '新对话';
  for (let index = max; index >= 6; index--) {
    if ('，,、：:'.includes(chars[index])) return chars.slice(0, index).join('');
  }
  return chars.slice(0, max).join('') + '…';
}
