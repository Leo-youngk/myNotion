const MAX_REVEAL_LAG_MS = 100;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function nextBoundary(text: string, from: number, target: number): number {
  if (target >= text.length) return text.length;
  const tail = text.slice(from);
  if (segmenter) {
    for (const part of segmenter.segment(tail)) {
      const end = from + part.index + part.segment.length;
      if (end >= target) return end;
    }
  }
  let end = from;
  for (const point of tail) { end += point.length; if (end >= target) return end; }
  return text.length;
}

/** Received text remains authoritative. Only its on-screen prefix is briefly interpolated. */
export class StreamTextPresenter {
  private source: string;
  private visible: number;
  private receiving = false;
  private lastFrame = 0;
  private arrivals: { end: number; at: number }[] = [];

  constructor(initialText = '') { this.source = initialText; this.visible = initialText.length; }
  get text() { return this.source.slice(0, this.visible); }
  get pending() { return this.visible < this.source.length; }

  update(text: string, streaming: boolean, now: number, immediate = false) {
    const animate = streaming || this.receiving || this.pending;
    const append = text.startsWith(this.source);
    this.receiving = streaming;
    if (immediate || !animate || !append) { this.snap(text, now); return; }
    if (!this.pending) this.lastFrame = now;
    if (text.length > this.source.length) this.arrivals.push({ end: text.length, at: now });
    this.source = text;
    // First glyphs never wait for the interpolation window.
    if (this.visible === 0 && text) { this.visible = nextBoundary(text, 0, Math.min(8, text.length)); this.lastFrame = now; }
    this.prune();
  }

  advance(now: number) {
    if (!this.pending) return;
    const dt = Math.max(1, Math.min(32, now - this.lastFrame || 16));
    this.lastFrame = now;
    const backlog = this.source.length - this.visible;
    let target = this.visible + Math.max(1, Math.ceil(backlog * (1 - Math.exp(-dt / 42))));
    // Fast models accelerate the reveal; a network burst never becomes seconds of fake typing.
    for (const arrival of this.arrivals) if (now - arrival.at >= MAX_REVEAL_LAG_MS) target = Math.max(target, arrival.end);
    this.visible = nextBoundary(this.source, this.visible, Math.min(target, this.source.length));
    this.prune();
  }

  snap(text = this.source, now = this.lastFrame) {
    this.source = text;
    this.visible = text.length;
    this.arrivals = [];
    this.lastFrame = now;
  }

  private prune() { while (this.arrivals.length && this.arrivals[0].end <= this.visible) this.arrivals.shift(); }
}

const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/gm;
/** A tail above this many characters, or one containing math, re-renders at most every `HEAVY_TAIL_COMMIT_MS`. */
export const HEAVY_TAIL_CHARS = 1500;
export const HEAVY_TAIL_COMMIT_MS = 50;

/**
 * Whether the Markdown block still being written is expensive to re-parse on every frame.
 * The tail is the open fenced block, or the text after the last blank line. Cheap by design (one
 * regex pass, no parsing): it runs on every frame of a streaming reply.
 */
export function isHeavyStreamTail(text: string): boolean {
  let tailStart = 0;
  let fences = 0;
  let lastFence = -1;
  FENCE_LINE.lastIndex = 0;
  for (let match = FENCE_LINE.exec(text); match; match = FENCE_LINE.exec(text)) { fences += 1; lastFence = match.index; }
  if (fences % 2 === 1) tailStart = lastFence;
  else {
    const blank = text.lastIndexOf('\n\n');
    tailStart = blank < 0 ? 0 : blank + 2;
    if (lastFence >= tailStart) tailStart = lastFence;
  }
  if (text.length - tailStart > HEAVY_TAIL_CHARS) return true;
  return text.indexOf('$', tailStart) >= 0;
}