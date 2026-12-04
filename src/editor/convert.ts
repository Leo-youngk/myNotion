/**
 * Conversion between the workspace block model (flat list, inline markdown in `content`)
 * and BlockNote's nested document model.
 *
 * Inline markdown is the canonical, AI-friendly representation stored in `Block.content`
 * (**bold**, *italic*, ~~strike~~, `code`, [text](url), [[pageId|Title]]). Inline styles that
 * markdown can't express (underline, colors) are kept losslessly in `props.rich`, which is only
 * trusted while `props.richSrc` still equals `content` (i.e. nobody — e.g. the AI — rewrote it).
 */
import type { Block, BlockProps, BlockType } from '../types/workspace';
import type { NotionBlock, NotionPartialBlock } from './schema';

type Styles = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  textColor?: string;
  backgroundColor?: string;
};
type StyledText = { type: 'text'; text: string; styles: Styles };
type LinkContent = { type: 'link'; href: string; content: StyledText[] };
type MentionContent = { type: 'pageMention'; props: { pageId: string; title: string } };
export type InlineItem = StyledText | LinkContent | MentionContent;

// ---------------------------------------------------------------------------
// Inline markdown -> BlockNote inline content
// ---------------------------------------------------------------------------

function pushText(out: InlineItem[], text: string, styles: Styles) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === 'text' && sameStyles(last.styles, styles)) {
    last.text += text;
  } else {
    out.push({ type: 'text', text, styles: { ...styles } });
  }
}

function sameStyles(a: Styles, b: Styles): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Styles>;
  for (const k of keys) {
    if ((a[k] || undefined) !== (b[k] || undefined)) return false;
  }
  return true;
}

/** Finds the closing delimiter, skipping escaped characters and inline backtick code spans. */
function findClosing(src: string, from: number, delim: string): number {
  for (let i = from; i <= src.length - delim.length; i++) {
    if (src[i] === '\\') {
      i++;
      continue;
    }
    if (src[i] === '`' && delim !== '`') {
      let tickLen = 1;
      while (src[i + tickLen] === '`') tickLen++;
      const endTick = findCodeSpanClose(src, i + tickLen, tickLen);
      if (endTick !== -1) {
        i = endTick + tickLen - 1;
        continue;
      }
    }
    if (src.startsWith(delim, i)) {
      if (delim === '*') {
        // Skip '**' pairs inside italic unless it's '***' (which closes both italic and bold).
        if (src[i + 1] === '*' && src[i + 2] !== '*') {
          i++;
          continue;
        }
        if (src[i - 1] === '*' && src[i + 1] !== '*') continue;
      }
      return i;
    }
  }
  return -1;
}

/** Finds exact run of `tickLen` backticks not adjacent to another backtick. */
function findCodeSpanClose(src: string, from: number, tickLen: number): number {
  for (let i = from; i <= src.length - tickLen; i++) {
    if (src[i] !== '`') continue;
    let run = 1;
    while (src[i + run] === '`') run++;
    if (run === tickLen) return i;
    i += run - 1;
  }
  return -1;
}

/** Finds closing ')' for a markdown link URL, balancing nested parentheses. */
function findBalancedUrlClose(src: string, from: number): number {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return i;
      depth--;
    } else if (/\s/.test(ch)) {
      return -1;
    }
  }
  return -1;
}

