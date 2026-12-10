import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, options } from '../../tests/property';
import { WorkspaceStore } from '../db/store';
import { WebSearchLimitError, WebSearchService } from './service';
import { containsPrivatePassage, sanitizeSearchQuery } from './safety';
import { decideWebSearch } from './searchDecision';
import type { SearchProvider } from './types';

const words = fc.constantFrom('苹果', '新品', 'iPhone', '价格', 'Cloudflare', 'Workers', '定价', '天气', '东京', 'Node.js', 'LTS', ' ', '，', 'abc', '2026');
const context = fc.array(words, { maxLength: 8 }).map((parts) => parts.join(''));
// Private values, glued to arbitrary neighbours (no spaces), so a word-boundary rule alone cannot catch them.
const secrets = fc.oneof(
  fc.tuple(fc.constantFrom('zhang', 'li.si', 'a_b'), fc.constantFrom('example.com', 'mail.qq.com')).map(([user, host]) => ({ kind: 'email', value: `${user}@${host}`, core: '@' + host })),
  fc.tuple(fc.constantFrom('3', '5', '8', '9'), fc.stringMatching(/^\d{9}$/)).map(([second, rest]) => ({ kind: 'phone', value: `1${second}${rest}`, core: `1${second}${rest}` })),
  fc.stringMatching(/^\d{17}[\dX]$/).map((value) => ({ kind: 'id', value, core: value })),
  fc.stringMatching(/^[A-Za-z0-9]{23,39}\d$/).map((tail) => ({ kind: 'key', value: 'sk-' + tail, core: tail })),
  fc.stringMatching(/^[a-f0-9]{7,15}\d$/).map((tail) => ({ kind: 'workspace-id', value: 'page-' + tail, core: 'page-' + tail })),
  fc.stringMatching(/^[a-z0-9]{6,12}$/).map((token) => ({ kind: 'url-query', value: `https://shop.example.com/p?token=${token}`, core: 'token=' + token })),
);

test('P34 a search query never carries an email, phone, ID number, key, workspace ID or URL query, wherever it sits', () => {
  fc.assert(fc.property(context, secrets, context, (before, secret, after) => {
    let query: string;
    try { query = sanitizeSearchQuery(before + secret.value + after); } catch { return; } // nothing searchable left
    assert.ok(!query.includes(secret.core), `${secret.kind} leaked: ${query}`);
    assert.ok(Array.from(query).length <= 160);
    assert.equal(sanitizeSearchQuery(query), query, 'sanitizing is idempotent');
  }), options);
});

test('P35 a query containing any 28-character passage (whitespace ignored) of the user\'s notes is refused; short keywords never are', () => {
  const note = fc.array(fc.constantFrom('今天', '我们', '讨论', '了', '季度', '预算', '和', '招聘', '计划', '，', '。', 'Q3'), { minLength: 20, maxLength: 60 }).map((parts) => parts.join(''));
  fc.assert(fc.property(note, fc.nat(), context, (text, offset, extra) => {
    const chars = Array.from(text);
    fc.pre(chars.length >= 28);
    const start = offset % (chars.length - 27);
    const passage = chars.slice(start, start + 28).join('');
    assert.equal(containsPrivatePassage(extra + passage + extra, text), true);
    assert.equal(containsPrivatePassage('季度 预算', text), false);
  }), options);
});

test('P36 transforming pasted material never searches, whatever dates, prices or news words the material contains', () => {
  const trigger = fc.constantFrom('今天', '最新', '股价', '价格', '天气', '新闻', '发布会', '汇率', '2026 年', 'latest', 'price', 'today');
  const material = fc.array(fc.oneof(trigger, fc.constantFrom('产品', '团队', '会议', '下午', '。', '，', '\n')), { minLength: 1, maxLength: 80 }).map((parts) => parts.join(''));
  const request = fc.constantFrom('把下面这段翻译成英文：', '帮我润色这段话：', '总结一下下面的内容：\n', 'Translate this to Chinese: ', '帮我把这段改写得更简洁：');
  fc.assert(fc.property(request, material, (head, body) => {
    const decision = decideWebSearch({ prompt: head + body, now: new Date('2026-12-10T00:00:00Z') });
    assert.notEqual(decision.need, 'needed', head + body);
  }), options);
});

test('P37 under any mix of parallel searches across runs: provider concurrency ≤ 3, ≤ 8 searches per run, a repeated query hits the provider once', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 14 })), { minLength: 1, maxLength: 30 }),
    async (calls) => {
      const state = { active: 0, max: 0, byQuery: new Map<string, number>() };
      const provider: SearchProvider = {
        id: 'mock', name: 'Mock', isMock: true,
        async search(request) {
          state.active += 1; state.max = Math.max(state.max, state.active);
          state.byQuery.set(request.query, (state.byQuery.get(request.query) ?? 0) + 1);
          try {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return { items: [{ title: request.query, url: 'https://example.org/' + encodeURIComponent(request.query), domain: 'example.org', snippet: '' }], estimatedCostUsd: 0 };
          } finally { state.active -= 1; }
        },
        async testConnection() { return { ok: true, latencyMs: 1, message: 'ok' }; },
      };
      const service = new WebSearchService(new WorkspaceStore(), () => 's', () => ({}), { customProvider: provider });
      const outcomes = await Promise.allSettled(calls.map(([run, n]) => service.search({ query: 'topic ' + n, runKey: 'run-' + run })));
      assert.ok(state.max <= 3, 'concurrency ' + state.max);
      for (const count of state.byQuery.values()) assert.equal(count, 1, 'same query reached the provider more than once');
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') assert.ok(outcome.reason instanceof WebSearchLimitError, String(outcome.reason));
      }
      const perRun = new Map<number, Set<number>>();
      calls.forEach(([run, n]) => perRun.set(run, (perRun.get(run) ?? new Set()).add(n)));
      const rejected = outcomes.filter((outcome) => outcome.status === 'rejected').length;
      // A run is only refused once it has run 8 distinct provider searches; cached and coalesced repeats are free.
      const allowed = [...perRun.values()].reduce((sum, set) => sum + Math.min(set.size, 8), 0);
      assert.ok(state.byQuery.size <= allowed, `${state.byQuery.size} provider searches > ${allowed} allowed`);
      if ([...perRun.values()].every((set) => set.size <= 8)) assert.equal(rejected, 0);
    },
  ), { ...options, numRuns: Math.min(options.numRuns, 60) });
});

test('P34 keeps public lookups: ISBN-13, version numbers, years and ordinary hyphenated words', () => {
  for (const query of ['ISBN 9787111213826 作者', 'Node.js 26.15.0 release', '2026 年 诺贝尔奖', 'risk-assessment template', 'homepage-redesign 案例']) {
    assert.equal(sanitizeSearchQuery(query), query);
  }
});