import type {
  Block,
  BlockOperation,
  BlockType,
  ChatThread,
  ImportPreviewItem,
  Page,
} from '../types/workspace';

// Simplified <-> Traditional common mapping for Chinese search normalization
const TRAD_TO_SIMP: Record<string, string> = {
  書: '书', 讀: '读', 記: '记', 筆: '笔', 學: '学', 習: '习', 計: '计', 劃: '划',
  實: '实', 驗: '验', 財: '财', 運: '运', 營: '营', 觀: '观', 點: '点', 講: '讲',
  解: '解', 總: '总', 結: '结', 創: '创', 時: '时', 間: '间', 問: '问', 題: '题',
  頁: '页', 面: '面', 話: '话', 歷: '历', 語: '语', 設: '设', 置: '置', 刪: '删',
  還: '还', 復: '复', 傳: '传', 導: '导', 搜: '搜', 檢: '检', 聯: '联', 網: '网',
  訪: '访', 談: '谈', 播: '播', 誌: '志', 專: '专', 業: '业', 構: '构', 體: '体',
  係: '系', 統: '统', 資: '资', 訊: '讯', 檔: '档', 案: '案', 夾: '夹', 編: '编',
  輯: '辑', 排: '排', 版: '版', 選: '选', 區: '区', 塊: '块', 表: '表', 格: '格',
  圖: '图', 標: '标', 鏈: '链', 接: '接', 節: '节', 進: '进', 數: '数', 據: '据',
  庫: '库', 模: '模', 型: '型', 協: '协', 議: '议', 萬: '万', 週: '周', 歲: '岁',
  與: '与', 為: '为', 關: '关', 於: '于', 這: '这', 個: '个', 們: '们', 麼: '么',
  對: '对', 應: '应', 無: '无', 產: '产', 經: '经', 濟: '济', 場: '场', 週期: '周期',
  思: '思', 維: '维', 術: '术', 義: '义', 寫: '写', 閱: '阅', 藏: '藏', 隱: '隐',
  折: '折', 疊: '叠', 提: '提', 示: '示', 碼: '码', 附: '附', 件: '件', 轉: '转',
};

