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
      const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ''));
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

/** Finalized paragraphs are immutable; subsequent updates only scan the unfinished tail. */
export class StreamingMarkdownBlocks {
  private source = '';
  private completed: string[] = [];
  private tail = '';

  update(text: string): string[] {
    if (!text.startsWith(this.source)) { this.source = ''; this.completed = []; this.tail = ''; }
    this.tail += text.slice(this.source.length);
    this.source = text;
    let fenceChar: string | null = null;
    let fenceLen = 0;
    let math = false;
    let start = 0;
    let lineStart = 0;
    while (lineStart < this.tail.length) {
      const end = this.tail.indexOf('\n', lineStart);
      if (end < 0) break;
      const line = this.tail.slice(lineStart, end).replace(/\r$/, '');
      const trimmed = line.trim();
      if (!math) {
        const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ''));
        if (fence) {
          const [marker, rest] = [fence[1], fence[2]];
          if (fenceChar === null && (marker[0] === '~' || !rest.includes('`'))) { fenceChar = marker[0]; fenceLen = marker.length; }
          else if (marker[0] === fenceChar && marker.length >= fenceLen && !rest.trim()) { fenceChar = null; fenceLen = 0; }
        }
      }
      if (fenceChar === null && trimmed === '$$') math = !math;
      if (fenceChar === null && !math && !trimmed) {
        const block = this.tail.slice(start, lineStart).replace(/\n$/, '');
        if (block) this.completed.push(block);
        start = end + 1;
      }
      lineStart = end + 1;
    }
    this.tail = this.tail.slice(start);
    return [...this.completed, ...splitMarkdownBlocks(this.tail)];
  }
}
