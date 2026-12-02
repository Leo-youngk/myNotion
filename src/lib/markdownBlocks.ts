/**
 * Splits markdown into top-level chunks at blank lines, never inside fenced code blocks
 * or multi-line $$ display math blocks. While a reply streams, every chunk except the last
 * is final, so a memoized renderer only re-parses the tail instead of the whole reply.
 */
export function splitMarkdownBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: string | null = null;
  let inDisplayMath = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDisplayMath) {
      const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        const ch = fence[1][0];
        if (fenceChar === null) fenceChar = ch;
        else if (ch === fenceChar) fenceChar = null;
      }
    }
    if (fenceChar === null && trimmed === '$$') {
      inDisplayMath = !inDisplayMath;
    }
    if (fenceChar === null && !inDisplayMath && trimmed === '') {
      if (current.length > 0) {
        blocks.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return blocks;
}