export function normalizeSearchText(input: string): string {
  let out = '';
  for (const ch of input) {
    // Only normalize full-width ASCII letters/digits (1-to-1), never expand single chars like '…' into '...'
    const code = ch.charCodeAt(0);
    let mapped = ch;
    if (code >= 0xff01 && code <= 0xff5e) {
      mapped = String.fromCharCode(code - 0xfee0);
    }
    mapped = mapped.toLowerCase();
    out += TRAD_TO_SIMP[mapped] ?? mapped;
  }
  return out;
}

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[\[[a-zA-Z0-9_-]+\|([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\((?:[^)\s]+)\)/g, '$1')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/(^|[^*\\])\*([^*\s][^*]*?)\*/g, '$1$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\\([\\*~`[\]_])/g, '$1');
}

export function extractSnippet(text: string, query: string, radius = 26): string {
  const clean = stripInlineMarkdown(text);
  const normText = normalizeSearchText(clean);
  const normQuery = normalizeSearchText(query).trim();
  if (!normQuery) return clean.slice(0, radius * 2);
  const idx = normText.indexOf(normQuery);
  if (idx === -1) return clean.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(clean.length, idx + normQuery.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

export function splitHighlightSegments(text: string, query: string): { text: string; match: boolean }[] {
  const trimmed = query.trim();
  if (!trimmed) return [{ text, match: false }];
  const normText = normalizeSearchText(text);
  const normQuery = normalizeSearchText(trimmed);
  if (!normQuery) return [{ text, match: false }];

  const segments: { text: string; match: boolean }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = normText.indexOf(normQuery, cursor);
    if (idx === -1) {
      segments.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      segments.push({ text: text.slice(cursor, idx), match: false });
    }
    segments.push({ text: text.slice(idx, idx + normQuery.length), match: true });
    cursor = idx + normQuery.length;
  }
  return segments;
}

/**
 * Checks whether setting `newParentId` on `pageId` would introduce a parent-child cycle.
 */
export function wouldCreateCycle(
  pages: Pick<Page, 'id' | 'parentId'>[],
  pageId: string,
  newParentId: string | null
): boolean {
  if (!newParentId) return false;
  if (newParentId === pageId) return true;
  const byId = new Map(pages.map((p) => [p.id, p]));
  const visited = new Set<string>([pageId]);
  let curr: string | null = newParentId;
  while (curr) {
    if (visited.has(curr)) return true;
    visited.add(curr);
    const parent = byId.get(curr);
    curr = parent ? parent.parentId : null;
  }
  return false;
}

export function getPageAncestors(
  pages: Page[],
  pageId: string
): Page[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const ancestors: Page[] = [];
  const visited = new Set<string>([pageId]);
  let curr = byId.get(pageId)?.parentId ?? null;
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const page = byId.get(curr);
    if (!page) break;
    ancestors.unshift(page);
    curr = page.parentId;
  }
  return ancestors;
}

/**
 * Copies a block list for a new page: every block gets a fresh id and nested blocks keep pointing
 * at their (renamed) parents. Used when a conflicting draft is saved as a separate page.
 */
export function cloneBlocksWithFreshIds<
  T extends { id?: string; parentBlockId?: string | null }
>(blocks: T[], generateId: () => string): (T & { id: string; parentBlockId: string | null })[] {
  const idMap = new Map<string, string>();
  for (const b of blocks) {
    if (b.id) idMap.set(b.id, generateId());
  }
  return blocks.map((b) => ({
    ...b,
    id: (b.id && idMap.get(b.id)) || generateId(),
    parentBlockId: b.parentBlockId ? idMap.get(b.parentBlockId) ?? null : null,
  }));
}

export function applyBlockOperations(
  existingBlocks: Block[],
  pageId: string,
  operations: BlockOperation[],
  nowIso: string,
  generateId: () => string
): Block[] {
  let list = existingBlocks
    .slice()
    .sort((a, b) => a.orderKey - b.orderKey)
    .map((b) => ({ ...b, props: { ...b.props } }));

  for (const op of operations) {
    if (op.type === 'replace_all') {
      const priorById = new Map(list.map((b) => [b.id, b]));
      list = op.blocks.map((b, idx) => {
        const id = b.id || generateId();
        const parentBlockId = b.parentBlockId ?? null;
        const orderKey = (idx + 1) * 1000;
        const content = b.content ?? '';
        const props = b.props ? { ...b.props } : {};
        const prev = priorById.get(id);
        const unchanged =
          prev &&
          prev.parentBlockId === parentBlockId &&
          prev.orderKey === orderKey &&
          prev.type === b.type &&
          prev.content === content &&
          JSON.stringify(prev.props) === JSON.stringify(props);
        return {
          id,
          pageId,
          parentBlockId,
          orderKey,
          type: b.type,
          content,
          props,
          updatedAt: unchanged ? prev.updatedAt : nowIso,
        };
      });
    } else if (op.type === 'insert') {
      const newBlock: Block = {
        id: op.block.id || generateId(),
        pageId,
        parentBlockId: op.block.parentBlockId ?? null,
        orderKey: 0,
        type: op.block.type,
        content: op.block.content ?? '',
        props: op.block.props ? { ...op.block.props } : {},
        updatedAt: nowIso,
      };
      if (op.afterBlockId === null) {
        list.unshift(newBlock);
      } else if (op.afterBlockId) {
        const idx = list.findIndex((b) => b.id === op.afterBlockId);
        if (idx >= 0) {
          list.splice(idx + 1, 0, newBlock);
        } else {
          list.push(newBlock);
        }
      } else {
        list.push(newBlock);
      }
    } else if (op.type === 'update') {
      const target = list.find((b) => b.id === op.blockId);
      if (target) {
        if (op.content !== undefined) target.content = op.content;
        if (op.blockType !== undefined) target.type = op.blockType;
        if (op.parentBlockId !== undefined) target.parentBlockId = op.parentBlockId;
        if (op.props !== undefined) target.props = op.replaceProps ? { ...op.props } : { ...target.props, ...op.props };
        target.updatedAt = nowIso;
      }
    } else if (op.type === 'delete') {
      const removed = new Set([op.blockId]);
      let previousSize = 0;
      while (previousSize !== removed.size) {
        previousSize = removed.size;
        for (const block of list) if (block.parentBlockId && removed.has(block.parentBlockId)) removed.add(block.id);
      }
      list = list.filter((b) => !removed.has(b.id));
    } else if (op.type === 'reorder') {
      const map = new Map(list.map((b) => [b.id, b]));
      const reordered: Block[] = [];
      for (const id of op.blockIds) {
        const item = map.get(id);
        if (item) {
          reordered.push(item);
          map.delete(id);
        }
      }
      for (const remaining of map.values()) {
        reordered.push(remaining);
      }
      list = reordered;
    }
  }

  return list.map((b, idx) => ({
    ...b,
    orderKey: (idx + 1) * 1000,
  }));
}

export interface ThreadDateGroup {
  key: string;
  label: string;
  threads: ChatThread[];
}

const CN_MONTHS = [
  '一月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '十一月', '十二月',
];

export function groupThreadsByDate(
  threads: ChatThread[],
  now: Date = new Date()
): ThreadDateGroup[] {
  const pinned = threads.filter((t) => t.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const unpinned = threads.filter((t) => !t.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfYesterday = startOfToday - dayMs;
  const startOfThisWeek = startOfToday - ((now.getDay() + 6) % 7) * dayMs;
  const startOfLastWeek = startOfThisWeek - 7 * dayMs;

  const groups: ThreadDateGroup[] = [];
  if (pinned.length > 0) {
    groups.push({ key: 'pinned', label: '置顶', threads: pinned });
  }

  const bucketMap = new Map<string, ThreadDateGroup>();
  const ensureBucket = (key: string, label: string): ThreadDateGroup => {
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = { key, label, threads: [] };
      bucketMap.set(key, bucket);
      groups.push(bucket);
    }
    return bucket;
  };

  for (const thread of unpinned) {
    const dt = new Date(thread.updatedAt);
    const ts = dt.getTime();
    if (ts >= startOfToday) {
      ensureBucket('today', '今天').threads.push(thread);
    } else if (ts >= startOfYesterday) {
      ensureBucket('yesterday', '昨天').threads.push(thread);
    } else if (ts >= startOfThisWeek) {
      ensureBucket('this_week', '本周').threads.push(thread);
    } else if (ts >= startOfLastWeek) {
      ensureBucket('last_week', '上周').threads.push(thread);
    } else {
      const year = dt.getFullYear();
      const month = dt.getMonth();
      const key = `${year}-${String(month + 1).padStart(2, '0')}`;
      const label = `${CN_MONTHS[month]} ${year}`;
      ensureBucket(key, label).threads.push(thread);
    }
  }

  return groups;
}

export function extractBlockPlainText(block: Block): string {
  const parts: string[] = [];
  if (block.content) parts.push(block.content);
  if (block.props.details) parts.push(block.props.details);
  if (block.props.caption) parts.push(block.props.caption);
  if (block.props.fileName) parts.push(block.props.fileName);
  if (block.props.rows) {
    for (const row of block.props.rows) {
      parts.push(row.join(' '));
    }
  }
  return parts.join(' ').trim();
}

export function extractBacklinkIds(blocks: Block[]): string[] {
  const ids = new Set<string>();
  const linkRegex = /\[\[([a-zA-Z0-9_-]+)(?:\|[^\]]+)?\]\]/g;
  const scan = (text: string) => {
    linkRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = linkRegex.exec(text)) !== null) {
      ids.add(m[1]);
    }
  };
  for (const b of blocks) {
    if (b.type === 'subpage' && b.props.targetPageId) {
      ids.add(b.props.targetPageId);
    }
    if (b.content) scan(b.content);
    if (b.props.rows) {
      for (const row of b.props.rows) {
        for (const cell of row) scan(cell);
      }
    }
  }
  return Array.from(ids);
}

