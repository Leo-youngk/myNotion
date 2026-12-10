/**
 * Pure Markdown enhancement utilities inspired by Streamdown / Cherry Studio / LobeChat:
 * - Streaming syntax stabilizer (prevents flickering on unclosed fences, inline code, bold, strike, math)
 * - GitHub/Notion Callout parser ([!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
 * - Clean code language label formatting & table TSV serialization
 */

export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export interface CalloutMeta {
  kind: CalloutKind;
  title: string;
  bodyFirstLine: string;
}

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: '说明',
  tip: '技巧',
  important: '重要',
  warning: '注意',
  caution: '警告',
};

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/i;

export function parseCalloutHeader(rawText: string): CalloutMeta | null {
  const trimmed = rawText.trimStart();
  const match = CALLOUT_HEADER_RE.exec(trimmed);
  if (!match) return null;
  const kind = match[1].toLowerCase() as CalloutKind;
  const customTitle = (match[2] || '').trim();
  const rest = match[3] || '';
  return {
    kind,
    title: customTitle || CALLOUT_LABELS[kind],
    bodyFirstLine: rest,
  };
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  py: 'Python',
  python: 'Python',
  sh: 'Shell',
  bash: 'Bash',
  zsh: 'Shell',
  shell: 'Shell',
  sql: 'SQL',
  json: 'JSON',
  jsonc: 'JSONC',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  css: 'CSS',
  scss: 'SCSS',
  html: 'HTML',
  xml: 'XML',
  md: 'Markdown',
  markdown: 'Markdown',
  go: 'Go',
  golang: 'Go',
  rs: 'Rust',
  rust: 'Rust',
  swift: 'Swift',
  kotlin: 'Kotlin',
  kt: 'Kotlin',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  'c++': 'C++',
  csharp: 'C#',
  cs: 'C#',
  rb: 'Ruby',
  ruby: 'Ruby',
  php: 'PHP',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  graphql: 'GraphQL',
  diff: 'Diff',
  plaintext: '纯文本',
  text: '纯文本',
  txt: '纯文本',
  mermaid: 'Mermaid',
};

export function formatCodeLanguage(raw?: string | null): string {
  if (!raw) return '代码';
  const cleaned = raw.replace(/^language-/i, '').trim().toLowerCase();
  if (!cleaned) return '代码';
  return LANGUAGE_LABELS[cleaned] || cleaned.toUpperCase();
}

export function tableRowsToTsv(rows: string[][]): string {
  return rows
    .map((cells) =>
      cells
        .map((cell) => cell.replace(/\r?\n+/g, ' ').replace(/\t/g, ' ').trim())
        .join('\t')
    )
    .join('\n');
}

/**
 * Stabilizes incomplete Markdown while AI tokens are streaming so partial bold (**),
 * strikethrough (~~), inline code (`), fenced code blocks (```), and display math ($$)
 * render smoothly instead of flashing raw markers and re-layouting wildly.
 */
export function stabilizeStreamingMarkdown(text: string): string {
  if (!text) return text;

  const lines = text.split('\n');
  let openFence: string | null = null;
  let openDisplayMath = false;
  let mathBodyLines = 0;
  let inlineStartLine = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!openDisplayMath) {
      const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const rest = fenceMatch[2];
        if (!openFence) {
          if (marker[0] === '~' || !rest.includes('`')) {
            openFence = marker;
          }
        } else if (marker[0] === openFence[0] && marker.length >= openFence.length && rest.trim() === '') {
          openFence = null;
          inlineStartLine = idx + 1;
        }
        continue;
      }
    }
    if (!openFence) {
      if (trimmed === '$$') {
        openDisplayMath = !openDisplayMath;
        mathBodyLines = 0;
        if (!openDisplayMath) inlineStartLine = idx + 1;
        continue;
      }
      if (openDisplayMath && trimmed.length > 0) {
        mathBodyLines += 1;
      }
    }
  }

  // 1. Inside an unclosed fenced code block: close cleanly so syntax highlighting activates immediately.
  if (openFence) {
    const suffix = text.endsWith('\n') ? openFence : `\n${openFence}`;
    return text + suffix;
  }

  // 2. Inside an unclosed $$ display math block: close if body has content, otherwise leave alone.
  if (openDisplayMath) {
    if (mathBodyLines === 0) return text;
    const suffix = text.endsWith('\n') ? '$$' : '\n$$';
    return text + suffix;
  }

  // 3. Stabilize inline markers across the active non-fenced tail (supports multi-backtick spans and soft line breaks).
  const head = inlineStartLine > 0 ? lines.slice(0, inlineStartLine).join('\n') + '\n' : '';
  const tail = inlineStartLine > 0 ? lines.slice(inlineStartLine).join('\n') : text;
  if (!tail) return text;
  return head + stabilizeInlineTail(tail);
}

/**
 * A half-received link shows only its text (no raw "](" and no tappable truncated URL); a half image is hidden.
 * A half-received workspace mention (`[[pageId|Tit`) shows only its label so raw IDs never flash, and a table
 * separator row that is still arriving (`| --- |` shorter than its header) is held until the row completes.
 */
