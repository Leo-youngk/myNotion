import test from 'node:test';
import assert from 'node:assert/strict';
import { STICK_THRESHOLD_PX, StickToBottom, TOUCH_STALE_MS, USER_MOTION_QUIET_MS } from './chatStickToBottom';

const Q = USER_MOTION_QUIET_MS;

test('a locked reader is never released by size changes, only by scrolling up away from the bottom', () => {
  const stick = new StickToBottom();
  stick.wrote(1800);
  // The content grows 400 px; the scroll event of our own earlier write arrives late and sees distance 400.
  stick.scrolled(1800, 400, 10);
  assert.equal(stick.following, true, 'a late echo after growth is not a scroll up');
  // Keyboard opens: the viewport shrinks and the browser reports the same scrollTop with a larger distance.
  stick.scrolled(1800, 336, 20);
  assert.equal(stick.following, true);
  // The content shrinks and the browser clamps scrollTop down while still at the bottom.
  stick.scrolled(1500, 0, 30);
  assert.equal(stick.following, true, 'a clamp that ends at the bottom is not a scroll up');
  // A real upward scroll.
  stick.scrolled(1400, 100, 40);
  assert.equal(stick.following, false);
  // Growth afterwards never re-locks it.
  stick.scrolled(1400, 900, 50);
  assert.equal(stick.following, false);
  // Reaching the bottom again does.
  stick.scrolled(2300, 10, 60);
  assert.equal(stick.following, true);
});

test('sending (engage) and thread entry (reset) lock a released reader to the bottom again', () => {
  const stick = new StickToBottom();
  stick.scrolled(900, 800, 0);
  stick.scrolled(800, 900, 1);
  assert.equal(stick.following, false);
  stick.engage();
  assert.equal(stick.following, true);
  stick.scrolled(700, 1000, 2);
  assert.equal(stick.following, false);
  stick.reset();
  assert.equal(stick.following, true);
});

test('no write while a finger is down; writes resume after momentum goes quiet', () => {
  const stick = new StickToBottom();
  assert.equal(stick.canWrite(0), true);
  stick.touchStart();
  assert.equal(stick.canWrite(1_000), false, 'finger down');
  assert.equal(stick.nextWriteAt(1_000), null, 'touchEnd re-evaluates, no timer while touching');
  stick.touchEnd(1_000);
  assert.equal(stick.canWrite(1_000 + Q - 1), false, 'quiet window after lift');
  assert.equal(stick.nextWriteAt(1_000), 1_000 + Q);
  // Momentum keeps producing scroll events; each one pushes the quiet window out.
  stick.scrolled(1790, 10, 1_100);
  stick.scrolled(1795, 5, 1_200);
  assert.equal(stick.canWrite(1_200 + Q - 1), false);
  assert.equal(stick.canWrite(1_200 + Q), true);
});

test('scroll events outside a gesture never open a quiet window (clamps, anchor restores)', () => {
  const stick = new StickToBottom();
  stick.scrolled(900, 700, 5_000); // layout moved the feed; nobody touched it
  assert.equal(stick.userOwnsScroll(5_000), false);
  assert.equal(stick.canWrite(5_000), true);
});

test('our own write is recognised as an echo and does not count as user motion', () => {
  const stick = new StickToBottom();
  stick.touchStart();
  stick.touchEnd(0);
  stick.wrote(1800);
  stick.scrolled(1800, 0, 50); // echo inside the quiet window
  assert.equal(stick.canWrite(Q), true, 'the echo did not extend the window');
});

