/** Chunk-boundary-independent SSE data decoder. Each input character is scanned once. */
export class SseDataDecoder {
  private fragments: string[] = [];
  private lineChars = 0;
  private data: string[] = [];
  private dataChars = 0;
  private skipLf = false;
  constructor(private readonly maxChars = 12_000_000) {}

  push(chunk: string, final = false): string[] {
    const output: string[] = [];
    const append = (part: string) => {
      this.lineChars += part.length;
      if (this.lineChars + this.dataChars > this.maxChars) throw new Error('单个模型流事件过大');
      if (part) this.fragments.push(part);
    };
    const dispatch = () => { if (this.data.length) output.push(this.data.join('\n')); this.data = []; this.dataChars = 0; };
    const line = () => {
      const value = this.fragments.join(''); this.fragments = []; this.lineChars = 0;
      if (!value) dispatch();
      else if (value.startsWith('data:')) { const part = value.slice(5).replace(/^ /, ''); this.data.push(part); this.dataChars += part.length + 1; }
    };
    let start = 0;
    if (this.skipLf && chunk) { if (chunk[0] === '\n') start = 1; this.skipLf = false; }
    const newline = /[\r\n]/g; newline.lastIndex = start;
    for (let match = newline.exec(chunk); match; match = newline.exec(chunk)) {
      append(chunk.slice(start, match.index)); line();
      start = match.index + 1;
      if (match[0] === '\r') {
        if (chunk[start] === '\n') { start++; newline.lastIndex = start; }
        else if (start === chunk.length) this.skipLf = true;
      }
    }
    append(chunk.slice(start));
    if (final) { if (this.lineChars) line(); dispatch(); }
    return output;
  }
}
