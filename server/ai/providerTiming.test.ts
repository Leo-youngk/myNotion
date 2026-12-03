import assert from 'node:assert/strict';
import test from 'node:test';
import { headerWaitMs, remainingFirstEventMs } from './providerTiming';
test('Gemini shares a bounded first-response budget; metadata and other providers keep their connect limit', () => {
  assert.equal(headerWaitMs('gemini', true), 125_000);
  assert.equal(headerWaitMs('gemini', false), 30_000);
  assert.equal(headerWaitMs('openai', true), 30_000);
  assert.equal(remainingFirstEventMs(1000, 34_000), 92_000);
  assert.equal(remainingFirstEventMs(1000, 126_000), 1);
});