test('a smooth jump suspends writes until it lands or its deadline passes, and a touch cancels it', () => {
  const stick = new StickToBottom();
  stick.scrolled(900, 800, 0); // not at the bottom
  stick.scrolled(850, 850, 1); // scrolled up -> released
  assert.equal(stick.following, false);
  stick.startJump(1_000);
  assert.equal(stick.following, true);
  assert.equal(stick.canWrite(1_100), false, 'the animation owns the scroll position');
  stick.scrolled(1200, 400, 1_100); // animation frames move scrollTop up the page; never a release
  stick.scrolled(1500, 100, 1_200);
  assert.equal(stick.following, true);
  stick.scrolled(1600, 0, 1_300); // landed
  assert.equal(stick.canWrite(1_300), true);

  const second = new StickToBottom();
  second.startJump(0);
  assert.equal(second.canWrite(500), false);
  assert.ok(second.canWrite(5_000), 'deadline: a jump that stalls does not freeze following forever');
  const third = new StickToBottom();
  third.startJump(0);
  third.touchStart();
  third.touchEnd(10);
  assert.equal(third.jumping(10), false, 'touching the feed ends the jump');
});

test('jump button: shown beyond 64 px, hidden within 24 px, unchanged in between, never while locked', () => {
  const stick = new StickToBottom();
  assert.equal(stick.jumpButton(500, false), false, 'locked');
  stick.scrolled(900, 800, 0);
  stick.scrolled(800, 900, 1); // released
  assert.equal(stick.jumpButton(65, false), true);
  assert.equal(stick.jumpButton(40, true), true);
  assert.equal(stick.jumpButton(40, false), false);
  assert.equal(stick.jumpButton(STICK_THRESHOLD_PX, true), false);
});

test('model check: following only ever changes through scroll events, over random event sequences', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let run = 0; run < 200; run++) {
    const stick = new StickToBottom();
    let now = 0;
    let top = 1000;
    let content = 2000;
    const viewport = 600;
    stick.wrote(top);
    for (let step = 0; step < 60; step++) {
      now += Math.floor(rnd() * 80);
      const before = stick.following;
      const kind = Math.floor(rnd() * 7);
      if (kind === 0) { content += Math.floor(rnd() * 300); }                      // streamed text
      else if (kind === 1) { // content shrinks; the browser clamps scrollTop and reports it with a scroll event
        content = Math.max(viewport, content - Math.floor(rnd() * 200));
        if (top > content - viewport) { top = content - viewport; stick.scrolled(top, 0, now); }
      }
      else if (kind === 2) stick.touchStart();
      else if (kind === 3) stick.touchEnd(now);
      else if (kind === 4) stick.userMotion(now);
      else if (kind === 5 && stick.canWrite(now)) { top = content - viewport; stick.wrote(top); }
      if (kind <= 5 && kind !== 1) assert.equal(stick.following, before, `non-scroll event ${kind} changed following`);
      if (kind === 6) {
        const next = Math.max(0, Math.min(content - viewport, top + Math.floor((rnd() - 0.5) * 400)));
        const movedUp = next < top - 0.5;
        const distance = content - next - viewport;
        stick.scrolled(next, distance, now);
        top = next;
        if (before && !stick.following) assert.ok(movedUp && distance > STICK_THRESHOLD_PX, 'released without scrolling up away from the bottom');
        if (distance <= STICK_THRESHOLD_PX) assert.equal(stick.following, true);
      }
    }
  }
});

test('a touch whose touchend never arrives expires instead of blocking the feed forever (review R2-4c)', () => {
  const s = new StickToBottom();
  s.touchStart(1_000);
  assert.equal(s.canWrite(2_000), false, 'a resting finger is respected');
  assert.equal(s.nextWriteAt(2_000), 1_000 + TOUCH_STALE_MS, 'a timer re-checks when the touch would go stale');
  s.scrolled(400, 300, 5_000); // the finger moves: the touch is alive again
  assert.equal(s.canWrite(5_000 + TOUCH_STALE_MS - 1), false);
  assert.equal(s.canWrite(5_000 + TOUCH_STALE_MS + USER_MOTION_QUIET_MS), s.following, 'after the stale window the feed follows again if it was locked');
  const lost = new StickToBottom();
  lost.touchStart(0);
  assert.equal(lost.canWrite(TOUCH_STALE_MS + USER_MOTION_QUIET_MS + 1), true, 'a lost touchend no longer stops following for good');
});
