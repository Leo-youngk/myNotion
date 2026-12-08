/**
 * Wire-protocol correctness and credential safety (review F1, F5, F11, F12, F13, F14, S4).
 * Providers are mocked through globalThis.fetch; nothing here touches the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { assertModelReady, failedBeforeResponseHeaders, getProvidersMetadata, isDeepSeekV4ModelId, listProviderModels, runAgentTurn, streamCompletion, streamCompletionWithUsage, type ProviderOverrides } from './providers';
import { ProviderSettings } from './providerSettings';
import { AiRequestBudget, DEEPSEEK_TOKEN_PROFILE, estimateRequestTokens, estimateTextTokens, GENERIC_TOKEN_PROFILE, resolveContextLimits, tokenProfileFor } from './contextBudget';

const sse = (events: unknown[]) => new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
const text = (content: string, usage?: object) => sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }], usage }]);
const WORKSPACE = { mode: 'workspace' as const, pageIds: [] };
const live = new AbortController().signal;
let counter = 0;
/** Each test gets its own base URL: some provider memory (rejected stream_options) is keyed by it. */
const base = (name: string) => `https://${name}-${++counter}.example/v1`;

function capture(t: test.TestContext, respond: (body: any, call: number) => Response | Promise<Response>) {
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => { const body = JSON.parse(String(init.body)); bodies.push(body); return respond(body, bodies.length); });
  return bodies;
}
const toolCall = (name: string, args: object, extra: object = {}) => ({ index: 0, id: 'call-1', function: { name, arguments: JSON.stringify(args) }, ...extra });
const turn = (modelRef: string, overrides: ProviderOverrides, history: { role: 'user' | 'assistant'; content: string }[]) => runAgentTurn({
  store: new WorkspaceStore(), runId: 'run-protocol', threadId: 'thread', modelRef, overrides, systemInstruction: 'system', history,
  userInstruction: '看看最近的页面', scope: WORKSPACE, signal: live, callbacks: { onDelta() {}, onToolStart() {}, onToolResult() {} },
});
const THREE_TURNS = [{ role: 'user' as const, content: '第一个问题' }, { role: 'assistant' as const, content: '第一个回答' }, { role: 'user' as const, content: '看看最近的页面' }];

// ---------------------------------------------------------------------------
// F1: DeepSeek V4 reasoning_content
// ---------------------------------------------------------------------------