function repairHalfLink(tail: string): string {
  let out = tail.replace(/!\[[^\]\n]*\]\([^)\s]*$/, '').replace(/\[([^\]\n]+)\]\([^)\s]*$/, '$1');
  out = out.replace(/\[\[[a-zA-Z0-9_-]*(?:\|([^\]\n]*))?$/, (_, label: string | undefined) => label ?? '');
  const lines = out.split('\n');
  if (lines.length >= 2) {
    const last = lines[lines.length - 1];
    const header = lines[lines.length - 2];
    const pipes = (line: string) => (line.match(/\|/g) || []).length;
    if (/^\s*\|.*\|/.test(header) && /^\s*\|[\s|:-]*$/.test(last) && (!/\|\s*$/.test(last) || pipes(last) < pipes(header))) {
      lines.pop();
      out = lines.join('\n');
    }
  }
  return out;
}

/**
 * Closes the inline markers the model has not finished yet, without ever inventing a marker that
 * could not have opened:
 * - `**` / `*` / `***` open only when left-flanking (followed by a non-space character), so a literal
 *   `a ** b` or a list bullet `* item` stays text. They close in reverse order of opening.
 * - A run of stars at the very end that cannot close anything is held back until the next token
 *   (`中*` shows `中`), except one `*` that completes a half-received closing `**`.
 * - `` ` `` spans (any backtick count) and `~~` are closed as before; escapes are respected.
 * The stored reply is never modified: this only shapes what the renderer sees.
 * Emphasis rules follow CommonMark flanking (CJK punctuation handled by remark-cjk-friendly at render time);
 * the "repair the unfinished tail" idea is the one used by Vercel `remend` (Apache-2.0).
 */
function stabilizeInlineTail(input: string): string {
  let tail = repairHalfLink(input);
  let openCodeTicks = 0;
  let strikeOpen = false;
  const open: (1 | 2)[] = []; // innermost last: 1 = `*`, 2 = `**`
  let heldRun: { start: number; length: number } | null = null;

  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (ch === '\\' && openCodeTicks === 0) {
      i += 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (tail[i + run] === '`') run++;
      if (openCodeTicks === 0) {
        openCodeTicks = run;
      } else if (run === openCodeTicks) {
        openCodeTicks = 0;
      }
      i += run - 1;
      continue;
    }
    if (openCodeTicks > 0) continue;

    if (ch === '$') {
      // Inline math ($…$ or $$…$$, as remark-math parses it) is opaque: `$x^*$` or `$f*g$` hold no emphasis.
      let run = 1;
      while (tail[i + run] === '$') run++;
      const delimiter = '$'.repeat(run);
      const close = tail.indexOf(delimiter, i + run);
      if (close < 0) break; // Formula still arriving: nothing after it can open or close emphasis yet.
      i = close + run - 1;
      continue;
    }

    if (ch === '*') {
      let end = i;
      while (tail[end] === '*') end++;
      const before = tail[i - 1];
      const after = tail[end];
      const canOpen = after !== undefined && !/\s/.test(after);
      const canClose = before !== undefined && !/\s/.test(before);
      let remaining = end - i;
      let unresolved = 0;
      while (remaining > 0) {
        const kind: 1 | 2 = remaining >= 2 ? 2 : 1;
        remaining -= kind;
        const at = open.lastIndexOf(kind);
        if (at >= 0 && canClose) open.splice(at, 1);
        else if (canOpen) open.push(kind);
        else unresolved += kind;
      }
      if (unresolved > 0 && end === tail.length) heldRun = { start: end - unresolved, length: unresolved };
      i = end - 1;
      continue;
    }
    if (ch === '~' && tail[i + 1] === '~') {
      strikeOpen = !strikeOpen;
      i += 1;
      continue;
    }
  }

  if (openCodeTicks > 0) {
    // Only auto-close if there is actual content after the opening backtick run
    if (!tail.endsWith('`')) tail += '`'.repeat(openCodeTicks);
    return tail;
  }

  let closers = '';
  if (strikeOpen && !/~~\s*$/.test(tail)) closers += '~~';
  if (heldRun) {
    const completesBold = heldRun.length === 1 && open[open.length - 1] === 2;
    if (completesBold) {
      tail += '*'; // Half of the closing ** has arrived.
      open.pop();
    } else {
      tail = tail.slice(0, heldRun.start) + tail.slice(heldRun.start + heldRun.length); // Wait for the next token.
    }
  }
  if (open.length === 0) return tail + closers;

  // Closing markers must touch text, so they go before trailing whitespace; an already-complete
  // trailing `**` / `*` pair is left alone.
  const trailing = /\s*$/.exec(tail)![0];
  const body = tail.slice(0, tail.length - trailing.length);
  let stars = '';
  for (let i = open.length - 1; i >= 0; i--) stars += open[i] === 2 ? '**' : '*';
  return body + stars + closers;
}
export type MarkdownPluginTier = 'plain' | 'math' | 'code' | 'full';

/**
 * Picks the minimal remark/rehype plugin tier needed for a Markdown block.
 * Since `rehypeHighlight` runs with `detect: false`, only fenced blocks (``` or ~~~)
 * ever trigger syntax highlighting, and only blocks containing `$` need math/KaTeX.
 */
export function selectMarkdownPluginTier(text: string): MarkdownPluginTier {
  const hasMath = text.includes('$');
  const hasCode = text.includes('```') || text.includes('~~~');
  if (hasMath && hasCode) return 'full';
  if (hasMath) return 'math';
  if (hasCode) return 'code';
  return 'plain';
}
