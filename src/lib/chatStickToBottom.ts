/**
 * Stick-to-bottom state machine for the chat feed.
 *
 * Idea and escape rules follow `use-stick-to-bottom` (StackBlitz Labs, MIT): a reader who is at the
 * bottom stays locked to it through every size change (streamed text, keyboard, taller composer);
 * only a real upward scroll releases the lock; size changes never do; reaching the bottom again
 * re-arms it. Adapted for iOS:
 *
 * - No programmatic `scrollTop` write while a finger is down or while the user's momentum scroll /
 *   wheel is still producing scroll events. A write during a drag or fling cancels it and the view
 *   feels like it fights the finger. After the gesture settles the caller re-sticks if still locked.
 * - "Scrolled up" is detected by `scrollTop` decreasing while the feed is not at the bottom, so a late
 *   scroll event that arrives after the content grew (distance > 0 but `scrollTop` not lower) and a
 *   clamp caused by shrinking content (feed ends at the bottom) both leave the lock alone.
 * - A smooth "回到底部" jump suspends writes until it lands (or its deadline passes).
 *
 * Pure: the caller passes measurements and a clock; nothing here touches the DOM.
 */
export const STICK_THRESHOLD_PX = 24;
export const JUMP_BUTTON_SHOW_PX = 64;
export const USER_MOTION_QUIET_MS = 120;
export const JUMP_DEADLINE_MS = 900;
const SCROLL_UP_EPSILON_PX = 0.5;

export class StickToBottom {
  /** The reader is at the bottom (or has asked to be) and new content should keep it in view. */
  following = true;
  private touching = false;
  private quietUntil = 0;
  private jumpUntil = 0;
  private lastTop = 0;
  private echoTop: number | null = null;

  /** Send, thread switch and the jump button lock the feed to the bottom again. */
  engage() { this.following = true; this.jumpUntil = 0; }

  /** A different thread starts locked to its bottom. Position bookkeeping is about the same element, so it stays. */
  reset() {
    this.following = true;
    this.touching = false;
    this.quietUntil = 0;
    this.jumpUntil = 0;
  }

  touchStart() { this.touching = true; this.jumpUntil = 0; }
  touchEnd(now: number) { this.touching = false; this.quietUntil = Math.max(this.quietUntil, now + USER_MOTION_QUIET_MS); }
  /** Wheel, scrollbar drag: the user owns the scroll position for a moment. */
  userMotion(now: number) { this.quietUntil = Math.max(this.quietUntil, now + USER_MOTION_QUIET_MS); this.jumpUntil = 0; }

  startJump(now: number) { this.following = true; this.jumpUntil = now + JUMP_DEADLINE_MS; }

  /** The finger is down, or momentum / wheel scrolling has not gone quiet yet. */
  userOwnsScroll(now: number): boolean { return this.touching || now < this.quietUntil; }
  jumping(now: number): boolean { return now < this.jumpUntil; }
  /**
   * Earliest time at which a deferred write may run, or null when nothing is waiting on the clock
   * (not following, or a finger is down: touchEnd re-evaluates).
   */
  nextWriteAt(now: number): number | null {
    if (!this.following || this.touching) return null;
    const at = Math.max(this.quietUntil, this.jumpUntil);
    return at > now ? at : null;
  }

  canWrite(now: number): boolean {
    return this.following && !this.userOwnsScroll(now) && !this.jumping(now);
  }

  /** Call right after a programmatic write with the position the browser actually settled on. */
  wrote(top: number) { this.lastTop = top; this.echoTop = top; }

  /** Feed a real `scroll` event. */
  scrolled(top: number, distanceFromBottom: number, now: number) {

    const echo = this.echoTop !== null && Math.abs(top - this.echoTop) <= 1;
    if (echo) this.echoTop = null;
    const decreased = top < this.lastTop - SCROLL_UP_EPSILON_PX;
    this.lastTop = top;
    if (distanceFromBottom <= STICK_THRESHOLD_PX) {
      this.following = true;
      this.jumpUntil = 0;
    } else if (decreased && !this.jumping(now)) {
      this.following = false;
    }
    // Momentum after a gesture keeps the quiet window open by chaining scroll events. An event outside a
    // gesture (layout clamp, our own anchor restore) is not user motion and never opens one.
    if (!echo && !this.jumping(now) && this.userOwnsScroll(now)) this.quietUntil = Math.max(this.quietUntil, now + USER_MOTION_QUIET_MS);
  }

  /** Jump-button visibility with hysteresis: shown beyond 64 px, hidden within 24 px, unchanged between. */
  jumpButton(distanceFromBottom: number, current: boolean): boolean {
    if (this.following || distanceFromBottom <= STICK_THRESHOLD_PX) return false;
    if (distanceFromBottom > JUMP_BUTTON_SHOW_PX) return true;
    return current;
  }
}
