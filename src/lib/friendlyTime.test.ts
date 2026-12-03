import test from 'node:test';
import assert from 'node:assert/strict';
import { clockTime, friendlyTime } from './friendlyTime';

test('friendlyTime uses 今天 / 昨天 / month-day / full date', () => {
  const now = new Date(2026, 4, 10, 15, 0);
  assert.equal(friendlyTime(new Date(2026, 4, 10, 12, 48), now), '今天 12:48');
  assert.equal(friendlyTime(new Date(2026, 4, 9, 9, 5), now), '昨天 09:05');
  assert.equal(friendlyTime(new Date(2026, 2, 3, 18, 20), now), '3月3日 18:20');
  assert.equal(friendlyTime(new Date(2024, 4, 3, 18, 20), now), '2024年5月3日');
  assert.equal(friendlyTime('not a date', now), '');
});

test('clockTime pads hours and minutes', () => {
  assert.equal(clockTime(new Date(2026, 0, 1, 7, 3)), '07:03');
  assert.equal(clockTime('bad'), '');
});
