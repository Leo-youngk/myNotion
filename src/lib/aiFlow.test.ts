import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFlowSteps, trackToolResult, trackToolStart, type LiveToolCall } from './aiFlow';
import type { ToolReceipt } from '../types/workspace';

const titleOf = (name: string) => ({ get_page: '读取页面', web_search: '联网搜索', web_fetch: '阅读网页', create_page: '创建页面' } as Record<string, string>)[name] || name;
const receipt = (opId: string, toolName: string, extra: Partial<ToolReceipt> = {}): ToolReceipt => ({ opId, toolName, status: 'success', summary: '完成 ' + opId, ...extra });

test('a call is one node: repeated and out-of-order events for the same id never add a second one', () => {
  let calls: readonly LiveToolCall[] = [];
  calls = trackToolStart(calls, { toolCallId: 'r:0:a', toolName: 'web_search' });
  calls = trackToolStart(calls, { toolCallId: 'r:0:a', toolName: 'web_search', detail: 'Node LTS' });
  calls = trackToolStart(calls, { toolCallId: 'r:0:a', toolName: 'web_search', detail: 'Node LTS' });
  assert.deepEqual(calls, [{ id: 'r:0:a', toolName: 'web_search', detail: 'Node LTS' }]);
  assert.equal(trackToolStart(calls, { toolName: 'web_search' }), calls, 'an announcement without an id changes nothing');
  assert.deepEqual(trackToolResult(calls, 'r:0:a'), []);
  assert.equal(trackToolResult(calls, 'r:0:zzz'), calls, 'an unknown receipt leaves running calls alone');
});

test('parallel calls of one tool are one step that finishes in place, and steps keep their keys from running to done', () => {
  const live: LiveToolCall[] = [
    { id: 'r:1:x', toolName: 'web_fetch', detail: 'https://nodejs.org/en' },
    { id: 'r:1:y', toolName: 'web_fetch', detail: 'https://bun.sh/blog' },
  ];
  const before = buildFlowSteps({ receipts: [receipt('r:0:s', 'web_search')], live, titleOf });
  assert.deepEqual(before.map((s) => [s.key, s.title, s.state, s.count]), [['step-0', '联网搜索', 'done', 1], ['step-1', '阅读网页', 'active', 2]]);
  assert.deepEqual(before[1].chips.map((c) => c.label), ['nodejs.org', 'bun.sh']);
  const cite = (url: string) => ({ id: url, title: url, url, domain: new URL(url).hostname, accessedAt: '' });
  const after = buildFlowSteps({
    receipts: [receipt('r:0:s', 'web_search'), receipt('r:1:x', 'web_fetch', { citations: [cite('https://nodejs.org/en')] }), receipt('r:1:y', 'web_fetch', { citations: [cite('https://bun.sh/blog')] })],
    live, titleOf,
  });
  assert.deepEqual(after.map((s) => [s.key, s.state, s.count]), [['step-0', 'done', 1], ['step-1', 'done', 2]]);
  assert.match(after[1].detail, /^共 2 次/);
});

test('steps only contain what happened: no receipt and no running call means no step; UI saves stay out', () => {
  assert.deepEqual(buildFlowSteps({ receipts: [], live: [], titleOf }), []);
  assert.deepEqual(buildFlowSteps({ receipts: [receipt('ui', 'create_page', { uiCardId: 'card' })], live: [], titleOf }), []);
  const early = buildFlowSteps({ receipts: [], live: [], pendingToolName: 'create_page', titleOf });
  assert.deepEqual(early.map((s) => [s.title, s.state, s.detail]), [['创建页面', 'active', '']], 'a tool named in the stream shows before its arguments arrive');
});

test('a failed step says so in words; a retried call that succeeded is done', () => {
  const failed = buildFlowSteps({ receipts: [receipt('a', 'get_page', { status: 'error', summary: '读取失败', error: '页面不存在' })], live: [], titleOf });
  assert.deepEqual([failed[0].state, failed[0].detail], ['error', '页面不存在']);
  const recovered = buildFlowSteps({ receipts: [receipt('a', 'get_page', { status: 'error' }), receipt('b', 'get_page', { pageId: 'p1', pageTitle: '周会' })], live: [], titleOf });
  assert.equal(recovered[0].state, 'done');
  assert.deepEqual(recovered[0].chips, [{ key: 'page:p1', label: '周会', pageId: 'p1', icon: null }]);
});

test('chips come from real results only and are capped with a count', () => {
  const pages = Array.from({ length: 6 }, (_, i) => receipt('p' + i, 'get_page', { pageId: 'id' + i, pageTitle: '页面' + i }));
  const [step] = buildFlowSteps({ receipts: pages, live: [], titleOf });
  assert.equal(step.chips.length, 4);
  assert.equal(step.moreChips, 2);
  assert.equal(step.count, 6);
});
