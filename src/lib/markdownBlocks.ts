/** One scanner serves both complete and incremental Markdown. Never split inside fences or display math. */
export function splitMarkdownBlocks(text: string): string[] {
  return new StreamingMarkdownBlocks().update(text);
}

export class StreamingMarkdownBlocks {
  private source = '';
  private completed: string[] = [];
  private tail = '';
  private lineStart = 0;
  private scanFrom = 0;
  private fence = '';
  private math = false;

  update(text: string): string[] {
    if (!text.startsWith(this.source)) {
      this.source = ''; this.completed = []; this.tail = ''; this.lineStart = this.scanFrom = 0; this.fence = ''; this.math = false;
    }
    this.tail += text.slice(this.source.length); this.source = text;
    let consumed = 0;
    for (;;) {
      const end = this.tail.indexOf('\n', this.scanFrom);
      if (end < 0) { this.scanFrom = this.tail.length; break; }
      const line = this.tail.slice(this.lineStart, end).replace(/\r$/, '');
      this.scanFrom = end + 1; this.lineStart = end + 1;
      if (!this.math) {
        const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (match) {
          const [, marker, rest] = match;
          if (!this.fence && (marker[0] === '~' || !rest.includes('`'))) this.fence = marker;
          else if (this.fence && marker[0] === this.fence[0] && marker.length >= this.fence.length && !rest.trim()) this.fence = '';
        }
      }
      if (!this.fence && line.trim() === '$$') this.math = !this.math;
      if (!this.fence && !this.math && !line.trim()) {
        const block = this.tail.slice(consumed, end).replace(/\r?\n$/, '');
        if (block.trim()) this.completed.push(block);
        consumed = end + 1;
      }
    }
    if (consumed) { this.tail = this.tail.slice(consumed); this.lineStart -= consumed; this.scanFrom -= consumed; }
    // A blank unfinished line is a separator too, but may still gain text on the next chunk.
    const pendingBlank = !this.fence && !this.math && !this.tail.slice(this.lineStart).trim();
    const tail = pendingBlank ? this.tail.slice(0, this.lineStart).replace(/\r?\n$/, '') : this.tail;
    return tail ? [...this.completed, tail] : this.completed.slice();
  }
}
