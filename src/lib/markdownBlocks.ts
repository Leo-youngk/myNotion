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
  let fenceLen = 0;
  let inDisplayMath = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inDisplayMath) {
      const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        const marker = fence[1];
        const rest = fence[2];
        const ch = marker[0];
        if (fenceChar === null) {
          if (ch === '~' || !rest.includes('`')) {
            fenceChar = ch;
            fenceLen = marker.length;
          }
        } else if (ch === fenceChar && marker.length >= fenceLen && rest.trim() === '') {
          fenceChar = null;
          fenceLen = 0;
        }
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