function parseInline(src: string, styles: Styles, out: InlineItem[], allowLinks: boolean): void {
  let buf = '';
  const flush = () => {
    pushText(out, buf, styles);
    buf = '';
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    if (ch === '\\' && i + 1 < src.length && /[\\*~`[\]_()]/.test(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      let tickLen = 1;
      while (src[i + tickLen] === '`') tickLen++;
      const end = findCodeSpanClose(src, i + tickLen, tickLen);
      if (end > i + tickLen) {
        flush();
        let codeText = src.slice(i + tickLen, end);
        // CommonMark: strip one single leading and trailing space if non-blank and both ends are spaces.
        if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && /[^ ]/.test(codeText)) {
          codeText = codeText.slice(1, -1);
        }
        pushText(out, codeText, { ...styles, code: true });
        i = end + tickLen;
        continue;
      }
    }

    if (allowLinks && src.startsWith('[[', i)) {
      const end = src.indexOf(']]', i + 2);
      const inner = end > 0 ? src.slice(i + 2, end) : '';
      const m = /^([a-zA-Z0-9_-]+)\|([^\]]*)$/.exec(inner) || /^([a-zA-Z0-9_-]+)$/.exec(inner);
      if (m) {
        flush();
        out.push({ type: 'pageMention', props: { pageId: m[1], title: m[2] ?? '' } });
        i = end + 2;
        continue;
      }
    }

    if (allowLinks && ch === '[') {
      const close = findClosing(src, i + 1, ']');
      if (close > i && src[close + 1] === '(') {
        const urlEnd = findBalancedUrlClose(src, close + 2);
        const href = urlEnd > close + 2 ? src.slice(close + 2, urlEnd).trim() : '';
        if (href && !/\s/.test(href)) {
          flush();
          const linkItems: InlineItem[] = [];
          parseInline(src.slice(i + 1, close), styles, linkItems, false);
          out.push({
            type: 'link',
            href,
            content: linkItems.filter((x): x is StyledText => x.type === 'text'),
          });
          i = urlEnd + 1;
          continue;
        }
      }
    }

    const tryWrap = (delim: string, patch: Partial<Styles>): boolean => {
      if (!src.startsWith(delim, i)) return false;
      if (delim === '*' && src[i + 1] === '*') return false;
      if (delim === '**' && src[i + 2] === '*') return false;
      const end = findClosing(src, i + delim.length, delim);
      if (end <= i + delim.length) return false;
      const inner = src.slice(i + delim.length, end);
      if (/^\s|\s$/.test(inner)) return false;
      flush();
      parseInline(inner, { ...styles, ...patch }, out, allowLinks);
      i = end + delim.length;
      return true;
    };
    if (
      tryWrap('***', { bold: true, italic: true }) ||
      tryWrap('**', { bold: true }) ||
      tryWrap('~~', { strike: true }) ||
      tryWrap('*', { italic: true })
    ) {
      continue;
    }

    buf += ch;
    i++;
  }
  flush();
}

export function markdownToInline(md: string): InlineItem[] {
  const out: InlineItem[] = [];
  parseInline(md || '', {}, out, true);
  return out;
}

// ---------------------------------------------------------------------------
// BlockNote inline content -> inline markdown
// ---------------------------------------------------------------------------

