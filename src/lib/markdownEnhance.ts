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

  for (const line of lines) {
    const trimmed = line.trim();
    if (!openDisplayMath) {
      const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!openFence) {
          openFence = marker;
        } else if (marker[0] === openFence[0] && marker.length >= openFence.length) {
          openFence = null;
        }
        continue;
      }
    }
    if (!openFence) {
      if (trimmed === '$$') {
        openDisplayMath = !openDisplayMath;
        mathBodyLines = 0;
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

  // 3. Stabilize inline markers on the trailing line outside of inline code spans.
  const lastNewline = text.lastIndexOf('\n');
  const head = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
  let tail = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;

  // Count unescaped backticks on the trailing line
  let inCode = false;
  let boldOpen = false;
  let strikeOpen = false;

  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;

    if (ch === '*' && tail[i + 1] === '*') {
      boldOpen = !boldOpen;
      i += 1;
      continue;
    }
    if (ch === '~' && tail[i + 1] === '~') {
      strikeOpen = !strikeOpen;
      i += 1;
      continue;
    }
  }

  if (inCode) {
    // Only auto-close if there is actual content after the opening backtick
    if (!tail.endsWith('`')) tail += '`';
  } else {
    if (strikeOpen && !tail.endsWith('~~')) tail += '~~';
    if (boldOpen && !tail.endsWith('**')) tail += '**';
  }

  return head + tail;
}