type ParsedMarkdownBlock = Omit<Block, 'pageId' | 'orderKey' | 'updatedAt'>;

export interface ParseMarkdownOptions {
  /** Use a leading "# " heading as the page title (imports). Turn off when expanding one block's content. */
  extractTitle?: boolean;
}

const CALLOUT_ALERT_ICONS: Record<string, string> = { NOTE: 'ℹ️', TIP: '💡', IMPORTANT: '❗', WARNING: '⚠️', CAUTION: '🚫' };
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s+([\s\S]*)$/u;

function markdownIndent(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else if (ch === '\u3000') width += 2;
    else break;
  }
  return width;
}

/**
 * Parses Markdown into structured Notion blocks, stripping unsafe raw HTML/scripts.
 * Nesting-aware: indented list items / todos / paragraphs become children of the item above them,
 * `<details><summary>` becomes a toggle with child blocks, `> 💡 …` and `> [!NOTE]` become callouts,
 * and `####`+ headings map to heading_3.
 */
export function parseMarkdownToBlocks(
  markdown: string,
  generateId: () => string,
  options: ParseMarkdownOptions = {}
): { title: string; blocks: ParsedMarkdownBlock[]; warnings: string[] } {
  const warnings: string[] = [];
  const sanitized = markdown
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/\r\n?/g, '\n');

  const extractTitle = options.extractTitle !== false;
  let title = '';
  const blocks: ParsedMarkdownBlock[] = [];

  const parseLines = (lines: string[], baseParent: string | null, depth: number) => {
    // Open containers (list items / toggles) that indented lines below them nest under.
    const stack: { indent: number; id: string }[] = [];
    let baseIndent = -1;
    const parentFor = (indent: number): string | null => {
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      return stack.length ? stack[stack.length - 1].id : baseParent;
    };
    const add = (indent: number, type: BlockType, content: string, props: ParsedMarkdownBlock['props'] = {}, container = false) => {
      const id = generateId();
      blocks.push({ id, parentBlockId: parentFor(indent), type, content, props });
      if (container) stack.push({ indent, id });
      return id;
    };

    let i = 0;
    while (i < lines.length) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed) {
        i++;
        continue;
      }
      if (baseIndent < 0) baseIndent = markdownIndent(raw);
      const indent = Math.max(0, markdownIndent(raw) - baseIndent);

      // Fenced code block
      const fence = /^(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(trimmed);
      if (fence) {
        const marker = fence[1][0].repeat(fence[1].length);
        const rawIndent = markdownIndent(raw);
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(marker)) {
          const line = lines[i];
          codeLines.push(rawIndent ? line.replace(new RegExp('^[ \\t]{0,' + rawIndent + '}'), '') : line);
          i++;
        }
        i++; // closing fence
        add(indent, 'code', codeLines.join('\n'), { language: fence[2] || 'text' });
        continue;
      }

      // <details><summary>标题</summary> … </details>  -> toggle with nested blocks
      if (/^<details\b/i.test(trimmed) && depth < 8) {
        let buffer = trimmed;
        let j = i;
        while (!/<\/summary>/i.test(buffer) && j + 1 < lines.length && j - i < 20) {
          j++;
          buffer += '\n' + lines[j].trim();
        }
        const summary = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(buffer);
        const rest = summary ? buffer.slice(summary.index + summary[0].length) : buffer.replace(/^<details[^>]*>/i, '');
        const inner: string[] = [];
        let open = 1;
        const consume = (text: string): boolean => {
          // Returns true once the matching </details> is reached; text before it is kept.
          let cursor = 0;
          const tag = /<(\/?)details\b[^>]*>/gi;
          let match: RegExpExecArray | null;
          while ((match = tag.exec(text)) !== null) {
            open += match[1] ? -1 : 1;
            if (open === 0) {
              const before = text.slice(cursor, match.index);
              if (before.trim()) inner.push(before);
              return true;
            }
          }
          inner.push(text);
          return false;
        };
        let closed = consume(rest);
        while (!closed && j + 1 < lines.length) {
          j++;
          closed = consume(lines[j]);
        }
        const summaryText = (summary ? summary[1] : '').replace(/<[^>]+>/g, '').trim();
        const toggleId = add(indent, 'toggle', summaryText);
        parseLines(inner.join('\n').split('\n'), toggleId, depth + 1);
        i = j + 1;
        continue;
      }

      // Markdown table
      if (trimmed.startsWith('|') && trimmed.endsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
        const rows: string[][] = [];
        const parseRow = (rowLine: string) =>
          rowLine
            .trim()
            .slice(1, -1)
            .split(/(?<!\\)\|/)
            .map((c) => c.trim().replace(/\\\|/g, '|'));
        rows.push(parseRow(lines[i]));
        i += 2; // skip separator row
        while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        add(indent, 'table', '', { rows });
        continue;
      }

      // Headings (#### and deeper map to heading_3)
      const heading = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(trimmed);
      if (heading) {
        const level = heading[1].length;
        const text = heading[2].trim();
        if (level === 1 && extractTitle && !title && blocks.length === 0) title = text;
        else add(indent, level === 1 ? 'heading_1' : level === 2 ? 'heading_2' : 'heading_3', text);
        i++;
        continue;
      }

      // Divider
      if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) {
        add(indent, 'divider', '');
        i++;
        continue;
      }

      // Todo
      const todo = /^[-*+]\s+\[([ xX])\](?:\s+(.*))?$/.exec(trimmed);
      if (todo) {
        add(indent, 'todo', (todo[2] || '').trim(), { checked: todo[1].toLowerCase() === 'x' }, true);
        i++;
        continue;
      }

      // Bullet list
      const bullet = /^[-*+•]\s+(.*)$/.exec(trimmed);
      if (bullet) {
        add(indent, 'bullet_list', bullet[1].trim(), {}, true);
        i++;
        continue;
      }

      // Numbered list (1. / 1) / 1、)
      const numbered = /^\d{1,3}(?:[.)]\s+|、\s*)(.*)$/.exec(trimmed);
      if (numbered) {
        add(indent, 'numbered_list', numbered[1].trim(), {}, true);
        i++;
        continue;
      }

      // Toggle shorthand: "▸ 标题" with indented children below
      const toggle = /^[▸▶►]\s*(.+)$/.exec(trimmed);
      if (toggle) {
        add(indent, 'toggle', toggle[1].trim(), {}, true);
        i++;
        continue;
      }

      // Quote / callout (consecutive "> " lines form one block)
      if (trimmed.startsWith('>')) {
        const quoted: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          quoted.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        while (quoted.length && !quoted[quoted.length - 1].trim()) quoted.pop();
        const first = quoted[0] ?? '';
        const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(first.trim());
        if (alert) {
          const text = [alert[2], ...quoted.slice(1)].filter((line, idx) => idx > 0 || line.trim()).join('\n').trim();
          add(indent, 'callout', text, { icon: CALLOUT_ALERT_ICONS[alert[1].toUpperCase()] || '💡' });
          continue;
        }
        const emoji = LEADING_EMOJI.exec(first.trim());
        if (emoji) {
          add(indent, 'callout', [emoji[2], ...quoted.slice(1)].join('\n').trim(), { icon: emoji[1] });
          continue;
        }
        add(indent, 'quote', quoted.join('\n').trim());
        continue;
      }

      // Default paragraph (indented paragraphs nest under the list item above)
      add(indent, 'paragraph', trimmed);
      i++;
    }
  };

  parseLines(sanitized.split('\n'), null, 0);

  if (/<(table|div|span|section)/i.test(markdown)) {
    warnings.push('已清理原始 HTML 标签并转换为安全文本块');
  }

  return { title: title || '导入页面', blocks, warnings };
}