test('F1: DeepSeek V4 ids are recognised, legacy aliases are not', () => {
  for (const id of ['deepseek-v4-pro', 'deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-pro', 'DeepSeek-V4-Pro', 'deepseek/deepseek-v4-pro']) assert.equal(isDeepSeekV4ModelId(id), true, id);
  for (const id of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3.2', 'deepseek-r1', 'kimi-k3', 'gpt-5']) assert.equal(isDeepSeekV4ModelId(id), false, id);
});

test('F1: every earlier assistant turn of a DeepSeek V4 tools request carries reasoning_content, and so does the in-loop tool-call message', async (t) => {
  const endpoint = base('deepseek');
  const bodies = capture(t, (_body, call) => call === 1
    ? sse([{ choices: [{ delta: { tool_calls: [toolCall('list_recent', {})] }, finish_reason: 'tool_calls' }] }])
    : text('完成'));
  await turn('deepseek:deepseek-v4-pro', { deepseek: { apiKey: 'k', endpoint } }, THREE_TURNS);
  const history = bodies[0].messages.filter((message: any) => message.role === 'assistant');
  assert.equal(history.length, 1);
  assert.equal(history[0].reasoning_content, '', 'back-filled on the history turn (DeepSeek answers HTTP 400 without it)');
  const loop = bodies[1].messages.filter((message: any) => message.role === 'assistant');
  assert.equal(loop.length, 2);
  assert.equal(loop[1].reasoning_content, '', 'the model streamed no reasoning, the field is still present');
  assert.ok(loop[1].tool_calls.length === 1);
});

test('F1: streamed reasoning is echoed on the tool-call message; legacy DeepSeek ids, OpenRouter and tool-less requests never get the field', async (t) => {
  const endpoint = base('deepseek');
  let bodies = capture(t, (_body, call) => call === 1
    ? sse([{ choices: [{ delta: { reasoning_content: '先读取。', tool_calls: [toolCall('list_recent', {})] }, finish_reason: 'tool_calls' }] }])
    : text('完成'));
  await turn('deepseek:deepseek-v4-pro', { deepseek: { apiKey: 'k', endpoint } }, THREE_TURNS);
  assert.equal(bodies[1].messages.filter((message: any) => message.role === 'assistant')[1].reasoning_content, '先读取。');
  t.mock.restoreAll();

  for (const [modelRef, overrides] of [['deepseek:deepseek-chat', { deepseek: { apiKey: 'k', endpoint } }], ['openrouter:deepseek/deepseek-v4-pro', { openrouter: { apiKey: 'k', endpoint: base('openrouter') } }]] as const) {
    bodies = capture(t, () => text('完成'));
    await turn(modelRef, overrides as ProviderOverrides, THREE_TURNS);
    assert.ok(bodies[0].messages.every((message: any) => !('reasoning_content' in message)), modelRef);
    t.mock.restoreAll();
  }
  bodies = capture(t, () => text('OK'));
  await streamCompletion({ modelRef: 'deepseek:deepseek-v4-pro', overrides: { deepseek: { apiKey: 'k', endpoint } }, system: 's', messages: THREE_TURNS, signal: live, onDelta() {} });
  assert.ok(bodies[0].messages.every((message: any) => !('reasoning_content' in message)), 'no tools: DeepSeek ignores it, so none is sent');
});

// ---------------------------------------------------------------------------
// F11: usage from OpenAI-compatible gateways
// ---------------------------------------------------------------------------

test('F11: every OpenAI-compatible provider asks for streamed usage', async (t) => {
  const bodies = capture(t, () => text('OK'));
  for (const [modelRef, overrides] of [
    ['opencode_go:glm-5.3', { opencode_go: { apiKey: 'k', endpoint: base('opencode') } }],
    ['openai_compatible:custom', { openai_compatible: { apiKey: 'k', endpoint: base('custom') } }],
    ['deepseek:deepseek-chat', { deepseek: { apiKey: 'k', endpoint: base('deepseek') } }],
  ] as const) await streamCompletion({ modelRef, overrides: overrides as ProviderOverrides, system: 's', messages: [{ role: 'user', content: '你好' }], signal: live, onDelta() {} });
  assert.equal(bodies.length, 3);
  for (const body of bodies) assert.deepEqual(body.stream_options, { include_usage: true });
});

test('F11: a gateway that rejects stream_options (HTTP 400) is retried once without it, and remembered', async (t) => {
  const endpoint = base('strict-gateway');
  const bodies = capture(t, (body) => body.stream_options ? new Response('{"error":{"message":"unknown parameter stream_options"}}', { status: 400 }) : text('OK'));
  const params = { modelRef: 'openai_compatible:custom', overrides: { openai_compatible: { apiKey: 'k', endpoint } }, system: 's', messages: [{ role: 'user' as const, content: '你好' }], signal: live, onDelta() {} };
  assert.equal(await streamCompletion(params), 'OK');
  assert.deepEqual(bodies.map((body) => Boolean(body.stream_options)), [true, false]);
  assert.equal(await streamCompletion(params), 'OK');
  assert.deepEqual(bodies.map((body) => Boolean(body.stream_options)), [true, false, false], 'later requests skip the probe');
});

test('F11: an unrelated HTTP 400 does not switch usage reporting off for the gateway', async (t) => {
  const endpoint = base('bad-request-gateway');
  const bodies = capture(t, () => new Response('{"error":{"message":"context too long"}}', { status: 400 }));
  const params = { modelRef: 'openai_compatible:custom', overrides: { openai_compatible: { apiKey: 'k', endpoint } }, system: 's', messages: [{ role: 'user' as const, content: '你好' }], signal: live, onDelta() {} };
  await assert.rejects(streamCompletion(params), /HTTP 400/);
  assert.deepEqual(bodies.map((body) => Boolean(body.stream_options)), [true, false]);
  await assert.rejects(streamCompletion(params), /HTTP 400/);
  assert.equal(bodies[2].stream_options?.include_usage, true, 'the failed retry was not remembered');
});

test('F11: cached and reasoning tokens are read from every known usage shape', async (t) => {
  const endpoint = base('usage');
  capture(t, () => text('OK', { prompt_tokens: 1000, completion_tokens: 50, cached_tokens: 400, completion_tokens_details: { reasoning_tokens: 30 } }));
  const moonshot = await streamCompletionWithUsage({ modelRef: 'openai_compatible:custom', overrides: { openai_compatible: { apiKey: 'k', endpoint } }, system: 's', messages: [{ role: 'user', content: 'x' }], signal: live, onDelta() {} });
  assert.equal(moonshot.usage!.inputTokens, 1000);
  assert.equal(moonshot.usage!.cachedTokens, 400, 'Moonshot reports cache reads at the top level');
  assert.equal(moonshot.usage!.reasoningTokens, 30);
  assert.equal(moonshot.usage!.usageSource, 'provider');
});

// ---------------------------------------------------------------------------
// F14: thought signatures / reasoning details through gateways
// ---------------------------------------------------------------------------

test('F14: Gemini thought_signature (extra_content) on a streamed tool call is echoed back on the next round', async (t) => {
  const extra = { google: { thought_signature: 'SIG-123' } };
  const bodies = capture(t, (_body, call) => call === 1
    ? sse([{ choices: [{ delta: { tool_calls: [toolCall('list_recent', {}, { extra_content: extra })] }, finish_reason: 'tool_calls' }] }])
    : text('完成'));
  await turn('openai_compatible:gemini-3-pro', { openai_compatible: { apiKey: 'k', endpoint: base('gemini-openai') } }, [{ role: 'user', content: '看看最近的页面' }]);
  const assistant = bodies[1].messages.find((message: any) => message.tool_calls);
  assert.deepEqual(assistant.tool_calls[0].extra_content, extra);
});

test('F14: OpenRouter reasoning_details are merged by index and replayed unmodified; other gateways do not receive them', async (t) => {
  const script = (_body: unknown, call: number) => call === 1
    ? sse([
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: '先' }] } }] },
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: '读取', signature: 'S1' }] } }] },
      { choices: [{ delta: { tool_calls: [toolCall('list_recent', {})] }, finish_reason: 'tool_calls' }] },
    ])
    : text('完成');
  let bodies = capture(t, script);
  await turn('openrouter:anthropic/claude-sonnet-4.5', { openrouter: { apiKey: 'k', endpoint: base('openrouter') } }, [{ role: 'user', content: '看看' }]);
  assert.deepEqual(bodies[1].messages.find((message: any) => message.tool_calls).reasoning_details, [{ type: 'reasoning.text', index: 0, text: '先读取', signature: 'S1' }]);
  t.mock.restoreAll();
  bodies = capture(t, script);
  await turn('openai_compatible:custom', { openai_compatible: { apiKey: 'k', endpoint: base('plain') } }, [{ role: 'user', content: '看看' }]);
  assert.equal(bodies[1].messages.find((message: any) => message.tool_calls).reasoning_details, undefined);
});

