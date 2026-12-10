import test from 'node:test';
import assert from 'node:assert/strict';
import { computeStickToBottomTransition } from '../hooks/useStickToBottom';

test('computeStickToBottomTransition detaches immediately on upward scroll and never hijacks reading', () => {
  const detached = computeStickToBottomTransition({
    distanceFromBottom: 120,
    wasSticky: true,
    isUserScrollingUp: true,
  });
  assert.equal(detached.sticky, false);
  assert.equal(detached.isAwayFromBottom, true);

  // Even a small upward scroll (< 64px) detaches sticky follow without flashing the button
  const smallUp = computeStickToBottomTransition({
    distanceFromBottom: 40,
    wasSticky: true,
    isUserScrollingUp: true,
  });
  assert.equal(smallUp.sticky, false);
  assert.equal(smallUp.isAwayFromBottom, false);
});

test('computeStickToBottomTransition re-attaches when user returns within 28px and stays detached when far away', () => {
  const reattached = computeStickToBottomTransition({
    distanceFromBottom: 18,
    wasSticky: false,
    isUserScrollingUp: false,
  });
  assert.equal(reattached.sticky, true);
  assert.equal(reattached.isAwayFromBottom, false);

  const stillReading = computeStickToBottomTransition({
    distanceFromBottom: 240,
    wasSticky: false,
    isUserScrollingUp: false,
  });
  assert.equal(stillReading.sticky, false);
  assert.equal(stillReading.isAwayFromBottom, true);

  const jumping = computeStickToBottomTransition({
    distanceFromBottom: 240,
    wasSticky: false,
    isUserScrollingUp: false,
    isJumpingToLatest: true,
  });
  assert.equal(jumping.sticky, true);
  assert.equal(jumping.isAwayFromBottom, false);
});
