/**
 * Normalizes model-written block specs before they reach the store:
 * - recursive `children` become flat blocks with parentBlockId links;
 * - model-chosen IDs (temp IDs like "b1") are remapped to fresh server IDs, and references to them
 *   (parentBlockId / afterBlockId / blockId) are rewritten, so temp IDs never collide across pages;
 * - block-level Markdown that leaked into `content` ("## 标题\n- 要点") is expanded into real blocks,
 *   because the editor renders `content` as inline Markdown only.
 */
import type { BlockInput, BlockProps, BlockType } from '../../src/types/workspace';
import { isValidBlockType, parseMarkdownToBlocks } from '../../src/lib/workspaceLogic';

type Arguments = Record<string, unknown>;

export const MAX_BLOCKS_PER_CALL = 3_000;
const MAX_DEPTH = 8;

export interface SpecContext {
  newId: () => string;
  /** Model-supplied ID -> stored ID. */
  idMap: Map<string, string>;
  /** Block IDs that already exist on the target page. */
  existing: ReadonlySet<string>;
  /** replace_all may keep existing IDs (unchanged blocks keep history); inserts/creates always get fresh IDs. */
  keepExistingIds: boolean;
  used: Set<string>;
  count: number;
}

export function createSpecContext(newId: () => string, existing: Iterable<string> = [], idMap = new Map<string, string>()): SpecContext {
  return { newId, idMap, existing: new Set(existing), keepExistingIds: false, used: new Set(), count: 0 };
}

/** Resolves a block reference written by the model: temp IDs map to the stored ID, others stay as-is. */
export function resolveBlockRef(ctx: SpecContext, ref: string): string {
  return ctx.idMap.get(ref) ?? ref;
}

const LIST_TYPES = new Set<BlockType>(['bullet_list', 'numbered_list', 'todo', 'toggle']);
const TEXT_TYPES = new Set<BlockType>(['paragraph', 'heading_1', 'heading_2', 'heading_3', 'bullet_list', 'numbered_list', 'todo', 'toggle', 'quote', 'callout']);
const BLOCK_MARKER_LINE = /^\s*(?:#{1,6}\s|[-*+•]\s|>\s?|\d{1,3}[.)]\s|```|~~~|\|.*\|\s*$|(?:-\s*){3,}$|<details\b)/;

/** True when text contains a line that starts with block-level Markdown (heading, list, quote, fence, table…). */
export function hasBlockMarkdown(text: string): boolean {
  return text.split('\n').some((line) => BLOCK_MARKER_LINE.test(line));
}

const VALID_ALIGNS = new Set(['left', 'center', 'right']);

function normalizeTableRowsInput(rawRows: unknown): string[][] | undefined {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return undefined;
  const rows: string[][] = [];
  for (const row of rawRows) {
    if (Array.isArray(row)) {
      rows.push(row.map((cell) => (typeof cell === 'string' ? cell : cell == null ? '' : String(cell))));
    } else if (typeof row === 'string') {
      const cells = row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
      if (cells.length > 0) rows.push(cells);
    } else if (row && typeof row === 'object') {
      const obj = row as Record<string, unknown>;
      if (Array.isArray(obj.cells)) {
        rows.push(obj.cells.map((cell) => (typeof cell === 'string' ? cell : cell == null ? '' : String(cell))));
      } else {
        const vals = Object.values(obj).map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)));
        if (vals.length > 0) rows.push(vals);
      }
    }
  }
  if (!rows.length) return undefined;
  const width = Math.max(1, ...rows.map((r) => r.length));
  return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
}