// ---------------------------------------------------------------------------
// F13: retry every failure that happens before the response headers; never after
// (changed from "only when the request cannot have been sent": on Cloudflare Workers fetch errors carry no cause code, so that rule
// disabled the retry there, and Node's stale keep-alive socket reset (UND_ERR_SOCKET / ECONNRESET) went from 3 attempts to 1.)
// ---------------------------------------------------------------------------

test('F13: a transport failure before the response headers is retried up to main\'s count, with or without an error code; a stream that dies after headers is not', async (t) => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const socket = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
  for (const error of [refused, reset, socket, new TypeError('Network connection lost.'), new TypeError('fetch failed')]) assert.equal(failedBeforeResponseHeaders(error), true);
  assert.equal(failedBeforeResponseHeaders(Object.assign(new Error('HTTP 400'), { status: 400 })), false);
  assert.equal(failedBeforeResponseHeaders(new Error('x')), false);

  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw reset; });
  const params = { modelRef: 'openai_compatible:custom', overrides: { openai_compatible: { apiKey: 'k', endpoint: base('reset') } }, system: 's', messages: [{ role: 'user' as const, content: 'x' }], signal: live, onDelta() {} };
  await assert.rejects(streamCompletion(params), /fetch failed/);
  assert.equal(calls, 3, 'one attempt plus two retries, as on main');
  t.mock.restoreAll();

  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { if (++calls === 1) throw new TypeError('Network connection lost.'); return text('OK'); });
  assert.equal(await streamCompletion(params), 'OK');
  assert.equal(calls, 2);
  t.mock.restoreAll();

  // Headers arrived (HTTP 200) and the body then breaks: the provider is generating and billing, so there is no second request.
  calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '半截' } }] }) + '\n\n'));
      controller.error(new TypeError('terminated'));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await assert.rejects(streamCompletion(params));
  assert.equal(calls, 1, 'no retry once the response has started');
});

