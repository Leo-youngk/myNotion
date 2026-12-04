import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidPageIcon, safeIcon } from './pageIcon';

test('accepts a single emoji', () => {
  for (const v of ['📄', '🧘', '🎙️', '✦', '👨‍👩‍👧', '1️⃣']) assert.equal(isValidPageIcon(v), true, v);
});

test('rejects names, words, empty and multi-emoji values', () => {
  for (const v of ['symbol:sun-horizon', 'symbol:sun', 'abc', 'A', '', '   ', '📄📄', '📄 页面', 'x'.repeat(40)]) {
    assert.equal(isValidPageIcon(v), false, v);
  }
  assert.equal(isValidPageIcon(null), false);
  assert.equal(isValidPageIcon(undefined), false);
});

test('safeIcon returns the trimmed emoji or null', () => {
  assert.equal(safeIcon(' 📄 '), '📄');
  assert.equal(safeIcon('symbol:sun-horizon'), null);
  assert.equal(safeIcon(null), null);
  assert.equal(safeIcon(undefined), null);
});
