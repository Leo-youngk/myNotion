import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidAgentIcon, safeAgentIcon } from './agentIcon';

test('accepts the built-in Notion AI mark and a single emoji', () => {
  assert.equal(isValidAgentIcon('notion-ai'), true);
  assert.equal(isValidAgentIcon('💬'), true);
  assert.equal(isValidAgentIcon('✦'), true);
  assert.equal(isValidAgentIcon(' 🦊 '), true);
});

test('rejects page-style names and empty values', () => {
  for (const v of ['symbol:sun-horizon', 'abc', '', '   ', '📄📄']) {
    assert.equal(isValidAgentIcon(v), false, v);
  }
  assert.equal(isValidAgentIcon(null), false);
  assert.equal(isValidAgentIcon(undefined), false);
});

test('safeAgentIcon keeps valid values and falls back otherwise', () => {
  assert.equal(safeAgentIcon('notion-ai'), 'notion-ai');
  assert.equal(safeAgentIcon(' 💬 '), '💬');
  assert.equal(safeAgentIcon('symbol:sun-horizon'), '✦');
  assert.equal(safeAgentIcon(undefined, '🤖'), '🤖');
});