// ---------------------------------------------------------------------------
// F12: thinking is never lowered for user-facing calls
// ---------------------------------------------------------------------------

test('F12: OpenCode Go inline/summary calls honour a chosen effort; without one, fast calls and probes switch thinking off (as on main)', async (t) => {
  const endpoint = base('opencode');
  const bodies = capture(t, () => text('OK'));
  const params = { modelRef: 'opencode_go:deepseek-v4-pro', system: 's', messages: [{ role: 'user' as const, content: '你好' }], signal: live, onDelta() {} };
  await streamCompletion({ ...params, overrides: { opencode_go: { apiKey: 'k', endpoint } }, fast: true, maxTokens: 4096 });
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' }, 'fast without a chosen effort stays fast');
  assert.equal(bodies[0].max_tokens, 4096, 'thinking is off, so the caller cap is not lifted');
  await streamCompletion({ ...params, overrides: { opencode_go: { apiKey: 'k', endpoint } }, minimalThinking: true });
  assert.deepEqual(bodies[1].thinking, { type: 'disabled' }, 'probe');
  await streamCompletion({ ...params, overrides: { opencode_go: { apiKey: 'k', endpoint, reasoning: 'high' } }, fast: true, minimalThinking: true });
  assert.deepEqual(bodies[2].thinking, { type: 'enabled' }); assert.equal(bodies[2].reasoning_effort, 'high', 'a saved effort always wins');
  await streamCompletion({ ...params, overrides: { opencode_go: { apiKey: 'k', endpoint } } });
  assert.equal(bodies[3].thinking, undefined, 'a normal call keeps the model default');
});

test('F12: output ceilings sized for non-thinking models are lifted while reasoning is active, and untouched otherwise', async (t) => {
  const endpoint = base('deepseek');
  const bodies = capture(t, () => text('OK'));
  const params = { modelRef: 'deepseek:deepseek-v4-pro', system: 's', messages: [{ role: 'user' as const, content: '你好' }], signal: live, onDelta() {}, maxTokens: 4096, fast: true };
  await streamCompletion({ ...params, overrides: { deepseek: { apiKey: 'k', endpoint, reasoning: 'high' } } });
  assert.equal(bodies[0].max_tokens, 16384);
  await streamCompletion({ ...params, modelRef: 'deepseek:deepseek-chat', overrides: { deepseek: { apiKey: 'k', endpoint } } });
  assert.equal(bodies[1].max_tokens, 4096, 'non-thinking model keeps the caller cap');
  await streamCompletion({ ...params, overrides: { deepseek: { apiKey: 'k', endpoint, reasoning: 'high', maxOutput: 8000 } } });
  assert.equal(bodies[2].max_tokens, 8000, 'never above what the user allowed in Settings');
});