const LIST_BLOCK_TYPES = new Set<BlockType>(['bullet_list', 'numbered_list', 'todo']);

function escapeTableCell(cell: string): string {
  return String(cell ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function blocksToMarkdown(title: string, blocks: Block[]): string {
  const lines: string[] = [`# ${title}`, ''];
  const sorted = blocks.slice().sort((a, b2) => a.orderKey - b2.orderKey);
  const byId = new Map(sorted.map((b) => [b.id, b]));
  const numCounters = new Map<string, number>();

  const listDepthOf = (b: Block): number => {
    let depth = 0;
    let cur = b.parentBlockId;
    const seen = new Set<string>([b.id]);
    while (cur && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      const parent = byId.get(cur)!;
      if (LIST_BLOCK_TYPES.has(parent.type)) depth += 1;
      cur = parent.parentBlockId;
    }
    return depth;
  };

  for (const b of sorted) {
    const scopeKey = b.parentBlockId || '__root__';
    if (b.type !== 'numbered_list') numCounters.delete(scopeKey);
    const chunkStart = lines.length;
    switch (b.type) {
      case 'heading_1':
        lines.push(`# ${b.content}`, '');
        break;
      case 'heading_2':
        lines.push(`## ${b.content}`, '');
        break;
      case 'heading_3':
        lines.push(`### ${b.content}`, '');
        break;
      case 'bullet_list':
        lines.push(`- ${b.content}`);
        break;
      case 'numbered_list': {
        const nextNum = (numCounters.get(scopeKey) ?? 0) + 1;
        numCounters.set(scopeKey, nextNum);
        lines.push(`${nextNum}. ${b.content}`);
        break;
      }
      case 'todo':
        lines.push(`- [${b.props.checked ? 'x' : ' '}] ${b.content}`);
        break;
      case 'toggle':
        lines.push(`<details><summary>${b.content}</summary>\n\n${b.props.details || ''}\n</details>`, '');
        break;
      case 'quote':
        lines.push(`> ${b.content}`, '');
        break;
      case 'callout':
        lines.push(`> ${b.props.icon || '💡'} ${b.content}`, '');
        break;
      case 'code':
        lines.push(`\`\`\`${b.props.language || ''}`, b.content, '```', '');
        break;
      case 'table': {
        const rows = b.props.rows || [];
        if (rows.length > 0) {
          lines.push(`| ${rows[0].map(escapeTableCell).join(' | ')} |`);
          lines.push(`| ${rows[0].map(() => '---').join(' | ')} |`);
          for (let r = 1; r < rows.length; r++) {
            lines.push(`| ${rows[r].map(escapeTableCell).join(' | ')} |`);
          }
          lines.push('');
        }
        break;
      }
      case 'divider':
        lines.push('---', '');
        break;
      case 'image':
        lines.push(`![${b.props.caption || 'image'}](${b.props.url || ''})`, '');
        break;
      case 'attachment':
        lines.push(`[📎 ${b.props.fileName || '附件'}](${b.props.url || ''})`, '');
        break;
      case 'subpage':
        lines.push(`- 📄 ${b.content}`, '');
        break;
      default:
        lines.push(b.content, '');
        break;
    }
    const depth = listDepthOf(b);
    if (depth > 0) {
      const pad = '  '.repeat(depth);
      for (let i = chunkStart; i < lines.length; i++) {
        if (lines[i]) lines[i] = pad + lines[i].replace(/\n/g, `\n${pad}`);
      }
    }
  }
  return lines.join('\n').trim() + '\n';
}

export function buildImportPreview(
  files: { name: string; content: string }[],
  generateId: () => string
): ImportPreviewItem[] {
  return files.map((file) => {
    const fallbackTitle = file.name.replace(/\.(md|markdown|txt|html)$/i, '');
    const parsed = parseMarkdownToBlocks(file.content, generateId);
    const title = parsed.title === '导入页面' && fallbackTitle ? fallbackTitle : parsed.title;
    return {
      tempId: generateId(),
      title,
      icon: '📄',
      blockCount: parsed.blocks.length,
      parentTempId: null,
      blocks: parsed.blocks,
      warnings: parsed.warnings,
    };
  });
}

function isBlockedIpv4(a: number, b: number): boolean {
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Validates external LLM provider URLs against SSRF (blocks private, loopback, link-local, metadata,
 * IPv4-mapped IPv6, trailing-dot FQDNs, .localhost subdomains, and credentialed URLs).
 */
export function validateSafeExternalUrl(rawUrl: string): { ok: boolean; reason?: string; normalized?: string } {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, reason: '仅支持 http/https 协议' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: 'URL 不能包含内嵌凭据' };
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '::' ||
      host === '[::]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal'
    ) {
      return { ok: false, reason: '禁止访问本地或内网地址' };
    }
    // IPv4 private/loopback/link-local/CGNAT ranges
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      if (isBlockedIpv4(Number(ipv4[1]), Number(ipv4[2]))) {
        return { ok: false, reason: '禁止访问私有网段或云元数据 IP' };
      }
    }
    // Bracketed IPv6: loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:...)
    if (host.startsWith('[') && host.endsWith(']')) {
      const inner = host.slice(1, -1);
      if (
        inner === '::' ||
        inner === '::1' ||
        inner.startsWith('fc') ||
        inner.startsWith('fd') ||
        /^fe[89ab][0-9a-f]:/i.test(inner)
      ) {
        return { ok: false, reason: '禁止访问 IPv6 内网地址' };
      }
      const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(inner);
      if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const a = (hi >> 8) & 0xff;
        const b = hi & 0xff;
        if (isBlockedIpv4(a, b)) {
          return { ok: false, reason: '禁止访问映射的私有或本地 IPv4 地址' };
        }
      }
      const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(inner);
      if (mappedDotted && isBlockedIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]))) {
        return { ok: false, reason: '禁止访问映射的私有或本地 IPv4 地址' };
      }
    }
    return { ok: true, normalized: parsed.toString().replace(/\/$/, '') };
  } catch {
    return { ok: false, reason: 'URL 格式无效' };
  }
}

export function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) || trimmed.startsWith('#')) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isValidBlockType(t: string): t is BlockType {
  return [
    'paragraph', 'heading_1', 'heading_2', 'heading_3',
    'bullet_list', 'numbered_list', 'todo', 'toggle',
    'quote', 'callout', 'table', 'code',
    'image', 'attachment', 'subpage', 'divider',
  ].includes(t);
}