function sanitizeProps(raw: BlockProps): BlockProps {
  const out: BlockProps = {};
  if (typeof raw.checked === 'boolean') out.checked = raw.checked;
  if (typeof raw.collapsed === 'boolean') out.collapsed = raw.collapsed;
  if (typeof raw.isToggleable === 'boolean') out.isToggleable = raw.isToggleable;
  if (typeof raw.language === 'string' && raw.language.trim()) out.language = raw.language.trim();
  if (typeof raw.icon === 'string' && raw.icon.trim()) out.icon = raw.icon.trim();
  if (typeof raw.details === 'string') out.details = raw.details;
  if (typeof raw.url === 'string') out.url = raw.url;
  if (typeof raw.caption === 'string') out.caption = raw.caption;
  if (typeof raw.fileName === 'string') out.fileName = raw.fileName;
  if (typeof raw.mimeType === 'string') out.mimeType = raw.mimeType;
  if (typeof raw.attachmentId === 'string') out.attachmentId = raw.attachmentId;
  if (typeof raw.fileSize === 'number' && Number.isFinite(raw.fileSize)) out.fileSize = raw.fileSize;
  if (typeof raw.previewWidth === 'number' && Number.isFinite(raw.previewWidth) && raw.previewWidth > 0) out.previewWidth = raw.previewWidth;
  if (typeof raw.targetPageId === 'string') out.targetPageId = raw.targetPageId;
  if (typeof raw.textColor === 'string' && raw.textColor.trim()) out.textColor = raw.textColor.trim();
  if (typeof raw.backgroundColor === 'string' && raw.backgroundColor.trim()) out.backgroundColor = raw.backgroundColor.trim();
  if (typeof raw.align === 'string' && VALID_ALIGNS.has(raw.align)) out.align = raw.align as BlockProps['align'];
  const rows = normalizeTableRowsInput(raw.rows);
  if (rows) out.rows = rows;
  return out;
}

export function parseBlockProps(input: Arguments): BlockProps {
  let source: unknown = input.props;
  if (typeof input.props_json === 'string' && input.props_json.trim()) {
    try { source = JSON.parse(input.props_json); } catch { throw new Error('props_json 不是有效的 JSON'); }
  }
  if (source === undefined || source === null) return {};
  if (typeof source !== 'object' || Array.isArray(source)) throw new Error('内容块属性无效');
  return sanitizeProps(source as BlockProps);
}

/** Removes a leading Markdown marker that duplicates the block type (e.g. heading_2 "## 标题", bullet "- 项"). */
function stripRedundantMarker(type: BlockType, content: string, props: BlockProps): string {
  switch (type) {
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
      return content.replace(/^\s*#{1,6}\s+/, '');
    case 'bullet_list':
      return content.replace(/^\s*[-*+•]\s+(?!\[[ xX]\])/, '');
    case 'numbered_list':
      return content.replace(/^\s*\d{1,3}(?:[.)]\s+|、\s*)/, '');
    case 'todo': {
      const match = /^\s*(?:[-*+]\s+)?\[([ xX])\]\s*/.exec(content);
      if (!match) return content;
      if (props.checked === undefined) props.checked = match[1].toLowerCase() === 'x';
      return content.slice(match[0].length);
    }
    case 'quote':
    case 'callout':
      return content.replace(/^\s*>\s?/, '');
    default:
      return content;
  }
}

function assignId(ctx: SpecContext, rawId: unknown): string {
  const requested = typeof rawId === 'string' && rawId.trim() ? rawId.trim().slice(0, 200) : undefined;
  if (requested && ctx.keepExistingIds && ctx.existing.has(requested) && !ctx.used.has(requested)) {
    ctx.used.add(requested);
    return requested;
  }
  const id = ctx.newId();
  if (requested && !ctx.idMap.has(requested)) ctx.idMap.set(requested, id);
  ctx.used.add(id);
  return id;
}

function bump(ctx: SpecContext, by = 1) {
  ctx.count += by;
  if (ctx.count > MAX_BLOCKS_PER_CALL) throw new Error('单次写入的内容块过多（上限 ' + MAX_BLOCKS_PER_CALL + '）');
}

/** Expands Markdown text into blocks under `parentId`, with fresh IDs. */
function expandMarkdown(ctx: SpecContext, text: string, parentId: string | null): BlockInput[] {
  const parsed = parseMarkdownToBlocks(text, () => ctx.newId(), { extractTitle: false }).blocks;
  bump(ctx, parsed.length);
  return parsed.map((item) => {
    ctx.used.add(item.id);
    return { id: item.id, parentBlockId: item.parentBlockId ?? parentId, type: item.type, content: item.content, props: item.props };
  });
}

/**
 * Converts one model block spec (possibly with nested `children` and Markdown in `content`) into flat blocks.
 * The first returned block carries the spec's (remapped) ID.
 */