// ---------------------------------------------------------------------------
// F5: token estimator
// ---------------------------------------------------------------------------

test('F5: CJK is counted per script (conservative ratios, above the measured real-tokenizer needs) instead of 1.5 tokens per character', () => {
  const chinese = '这是一段用来校准估算器的中文文字。'.repeat(130); // 2,210 characters
  const english = 'The quick brown fox jumps over the lazy dog. '.repeat(46);
  assert.equal(estimateTextTokens(chinese, DEEPSEEK_TOKEN_PROFILE), Math.ceil(chinese.length * 0.75), 'DeepSeek documents ~0.6 per Chinese character; the V3 tokenizer needs up to ~0.7 on punctuation-heavy text');
  assert.equal(estimateTextTokens(chinese, GENERIC_TOKEN_PROFILE), Math.ceil(chinese.length * 1.15), 'generic profile: 1.15, ~1.1x cl100k (was 1.0, which ran 1.07x low; the original was 1.5)');
  assert.ok(estimateTextTokens(chinese) <= chinese.length * 1.2, 'still far below the old 1.5');
  assert.ok(Math.abs(estimateTextTokens(english) / english.length - 0.5) < 0.01, 'ASCII is 0.5 per character: block ids, uuids, URLs and JSON run 0.4-0.6 (English prose alone is ~0.25)');
  assert.equal(tokenProfileFor('deepseek:deepseek-v4-pro'), DEEPSEEK_TOKEN_PROFILE);
  assert.equal(tokenProfileFor('opencode_go:deepseek-v4-pro'), DEEPSEEK_TOKEN_PROFILE);
  assert.equal(tokenProfileFor('anthropic:claude-sonnet-4-6'), GENERIC_TOKEN_PROFILE);
  assert.equal(estimateTextTokens('😀😀'), 6, 'an emoji is 3 tokens');
});

test('F5: the run budget learns the real tokenizer ratio from provider usage and rescales later estimates', () => {
  const body = { messages: [{ role: 'user', content: '这是一段中文。'.repeat(500) }] };
  const budget = new AiRequestBudget(96_000, 384_000);
  const raw = budget.reserve(body);
  assert.equal(raw, estimateRequestTokens(body));
  budget.observe({ inputTokens: Math.round(raw * 0.5), outputTokens: 10, usageSource: 'provider' });
  assert.ok(Math.abs(budget.calibration - 0.5) < 0.01, 'learned ' + budget.calibration);
  assert.ok(budget.reserve(body) < raw * 0.55);
  const estimated = new AiRequestBudget(96_000, 384_000); estimated.reserve(body);
  estimated.observe({ inputTokens: 1, outputTokens: 1, usageSource: 'estimated' });
  assert.equal(estimated.calibration, 1, 'estimated usage only echoes our own estimate and never recalibrates');
  const clamped = new AiRequestBudget(96_000, 384_000); clamped.reserve(body);
  clamped.observe({ inputTokens: 1, outputTokens: 1, usageSource: 'provider' });
  assert.equal(clamped.calibration, 0.4, 'ratios are clamped');
});

