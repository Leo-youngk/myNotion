import test from 'node:test';
import assert from 'node:assert/strict';
import { iterateSse } from './sse';
import { streamCompletion } from './providers';

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('a queued model keeps its connection through split heartbeat comments, then returns its first event', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const it = iterateSse(new Response(new ReadableStream({ start(c) { controller = c; } })), new AbortController().signal, { firstEventTimeoutMs: 50, maxQueueWaitMs: 300 });
  const next = it.next();
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30);
    controller.enqueue(encoder.encode(': keep-')); await settle();
    controller.enqueue(encoder.encode('alive\n\n')); await settle();
  }
  controller.enqueue(encoder.encode('data: {"answer":"ready"}\n\n'));
  assert.equal((await next).value, '{"answer":"ready"}');
  await it.return(undefined);
});

test('queue heartbeat extensions stop at an independent hard deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const it = iterateSse(new Response(new ReadableStream({ start(c) { controller = c; } })), new AbortController().signal, { firstEventTimeoutMs: 50, maxQueueWaitMs: 100 });
  const failed = assert.rejects(it.next(), /等待模型首个响应超时/);
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(30); controller.enqueue(encoder.encode(': keep-alive\n\n')); await settle(); }
  t.mock.timers.tick(11);
  await failed;
});

test('a gateway 504 submits exactly one generation, because acceptance and billing are unknown', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: { message: 'gateway timeout' } }, { status: 504 }); });
  await assert.rejects(streamCompletion({ modelRef: 'openai_compatible:fixture', overrides: { openai_compatible: { apiKey: 'fixture', endpoint: 'https://fixture.example/v1' } }, system: 'system', messages: [{ role: 'user', content: 'test' }], signal: new AbortController().signal, onDelta() {} }), /504/);
  assert.equal(calls, 1);
});
