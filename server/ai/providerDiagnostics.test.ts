import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseGemini, streamCompletion } from './providers';
import { ProviderRequestTrace, safeProviderEndpoint, safeUpstreamError } from './providerTrace';

const overrides = { gemini: { apiKey: 'private-test-key-do-not-log', endpoint: 'https://example.com', models: ['gemini-4-neon'] } };
const modelRef = 'gemini:gemini-4-neon';
const sse = (event: unknown) => new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });

test('minimal Gemini probe uses the identical model endpoint and credential as the application protocol, without history or tools', async () => {
  const previous = globalThis.fetch;
  const calls: { url: string; body: Record<string, unknown>; key: string | null }[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get('x-goog-api-key') });
    return sse({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  };
  try {
    const probe = await diagnoseGemini(modelRef, overrides, new AbortController().signal);
    const answer = await streamCompletion({ modelRef, overrides, system: 'App system', messages: [{ role: 'user', content: 'App history' }], signal: new AbortController().signal, onDelta: () => {} });
    assert.equal(probe.ok, true); assert.equal(probe.httpStatus, 200); assert.equal(answer, 'OK');
    assert.equal(calls[0].url, calls[1].url); assert.equal(calls[0].key, calls[1].key);
    assert.ok(calls[0].url.endsWith('/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'));
    assert.equal(calls[0].body.tools, undefined); assert.equal(calls[0].body.systemInstruction, undefined);
    assert.equal((calls[0].body.contents as unknown[]).length, 1);
    assert.ok(!JSON.stringify(probe).includes(overrides.gemini.apiKey));
  } finally { globalThis.fetch = previous; }
});

test('HTTP failure and HTTP-200 SSE error retain distinct statuses without leaking provider error contents', async () => {
  const previous = globalThis.fetch;
  const error = { error: { status: 'DEADLINE_EXCEEDED', code: 504, message: 'Scheduler timed out. key=private-test-key-do-not-log; private prompt content' } };
  try {
    globalThis.fetch = async () => new Response(JSON.stringify(error), { status: 504 });
    const http = await diagnoseGemini(modelRef, overrides, new AbortController().signal);
    assert.equal(http.httpStatus, 504); assert.equal(http.upstreamStatus, 504); assert.equal(http.category, 'upstream_schedule_timeout');
    globalThis.fetch = async () => sse(error);
    const stream = await diagnoseGemini(modelRef, overrides, new AbortController().signal);
    assert.equal(stream.httpStatus, 200); assert.equal(stream.upstreamStatus, 504); assert.equal(stream.failureStage, 'stream');
    assert.ok(!JSON.stringify([http, stream]).includes('private prompt')); assert.ok(!JSON.stringify([http, stream]).includes(overrides.gemini.apiKey));
  } finally { globalThis.fetch = previous; }
});

test('provider timing separates waiting for headers, first event, and streaming; endpoint and error summaries are sanitized', () => {
  const events: unknown[] = [];
  const endpoint = safeProviderEndpoint('https://user:password@example.com/v1beta/models/gemini-4-neon:streamGenerateContent?key=secret&alt=sse#hidden');
  assert.equal(endpoint, 'https://example.com/v1beta/models/gemini-4-neon:streamGenerateContent');
  const trace = new ProviderRequestTrace({ id: 'test', kind: 'app' }, 'gemini', 'gemini-4-neon', endpoint, (event) => events.push(event));
  trace.error(); trace.headers(200); trace.error(); trace.event(); trace.text(); trace.error();
  const stages = (events as { stage: string }[]).map((event) => event.stage);
  assert.deepEqual(stages, ['request', 'error:await_headers', 'headers', 'error:await_first_event', 'first_event', 'first_text', 'error:stream']);
  assert.deepEqual(safeUpstreamError({ error: { status: 'INVALID_ARGUMENT', code: 400, message: 'Secret prompt' } }), { code: 'INVALID_ARGUMENT', category: undefined, upstreamStatus: 400 });
});

test('Gemini honors saved thinking levels; probes (minimalThinking) always use LOW; fast calls use LOW only when the user chose no effort (F12)', async () => {
  const previous = globalThis.fetch;
  const bodies: { generationConfig: { thinkingConfig?: { thinkingLevel: string } } }[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return sse({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  };
  try {
    const params = { modelRef, overrides, system: 'test', messages: [{ role: 'user' as const, content: 'OK?' }], signal: new AbortController().signal, onDelta: () => {} };
    await streamCompletion(params);
    await streamCompletion({ ...params, overrides: { gemini: { ...overrides.gemini, reasoning: 'medium' } } });
    await streamCompletion({ ...params, minimalThinking: true });
    await streamCompletion({ ...params, modelRef: 'gemini:gemini-2.5-pro', minimalThinking: true });
    // Inline rewrite/continue passes fast: true. A saved effort is honoured; with none saved it stays LOW like on main (the default thinking under the 4096-token total cap would end in MAX_TOKENS).
    await streamCompletion({ ...params, fast: true, overrides: { gemini: { ...overrides.gemini, reasoning: 'high' } } });
    await streamCompletion({ ...params, fast: true });
    assert.equal(bodies[0].generationConfig.thinkingConfig, undefined);
    assert.deepEqual(bodies[1].generationConfig.thinkingConfig, { thinkingLevel: 'MEDIUM' });
    assert.deepEqual(bodies[2].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    assert.deepEqual(bodies[3].generationConfig.thinkingConfig, { thinkingBudget: 1024 });
    assert.deepEqual(bodies[4].generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' }, 'saved effort survives fast: true');
    assert.deepEqual(bodies[5].generationConfig.thinkingConfig, { thinkingLevel: 'LOW' }, 'fast: true without a chosen effort stays LOW');
  } finally { globalThis.fetch = previous; }
});

test('minimal JSON diagnostic keeps the same model and records the actual non-streaming endpoint', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.ok(String(input).endsWith('/models/gemini-4-neon:generateContent'));
    assert.deepEqual(JSON.parse(String(init?.body)).generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    return Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  };
  try {
    const result = await diagnoseGemini(modelRef, overrides, new AbortController().signal, { thinkingLevel: 'low', transport: 'json' });
    assert.equal(result.ok, true); assert.equal(result.thinkingLevel, 'LOW'); assert.equal(result.httpStatus, 200);
  } finally { globalThis.fetch = previous; }
});

test('a valid Gemini response at 33 seconds survives the former 30-second cutoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Promise(resolve => setTimeout(() => resolve(sse({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] })), 33_000));
  try {
    const result = streamCompletion({ modelRef, overrides, system: 'test', messages: [{ role: 'user', content: 'OK?' }], signal: new AbortController().signal, onDelta: () => {} });
    t.mock.timers.tick(33_000);
    assert.equal(await result, 'OK');
  } finally { globalThis.fetch = previous; t.mock.timers.reset(); }
});

test('Gemini key-save validation does not start generation or change the selected model', async () => {
  const { quickTestProvider } = await import('./providers');
  const previous = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push(String(input));
    assert.equal(init?.method, 'GET');
    return Response.json({ name: 'models/gemini-4-neon' });
  };
  try {
    const result = await quickTestProvider('gemini', overrides);
    assert.equal(result.ok, true);
    assert.equal(result.modelRef, modelRef);
    assert.equal(result.message, 'Key 与模型已验证');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].endsWith('/models/gemini-4-neon'));
  } finally { globalThis.fetch = previous; }
});
