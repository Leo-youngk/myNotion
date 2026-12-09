// Frontend finding 6: a heavy streaming tail (long open code fence, math) must not be re-parsed at display rate.
import { dom, nextFrame, sleep } from './chatTestDom';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { HEAVY_TAIL_CHARS, isHeavyStreamTail } from './streamPresentation';

after(async () => { await dom.happyDOM.cancelAsync(); });

test('isHeavyStreamTail looks only at the block still being written', () => {
  assert.equal(isHeavyStreamTail('短段落'), false);
  assert.equal(isHeavyStreamTail('价格是 $5'), true, 'math tail');
  assert.equal(isHeavyStreamTail('带公式 $a+b$ 的已完成段落\n\n新的一段，没有公式'), false, 'math is in a finished block');
  assert.equal(isHeavyStreamTail('字'.repeat(HEAVY_TAIL_CHARS + 1)), true, 'a very long single block');
  assert.equal(isHeavyStreamTail('字'.repeat(HEAVY_TAIL_CHARS + 1) + '\n\n短'), false);
  const code = '```ts\n' + 'const x = 1;\n\n'.repeat(200);
  assert.equal(isHeavyStreamTail('前言\n\n' + code), true, 'blank lines inside an open fence do not end the tail');
  assert.equal(isHeavyStreamTail('前言\n\n' + code + '```\n\n后记'), false, 'fence closed, new short block');
  assert.equal(isHeavyStreamTail('~~~\n' + 'a\n'.repeat(1000)), true);
});

const { createRoot } = await import('react-dom/client');
const { useSmoothStreamingText } = await import('../hooks/useSmoothStreamingText');

async function commitsWhileStreaming(finalText: (i: number) => string, chunks: number) {
  let renders = 0;
  let latest = '';
  function Probe({ source }: { source: string }) {
    const { text } = useSmoothStreamingText(source, true);
    renders += 1;
    latest = text;
    return React.createElement('div', null, text.length);
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(Probe, { source: '' })); });
  const started = renders;
  for (let i = 1; i <= chunks; i++) {
    await act(async () => { root.render(React.createElement(Probe, { source: finalText(i) })); await nextFrame(); });
  }
  await act(async () => { await sleep(400); });
  const result = { commits: renders - started, settled: latest === finalText(chunks) };
  await act(async () => root.unmount());
  host.remove();
  return result;
}

test('a heavy tail commits less often than a light one, and always settles on the full text', async () => {
  const chunks = 40;
  const light = await commitsWhileStreaming((i) => '这是一个普通段落，'.repeat(i), chunks);
  const heavy = await commitsWhileStreaming((i) => '公式 $x$ 与更多文字，'.repeat(i), chunks);
  assert.equal(light.settled, true);
  assert.equal(heavy.settled, true, 'the throttled tail still ends on the final text');
  assert.ok(heavy.commits < light.commits, `heavy tail ${heavy.commits} commits vs light ${light.commits}`);
});