export function normalizeBlockSpec(ctx: SpecContext, input: unknown, parentId: string | null, depth = 0): BlockInput[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('内容块格式无效');
  const spec = input as Arguments;
  const type = spec.type ?? spec.blockType ?? spec.block_type ?? 'paragraph';
  if (typeof type !== 'string' || !isValidBlockType(type)) throw new Error('不支持的块类型 ' + String(type));
  const props = parseBlockProps(spec);
  let content = typeof spec.content === 'string' ? spec.content.replace(/\r\n?/g, '\n') : '';
  const explicitParent = typeof spec.parentBlockId === 'string' ? spec.parentBlockId : typeof spec.parent_block_id === 'string' ? spec.parent_block_id : undefined;
  let parent = parentId;
  if (parent === null && explicitParent) {
    const resolved = resolveBlockRef(ctx, explicitParent);
    parent = ctx.used.has(resolved) || ctx.existing.has(resolved) ? resolved : null;
  }
  const id = assignId(ctx, spec.id);
  bump(ctx);

  const out: BlockInput[] = [];
  let childParent = id;
  if (TEXT_TYPES.has(type)) content = stripRedundantMarker(type, content, props);

  if (type === 'table' && !props.rows && content.trim()) {
    const parsedTable = parseMarkdownToBlocks(content, () => ctx.newId(), { extractTitle: false }).blocks.find((b) => b.type === 'table');
    if (parsedTable?.props.rows?.length) {
      props.rows = parsedTable.props.rows;
      content = '';
    }
  }

  if (type === 'paragraph' && (content.includes('\n') || hasBlockMarkdown(content))) {
    const expanded = expandMarkdown(ctx, content, parent);
    if (expanded.length) {
      // The first expanded block takes over the spec's ID so references to it stay valid.
      const first = expanded[0];
      const oldFirst = first.id!;
      first.id = id;
      first.props = { ...props, ...first.props };
      for (const item of expanded) if (item.parentBlockId === oldFirst) item.parentBlockId = id;
      out.push(...expanded);
      childParent = expanded.filter((item) => item.parentBlockId === parent).at(-1)?.id ?? id;
    } else {
      out.push({ id, parentBlockId: parent, type, content: '', props });
    }
  } else if (TEXT_TYPES.has(type) && content.includes('\n')) {
    const [firstLine, ...restLines] = content.split('\n');
    const rest = restLines.join('\n');
    const isHeading = type.startsWith('heading_');
    if (isHeading || hasBlockMarkdown(rest)) {
      out.push({ id, parentBlockId: parent, type, content: firstLine.trim(), props });
      // Lists and toggles adopt following Markdown as children; headings/quotes get siblings.
      out.push(...expandMarkdown(ctx, rest, LIST_TYPES.has(type) ? id : parent));
    } else {
      out.push({ id, parentBlockId: parent, type, content, props });
    }
  } else {
    out.push({ id, parentBlockId: parent, type, content, props });
  }

  if (Array.isArray(spec.children) && spec.children.length) {
    if (depth >= MAX_DEPTH) throw new Error('内容块嵌套层级过深');
    for (const child of spec.children) out.push(...normalizeBlockSpec(ctx, child, childParent, depth + 1));
  }
  return out;
}

export function normalizeBlockSpecs(ctx: SpecContext, input: unknown, parentId: string | null = null): BlockInput[] {
  if (typeof input === 'string' && input.trim().startsWith('[')) {
    try { input = JSON.parse(input); } catch { /* reported below */ }
  }
  if (!Array.isArray(input)) throw new Error('blocks 必须是数组');
  if (input.length > MAX_BLOCKS_PER_CALL) throw new Error('单次写入的内容块过多（上限 ' + MAX_BLOCKS_PER_CALL + '）');
  return input.flatMap((item) => normalizeBlockSpec(ctx, item, parentId));
}

/** Compact list of written blocks for tool results: "blk-… heading_2 早上". */
export function describeBlocks(blocks: BlockInput[], limit = 120): string[] {
  return blocks.slice(0, limit).map((item) => {
    const text = Array.from(item.content.replace(/\s+/g, ' ').trim()).slice(0, 16).join('');
    return [item.id, item.type, text].filter(Boolean).join(' ');
  });
}