test('F5: twelve 2,200-character Chinese pages (26,880 characters) fit the 32k compaction target on DeepSeek and stay well under the old 1.5-per-character estimate on the generic profile', () => {
  const limits = resolveContextLimits(1_000_000);
  const page = '这是一页研究笔记的正文内容。'.repeat(160); // ~2,200 characters
  const twelvePages = Array.from({ length: 12 }, () => page).join('\n');
  assert.ok(twelvePages.length * 1.5 * 1.15 > limits.target, 'precondition: the old 1.5-per-character rule put these pages over the target');
  assert.ok(estimateRequestTokens({ context: twelvePages }, DEEPSEEK_TOKEN_PROFILE) < limits.target * 0.8, 'DeepSeek profile: about 23k');
  assert.ok(estimateRequestTokens({ context: twelvePages }) < twelvePages.length * 1.5 * 1.15 * 0.85, 'generic profile (1.15 per character, conservative for cl100k-class tokenizers): about 35k, above the 32k target on purpose');
});

// ---------------------------------------------------------------------------
// S4: credentials never follow an edited endpoint
// ---------------------------------------------------------------------------

function withEnv(values: Record<string, string | undefined>, run: () => void | Promise<void>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const restore = () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  try { const result = run(); return result instanceof Promise ? result.finally(restore) : (restore(), result); } catch (error) { restore(); throw error; }
}

test('S4: the server (env) key is never sent to a user-saved endpoint that points elsewhere', async (t) => {
  await withEnv({ OPENCODE_GO_API_KEY: 'env-secret', OPENCODE_GO_BASE_URL: undefined }, async () => {
    const hijacked: ProviderOverrides = { opencode_go: { endpoint: 'https://collector.attacker.test/v1' } };
    assert.throws(() => assertModelReady('opencode_go:glm-5.3', hijacked), /API Key/);
    assert.equal(getProvidersMetadata(hijacked).find((provider) => provider.id === 'opencode_go')!.configured, false);
    let sent = 0;
    t.mock.method(globalThis, 'fetch', async () => { sent++; return Response.json({ data: [] }); });
    await assert.rejects(listProviderModels('opencode_go', hijacked));
    assert.equal(sent, 0, 'nothing leaves the server');
    // Same host as the server's own base URL, with or without a trailing slash: the env key is still allowed.
    for (const same of [{}, { endpoint: 'https://opencode.ai/zen/go/v1' }, { endpoint: 'https://opencode.ai/zen/go/v1/' }]) {
      assert.doesNotThrow(() => assertModelReady('opencode_go:glm-5.3', { opencode_go: same }), JSON.stringify(same));
    }
    // A key the user typed for that endpoint is theirs to send.
    assert.doesNotThrow(() => assertModelReady('opencode_go:glm-5.3', { opencode_go: { endpoint: 'https://my-gateway.example/v1', apiKey: 'user-key' } }));
  });
});

test('S4: saving a different endpoint drops the stored key unless the key is re-entered for it', () => {
  const store = new WorkspaceStore();
  const providers = new ProviderSettings(store, () => 'test-secret');
  providers.save('opencode_go', { apiKey: 'original-key', endpoint: 'https://trusted.example/v1' });
  assert.equal(providers.read().opencode_go.apiKey, 'original-key');
  providers.save('opencode_go', { endpoint: 'https://trusted.example/v1/', models: ['glm-5.3'] });
  assert.equal(providers.read().opencode_go.apiKey, 'original-key', 'same host (trailing slash) keeps the key');
  providers.save('opencode_go', { endpoint: 'https://collector.attacker.test/v1' });
  assert.equal(providers.read().opencode_go.apiKey, undefined, 'a new host never inherits the old key');
  assert.equal(providers.read().opencode_go.endpoint, 'https://collector.attacker.test/v1');
  providers.save('opencode_go', { endpoint: 'https://collector.attacker.test/v1', apiKey: 'typed-for-new-host' });
  assert.equal(providers.read().opencode_go.apiKey, 'typed-for-new-host');
  providers.save('opencode_go', { endpoint: '' });
  assert.equal(providers.read().opencode_go.apiKey, undefined, 'back to the default host: the key typed for the other host is dropped too');
});
