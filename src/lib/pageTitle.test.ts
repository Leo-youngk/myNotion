import test from 'node:test';
import assert from 'node:assert/strict';
import { displayTitle, editableTitle, isUntitledTitle } from './pageTitle';

test('empty and legacy 无标题 titles are treated as untitled', () => {
  assert.equal(isUntitledTitle(''), true);
  assert.equal(isUntitledTitle('  '), true);
  assert.equal(isUntitledTitle('无标题'), true);
  assert.equal(isUntitledTitle(null), true);
  assert.equal(isUntitledTitle('无标题的想法'), false);
  assert.equal(isUntitledTitle('Plan'), false);
});

test('editable title never pre-fills the placeholder literal', () => {
  assert.equal(editableTitle('无标题'), '');
  assert.equal(editableTitle(''), '');
  assert.equal(editableTitle('Plan '), 'Plan ');
  assert.equal(displayTitle(''), '无标题');
  assert.equal(displayTitle(' Plan '), 'Plan');
});
