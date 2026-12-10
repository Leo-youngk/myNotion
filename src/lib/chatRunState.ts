/**
 * Chat run bookkeeping, kept out of the React component so its invariants can be tested directly.
 *
 * Two small pieces:
 *
 * - `RunCursor`: a seq-ordered reducer for the one run the panel currently shows. State only moves
 *   forward by `seq`; a snapshot older than what was already applied is dropped whichever transport
 *   delivered it (SSE or HTTP); terminal states absorb; a run that is still in progress is never
 *   replaced by an older run. (Fixes: reply rewinding after re-entering a thread, a slower HTTP
 *   refresh rolling streamed text back, a stale terminal snapshot of run N hitting run N+1.)
 * - `RunSubscriptionSlot`: explicit ownership of the run event subscription. Opening replaces and
 *   closes the previous one, `close()` always calls `unsubscribe`, and every handler asks
 *   `isCurrent(token)` before touching state. (Fixes: run A's late frame applied inside thread B.)
 */
import type { AiRunSnapshot } from '../types/workspace';

export const isRunInProgress = (state: AiRunSnapshot['state']) => state === 'queued' || state === 'running';

export class RunCursor {
  private run: { runId: string; threadId: string; seq: number; terminal: boolean; startedAt: string } | null = null;

  get runId(): string | null { return this.run?.runId ?? null; }
  get seq(): number { return this.run?.seq ?? 0; }
  get terminal(): boolean { return this.run?.terminal ?? false; }
  /** True while a run is being followed and has not reached a terminal state. */
  get live(): boolean { return Boolean(this.run && !this.run.terminal); }

  reset() { this.run = null; }

  /**
   * Explicitly start following `runId` (a subscription was just opened, or the user sent a message).
   * Re-following the run that is already tracked keeps its seq.
   */
  follow(runId: string, threadId: string) {
    if (this.run?.runId === runId && this.run.threadId === threadId) return;
    this.run = { runId, threadId, seq: 0, terminal: false, startedAt: '' };
  }

  /** Decide whether a full snapshot may be applied; updates the cursor when it is. */
  acceptSnapshot(run: AiRunSnapshot): boolean {
    const terminal = !isRunInProgress(run.state);
    const cur = this.run;
    if (!cur || cur.runId !== run.runId) {
      // A different run replaces the tracked one only when that one is finished/unknown or this one started later.
      if (cur && !cur.terminal && cur.startedAt && run.startedAt < cur.startedAt) return false;
      if (cur && !cur.terminal && !cur.startedAt && terminal) return false;
      this.run = { runId: run.runId, threadId: run.threadId, seq: run.seq, terminal, startedAt: run.startedAt };
      return true;
    }
    if (cur.threadId !== run.threadId) return false;
    if (cur.terminal) {
      // Terminal absorbs: only a terminal refresh that is not older may pass (idempotent re-apply).
      if (!terminal || run.seq < cur.seq) return false;
      cur.seq = run.seq;
      return true;
    }
    // A terminal snapshot is always authoritative for its run (server seq is monotone, so it cannot be stale).
    if (!terminal && run.seq < cur.seq) return false;
    cur.seq = Math.max(cur.seq, run.seq);
    cur.terminal = terminal;
    if (!cur.startedAt) cur.startedAt = run.startedAt;
    return true;
  }

  /** A text delta may be appended only once, in order, for the live run. */
  acceptDelta(runId: string, seq: number): boolean {
    const cur = this.run;
    if (!cur || cur.runId !== runId || cur.terminal || seq <= cur.seq) return false;
    cur.seq = seq;
    return true;
  }

  /** Non-text events (tool receipts, progress) advance the cursor but never get dropped for being old. */
  observe(runId: string, seq: number) {
    const cur = this.run;
    if (cur && cur.runId === runId && !cur.terminal && seq > cur.seq) cur.seq = seq;
  }
}

/**
 * While a run is in progress its shown text never gets shorter: a snapshot whose text is a strict
 * prefix of what is already displayed (an older checkpoint) keeps the longer display text.
 */
export function keepLongerRunText(displayed: string | undefined, runText: string): string {
  if (displayed && displayed.length > runText.length && displayed.startsWith(runText)) return displayed;
  return runText;
}

export interface SubscriptionToken { readonly runId: string; readonly threadId: string }

export class RunSubscriptionSlot {
  private entry: { token: SubscriptionToken; unsubscribe: () => void } | null = null;

  get active(): boolean { return this.entry !== null; }
  get runId(): string | null { return this.entry?.token.runId ?? null; }
  isOpenFor(runId: string): boolean { return this.entry?.token.runId === runId; }
  isCurrent(token: SubscriptionToken): boolean { return this.entry?.token === token; }

  /** Closes any previous subscription, then starts a new one owned by the returned token. */
  open(runId: string, threadId: string, start: (token: SubscriptionToken) => () => void): SubscriptionToken {
    this.close();
    const token: SubscriptionToken = { runId, threadId };
    const entry = { token, unsubscribe: () => {} };
    this.entry = entry;
    const unsubscribe = start(token);
    if (this.entry === entry) entry.unsubscribe = unsubscribe;
    else unsubscribe(); // replaced or closed while starting
    return token;
  }

  /** Always unsubscribes; there is no way to drop the reference without closing the stream. */
  close() {
    const entry = this.entry;
    this.entry = null;
    entry?.unsubscribe();
  }
}
