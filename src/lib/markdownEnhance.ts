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
  let tail = inlineStartLine > 0 ? lines.slice(inlineStartLine).join('\n') : text;
  if (!tail) return text;

  let openCodeTicks = 0;
  let boldOpen = false;
  let boldStart = -1;
  let singlesInBold = 0;
  let singleStars = 0;
  let lastSingleStar = -1;
  let strikeOpen = false;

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

    if (ch === '*' && tail[i + 1] === '*') {
      boldOpen = !boldOpen;
      if (boldOpen) { boldStart = i; singlesInBold = 0; }
      i += 1;
      continue;
    }
    if (ch === '*') {
      singleStars += 1;
      lastSingleStar = i;
      if (boldOpen) singlesInBold += 1;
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
  } else {
    // Hold/clean incomplete trailing workspace mention `[[pageId|Tit` or `[[pageId` so raw IDs never flash.
    const trailingMention = tail.match(/\[\[([a-zA-Z0-9_-]*)(?:\|([^\]\n]*))?$/);
    if (trailingMention && trailingMention.index !== undefined) {
      const label = trailingMention[2];
      tail = tail.slice(0, trailingMention.index) + (label ? label : '');
    }

    // Stabilize incomplete trailing markdown link `[label](https://...` (unclosed paren) so half-typed URLs never flash raw brackets.
    const trailingLink = tail.match(/(!?)\[([^\]\n]+)\]\(([^)\n]*)$/);
    if (trailingLink && trailingLink.index !== undefined) {
      const isImage = trailingLink[1] === '!';
      const label = trailingLink[2];
      tail = tail.slice(0, trailingLink.index) + (isImage ? '' : label);
    }

    // Hold a partial trailing GFM table separator line (e.g. `| col1 | col2 |\n| ---`) until the line completes.
    const tailLines = tail.split('\n');
    if (tailLines.length >= 2) {
      const lastLine = tailLines[tailLines.length - 1];
      const prevLine = tailLines[tailLines.length - 2];
      const prevPipes = (prevLine.match(/\|/g) || []).length;
      const lastPipes = (lastLine.match(/\|/g) || []).length;
      if (/^\s*\|.*\|/.test(prevLine) && /^\s*\|[\s|:-]*$/.test(lastLine) && (!/\|\s*$/.test(lastLine) || lastPipes < prevPipes)) {
        tailLines.pop();
        tail = tailLines.join('\n');
      }
    }

    if (strikeOpen && !/~~\s*$/.test(tail)) tail += '~~';
    if (boldOpen) {
      if (boldStart + 2 === tail.length) tail = tail.slice(0, boldStart); // An opener without text waits for its content.
      else if (lastSingleStar === tail.length - 1 && singlesInBold === 1) tail += '*'; // Half of the closing ** has arrived.
      else if (!/\*\*\s*$/.test(tail)) tail += '**';
    } else if (singleStars % 2 === 1 && lastSingleStar === tail.length - 1) {
      tail = tail.slice(0, -1); // Hold a lone opening * until the next token, without changing the stored reply.
    }
  }

  return head + tail;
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