function escapeMd(text: string): string {
  return text.replace(/([\\*~`[\]])/g, '\\$1');
}

function wrapCodeSpan(text: string): string {
  let maxTicks = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function styledToMd(t: StyledText): string {
  if (!t.text) return '';
  const s = t.styles || {};
  if (s.code) {
    let inner = wrapCodeSpan(t.text);
    if (s.strike) inner = `~~${inner}~~`;
    if (s.italic) inner = `*${inner}*`;
    if (s.bold) inner = `**${inner}**`;
    return inner;
  }
  // Keep surrounding whitespace outside of markers so they stay parseable.
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(t.text)!;
  if (!m[2]) return t.text;
  let core = escapeMd(m[2]);
  if (s.strike) core = `~~${core}~~`;
  if (s.italic) core = `*${core}*`;
  if (s.bold) core = `**${core}**`;
  return `${m[1]}${core}${m[3]}`;
}

function needsRich(items: InlineItem[]): boolean {
  const check = (s: Styles) => Boolean(s.underline || s.textColor || s.backgroundColor);
  return items.some((it) =>
    it.type === 'text' ? check(it.styles || {}) : it.type === 'link' ? it.content.some((c) => check(c.styles || {})) : false
  );
}

export function inlineToMarkdown(items: unknown): string {
  if (!Array.isArray(items)) return '';
  let out = '';
  for (const raw of items as InlineItem[]) {
    if (!raw) continue;
    if (raw.type === 'text') out += styledToMd(raw);
    else if (raw.type === 'link') out += `[${raw.content.map(styledToMd).join('')}](${raw.href})`;
    else if (raw.type === 'pageMention') out += `[[${raw.props.pageId}|${(raw.props.title || '').replace(/[\]|]/g, '')}]]`;
  }
  return out;
}

export function inlineToPlainText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return (items as InlineItem[])
    .map((it) =>
      it.type === 'text' ? it.text : it.type === 'link' ? it.content.map((c) => c.text).join('') : it.props?.title || ''
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Workspace blocks -> BlockNote document
// ---------------------------------------------------------------------------

function inlineFor(block: Block): InlineItem[] {
  const rich = block.props.rich;
  if (Array.isArray(rich) && block.props.richSrc === block.content) {
    return rich as InlineItem[];
  }
  return markdownToInline(block.content);
}

function colorProps(p: BlockProps): Record<string, string> {
  const out: Record<string, string> = {};
  if (p.textColor) out.textColor = p.textColor;
  if (p.backgroundColor) out.backgroundColor = p.backgroundColor;
  if (p.align) out.textAlignment = p.align;
  return out;
}

function toBn(block: Block, children: NotionPartialBlock[]): NotionPartialBlock {
  const p = block.props || {};
  const base = { id: block.id, children } as Record<string, unknown>;
  const text = () => inlineFor(block);
  switch (block.type) {
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
      return {
        ...base,
        type: 'heading',
        props: {
          ...colorProps(p),
          level: Number(block.type.slice(-1)),
          ...(p.isToggleable ? { isToggleable: true } : {}),
        },
        content: text(),
      } as NotionPartialBlock;
    case 'bullet_list':
      return { ...base, type: 'bulletListItem', props: colorProps(p), content: text() } as NotionPartialBlock;
    case 'numbered_list':
      return { ...base, type: 'numberedListItem', props: colorProps(p), content: text() } as NotionPartialBlock;
    case 'todo':
      return { ...base, type: 'checkListItem', props: { ...colorProps(p), checked: Boolean(p.checked) }, content: text() } as NotionPartialBlock;
    case 'toggle': {
      // Legacy toggles keep their hidden body in props.details: surface it as child paragraphs.
      const legacy: NotionPartialBlock[] = p.details
        ? p.details
            .split('\n')
            .filter((l) => l.trim())
            .map((l) => ({ type: 'paragraph', content: markdownToInline(l), children: [] }) as NotionPartialBlock)
        : [];
      return { ...base, children: [...legacy, ...children], type: 'toggleListItem', props: colorProps(p), content: text() } as NotionPartialBlock;
    }
    case 'quote':
      return { ...base, type: 'quote', props: colorProps(p), content: text() } as NotionPartialBlock;
    case 'callout':
      return {
        ...base,
        type: 'callout',
        props: { icon: p.icon || '💡', ...(p.backgroundColor ? { backgroundColor: p.backgroundColor } : {}), ...(p.textColor ? { textColor: p.textColor } : {}) },
        content: text(),
      } as NotionPartialBlock;
    case 'code':
      return {
        ...base,
        type: 'codeBlock',
        props: { language: (p.language || 'text').toLowerCase() },
        content: [{ type: 'text', text: block.content || '', styles: {} }],
      } as NotionPartialBlock;
    case 'table': {
      const rows = p.rows && p.rows.length > 0 ? p.rows : [['', ''], ['', '']];
      const width = Math.max(1, ...rows.map((r) => r.length));
      return {
        ...base,
        type: 'table',
        content: {
          type: 'tableContent',
          headerRows: 1,
          rows: rows.map((r) => ({
            cells: Array.from({ length: width }, (_, i) => markdownToInline(r[i] ?? '')),
          })),
        },
      } as unknown as NotionPartialBlock;
    }
    case 'image':
      return {
        ...base,
        type: 'image',
        props: {
          ...colorProps(p),
          url: p.url || '',
          caption: p.caption || '',
          name: p.fileName || '',
          ...(typeof p.previewWidth === 'number' && p.previewWidth > 0 ? { previewWidth: p.previewWidth } : {}),
        },
      } as NotionPartialBlock;
    case 'attachment':
      return {
        ...base,
        type: 'file',
        props: { url: p.url || '', name: p.fileName || '', caption: p.caption || '' },
      } as NotionPartialBlock;
    case 'subpage':
      return {
        ...base,
        type: 'subpage',
        props: { targetPageId: p.targetPageId || '', title: block.content || '' },
      } as NotionPartialBlock;
    case 'divider':
      return { ...base, type: 'divider' } as NotionPartialBlock;
    default:
      return { ...base, type: 'paragraph', props: colorProps(p), content: text() } as NotionPartialBlock;
  }
}

export function blocksToBlockNote(blocks: Block[]): NotionPartialBlock[] {
  const sorted = blocks.slice().sort((a, b) => a.orderKey - b.orderKey);
  const ids = new Set(sorted.map((b) => b.id));
  const childrenOf = new Map<string | null, Block[]>();
  for (const b of sorted) {
    const parent = b.parentBlockId && ids.has(b.parentBlockId) && b.parentBlockId !== b.id ? b.parentBlockId : null;
    const list = childrenOf.get(parent) || [];
    list.push(b);
    childrenOf.set(parent, list);
  }
  const visited = new Set<string>();
  const build = (parent: string | null): NotionPartialBlock[] =>
    (childrenOf.get(parent) || [])
      .filter((b) => !visited.has(b.id) && (visited.add(b.id), true))
      .map((b) => toBn(b, build(b.id)));
  const doc = build(null);
  return doc.length > 0 ? doc : [{ type: 'paragraph', children: [] } as NotionPartialBlock];
}

// ---------------------------------------------------------------------------
// BlockNote document -> workspace blocks
// ---------------------------------------------------------------------------

type WorkspaceBlockInput = Pick<Block, 'id' | 'parentBlockId' | 'type' | 'content' | 'props'>;

function textProps(bn: Record<string, unknown>, content: unknown): { content: string; props: BlockProps } {
  const props: BlockProps = {};
  const bp = (bn.props || {}) as Record<string, unknown>;
  if (typeof bp.textColor === 'string' && bp.textColor !== 'default') props.textColor = bp.textColor;
  if (typeof bp.backgroundColor === 'string' && bp.backgroundColor !== 'default') props.backgroundColor = bp.backgroundColor;
  if (bp.textAlignment === 'center' || bp.textAlignment === 'right') props.align = bp.textAlignment;
  const md = inlineToMarkdown(content);
  if (Array.isArray(content) && needsRich(content as InlineItem[])) {
    props.rich = content;
    props.richSrc = md;
  }
  return { content: md, props };
}

function fromBn(bn: NotionBlock): { type: BlockType; content: string; props: BlockProps } {
  const b = bn as unknown as Record<string, unknown> & { type: string; props: Record<string, unknown>; content: unknown };
  switch (b.type) {
    case 'heading': {
      const lvl = Math.min(3, Math.max(1, Number(b.props.level) || 1));
      const r = textProps(b, b.content);
      return {
        type: `heading_${lvl}` as BlockType,
        content: r.content,
        props: b.props.isToggleable ? { ...r.props, isToggleable: true } : r.props,
      };
    }
    case 'bulletListItem':
      return { type: 'bullet_list', ...textProps(b, b.content) };
    case 'numberedListItem':
      return { type: 'numbered_list', ...textProps(b, b.content) };
    case 'checkListItem': {
      const r = textProps(b, b.content);
      return { type: 'todo', content: r.content, props: { ...r.props, checked: Boolean(b.props.checked) } };
    }
    case 'toggleListItem':
      return { type: 'toggle', ...textProps(b, b.content) };
    case 'quote':
      return { type: 'quote', ...textProps(b, b.content) };
    case 'callout': {
      const r = textProps(b, b.content);
      return { type: 'callout', content: r.content, props: { ...r.props, icon: String(b.props.icon || '💡') } };
    }
    case 'codeBlock':
      return { type: 'code', content: inlineToPlainText(b.content), props: { language: String(b.props.language || 'text') } };
    case 'table': {
      const tc = b.content as { rows?: { cells: unknown[] }[] } | undefined;
      const rows = (tc?.rows || []).map((r) =>
        r.cells.map((cell) => {
          const c = cell as { type?: string; content?: unknown };
          return inlineToMarkdown(c && c.type === 'tableCell' ? c.content : cell);
        })
      );
      return { type: 'table', content: '', props: { rows } };
    }
    case 'image': {
      const props: BlockProps = {
        url: String(b.props.url || ''),
        caption: String(b.props.caption || ''),
        fileName: String(b.props.name || ''),
        ...attachmentIdFromUrl(String(b.props.url || '')),
      };
      if (typeof b.props.previewWidth === 'number' && b.props.previewWidth > 0) props.previewWidth = b.props.previewWidth;
      if (b.props.textAlignment === 'center' || b.props.textAlignment === 'right') props.align = b.props.textAlignment;
      if (typeof b.props.backgroundColor === 'string' && b.props.backgroundColor !== 'default') props.backgroundColor = b.props.backgroundColor;
      return { type: 'image', content: '', props };
    }
    case 'file':
      return {
        type: 'attachment',
        content: '',
        props: {
          url: String(b.props.url || ''),
          fileName: String(b.props.name || ''),
          caption: String(b.props.caption || ''),
          ...attachmentIdFromUrl(String(b.props.url || '')),
        },
      };
    case 'subpage':
      return {
        type: 'subpage',
        content: String(b.props.title || ''),
        props: { targetPageId: String(b.props.targetPageId || '') },
      };
    case 'divider':
      return { type: 'divider', content: '', props: {} };
    default:
      return { type: 'paragraph', ...textProps(b, b.content) };
  }
}

function attachmentIdFromUrl(url: string): Pick<BlockProps, 'attachmentId'> {
  const m = /^\/api\/attachments\/([a-zA-Z0-9_-]+)$/.exec(url);
  return m ? { attachmentId: m[1] } : {};
}

export function blockNoteToBlocks(doc: NotionBlock[]): WorkspaceBlockInput[] {
  const out: WorkspaceBlockInput[] = [];
  const walk = (list: NotionBlock[], parentId: string | null) => {
    for (const bn of list) {
      const conv = fromBn(bn);
      out.push({ id: bn.id, parentBlockId: parentId, ...conv });
      if (bn.children && bn.children.length > 0) walk(bn.children as NotionBlock[], bn.id);
    }
  };
  walk(doc, null);
  return out;
}

/** BlockNote caches immutable blocks by ProseMirror node. Reuse unchanged conversions per editor. */
export function createDocumentSnapshot() {
  const cache = new WeakMap<NotionBlock, { parentId: string | null; block: WorkspaceBlockInput; encoded: string }>();
  let previous: { blocks: WorkspaceBlockInput[]; fingerprint: string } | undefined;
  let previousEncoded: string[] = [];
  return (doc: NotionBlock[]) => {
    const blocks: WorkspaceBlockInput[] = [];
    const encoded: string[] = [];
    const walk = (list: NotionBlock[], parentId: string | null) => {
      for (const bn of list) {
        let hit = cache.get(bn);
        if (!hit || hit.parentId !== parentId) {
          const block = { id: bn.id, parentBlockId: parentId, ...fromBn(bn) };
          hit = { parentId, block, encoded: JSON.stringify([block.id, parentId, block.type, block.content, block.props]) };
          cache.set(bn, hit);
        }
        blocks.push(hit.block);
        encoded.push(hit.encoded);
        if (bn.children?.length) walk(bn.children as NotionBlock[], bn.id);
      }
    };
    walk(doc, null);
    if (previous && blocks.length === previous.blocks.length && blocks.every((block, i) => block === previous!.blocks[i])) return previous;
    if (previous && encoded.length === previousEncoded.length && encoded.every((value, i) => value === previousEncoded[i])) return previous;
    previousEncoded = encoded;
    // Whole-document encoding is optional; ordinary keystrokes only compare snapshot identity.
    let fingerprint: string | undefined;
    previous = { blocks, get fingerprint() { return fingerprint ??= '[' + encoded.join(',') + ']'; } };
    return previous;
  };
}

/** Stable fingerprint used to skip no-op saves (e.g. selection-only changes). */
export function fingerprintBlocks(blocks: Pick<Block, 'id' | 'parentBlockId' | 'type' | 'content' | 'props'>[]): string {
  return JSON.stringify(blocks.map((b) => [b.id, b.parentBlockId, b.type, b.content, b.props]));
}
