import { performance } from 'node:perf_hooks';
import { blockNoteToBlocks, createDocumentSnapshot, fingerprintBlocks } from '../src/editor/convert';
import type { NotionBlock } from '../src/editor/schema';

// Isolates save preparation CPU, not paint time, animation duration, or network latency.
const paragraph = (id: number, text = '') => ({
  id: 'b' + id, type: 'paragraph', props: { textAlignment: 'left' }, children: [],
  content: Array.from({ length: 12 }, (_, i) => ({ type: 'text', text: text + `段落 ${id} 的格式化内容 ${i}，输入时保留其余段落。`, styles: i % 3 === 0 ? { underline: true } : { bold: i % 2 === 0 } })),
}) as unknown as NotionBlock;
const fixture = Array.from({ length: 1000 }, (_, id) => paragraph(id));
const measure = (incremental: boolean) => {
  const snapshot = createDocumentSnapshot();
  const read = incremental ? snapshot : (doc: NotionBlock[]) => {
    const blocks = blockNoteToBlocks(doc);
    return { blocks, fingerprint: fingerprintBlocks(blocks) };
  };
  let doc = fixture.slice();
  read(doc);
  const samples: number[] = [];
  let fingerprintChars = 0;
  for (let iteration = 0; iteration < 90; iteration++) {
    doc = doc.slice();
    doc[500] = paragraph(500, '本轮输入' + iteration);
    const start = performance.now();
    const result = read(doc);
    const duration = performance.now() - start;
    fingerprintChars = result.fingerprint.length;
    if (iteration >= 30) samples.push(duration);
  }
  samples.sort((a, b) => a - b);
  return { medianMs: samples[30], p95Ms: samples[57], fingerprintChars };
};
const before = measure(false);
const after = measure(true);
console.log(JSON.stringify({ fixture: { blocks: 1000, inlineSegments: 12000 }, before, after, medianSpeedup: before.medianMs / after.medianMs }));
