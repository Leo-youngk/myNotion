import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUiSpec, uiReplyRulesForPrompt, uiSpecsInMessage, uiMessageAsMarkdown, validUiDate } from './generatedUi';
const plan = { v: 1, id: 'week-1', type: 'plan', title: '下周计划', items: [{ id: 't1', text: '读书', date: '2026-12-07' }] };
test('generated UI accepts bounded data only and validates real calendar dates', () => {
  assert.deepEqual(parseUiSpec(JSON.stringify(plan)), plan);
  for (const bad of [{ ...plan, type: 'script' }, { ...plan, id: '<script>' }, { ...plan, items: [...plan.items, ...plan.items] }, { ...plan, items: [{ ...plan.items[0], date: '2026-02-30' }] }, { ...plan, items: [{ id: 'x', text: 'x'.repeat(501) }] }]) assert.equal(parseUiSpec(JSON.stringify(bad)), null);
  assert.equal(parseUiSpec(' '.repeat(32001)), null);
  assert.equal(parseUiSpec('{"v":1'), null);
  assert.equal(validUiDate('2024-02-29'), true);
  assert.equal(validUiDate('2026-02-29'), false);
  assert.deepEqual(parseUiSpec(JSON.stringify({ ...plan, onClick: 'arbitrary code' })), plan);
});
test('only complete top-level UI fences become actions; quoted examples and duplicate IDs stay detectable', () => {
  const json = JSON.stringify(plan);
  assert.equal(uiSpecsInMessage('```mynotion-ui\n' + json).length, 0);
  assert.equal(uiSpecsInMessage('````markdown\n```mynotion-ui\n' + json + '\n```\n````').length, 0);
  assert.equal(uiSpecsInMessage('> ```mynotion-ui\n> ' + json + '\n> ```').length, 0);
  assert.equal(uiSpecsInMessage('~~~mynotion-ui\n' + json + '\n~~~').length, 1);
  assert.equal(uiSpecsInMessage(('```mynotion-ui\n' + json + '\n```\n').repeat(2)).length, 2);
  assert.equal(uiMessageAsMarkdown('计划如下\n\n```mynotion-ui\n' + json + '\n```\n\n继续讨论'), '计划如下\n\n## 下周计划\n\n- [ ] 2026-12-07 读书\n\n继续讨论');
  const example = '````markdown\n```mynotion-ui\n' + json + '\n```\n````';
  assert.equal(uiMessageAsMarkdown(example), example);
});
test('normal conversation receives no UI prompt overhead, and relevant instructions use valid example JSON', () => {
  assert.equal(uiReplyRulesForPrompt('聊聊今天发生的事'), '');
  for (const prompt of ['做个读书计划', '对比两种观点', '整理这些页面']) {
    const rule = uiReplyRulesForPrompt(prompt);
    const json = rule.slice(rule.indexOf('{'), rule.lastIndexOf('}') + 1);
    assert.ok(parseUiSpec(json), prompt);
    assert.match(rule, /直接执行工具/);
  }
});
