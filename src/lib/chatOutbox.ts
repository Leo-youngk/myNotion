/**
 * Send outbox: the lifecycle of a message the user has sent but the server may not know yet.
 *
 * The client mints `msg-user-<requestId>` / `msg-assistant-<requestId>` ids and the server reuses
 * them, so an optimistic message is "the same message" once the server accepted the request.
 * Until then it exists only locally. Cache reconciliation uses this registry to decide which
 * local-only messages may be kept: those whose request is still pending (or was acknowledged a
 * moment ago and a slightly older server read may not list it yet). Everything else that the server
 * does not list is dropped, so a failed send can never leave a ghost prompt or a forever
 * "streaming" reply behind.
 */
interface DraftStore {
  read<T>(key: string): Promise<T | undefined>;
  remove(key: string): Promise<void>;
}

const ACK_GRACE_MS = 2 * 60_000;
const MESSAGE_ID_RE = /^msg-(?:user|assistant)-(.+)$/;

/** `msg-user-<id>` / `msg-assistant-<id>` → the request id it was minted from. */
export function requestIdOfMessage(messageId: string): string | null {
  return MESSAGE_ID_RE.exec(messageId)?.[1] ?? null;
}

export class OptimisticSends {
  private sends = new Map<string, { state: 'pending' | 'acked'; at: number }>();
  constructor(private now: () => number = Date.now) {}

  begin(requestId: string) { this.sends.set(requestId, { state: 'pending', at: this.now() }); }
  /** The server accepted the request; its messages exist server-side from now on. */
  ack(requestId: string) { this.sends.set(requestId, { state: 'acked', at: this.now() }); }
  /** The request failed for good; its optimistic messages are garbage. */
  fail(requestId: string) { this.sends.delete(requestId); }

  /** Is this id an optimistic message that may legitimately be missing from a server read? */
  owns(messageId: string | undefined): boolean {
    if (!messageId) return false;
    const requestId = requestIdOfMessage(messageId);
    if (!requestId) return false;
    const entry = this.sends.get(requestId);
    if (!entry) return false;
    if (entry.state === 'pending') return true;
    if (this.now() - entry.at <= ACK_GRACE_MS) return true;
    this.sends.delete(requestId);
    return false;
  }

  clear() { this.sends.clear(); }
}

export const optimisticSends = new OptimisticSends();

/**
 * Removes the crash-safety copy of a sent prompt once the server accepted it. Independent of whether
 * the panel is still mounted (closing the panel mid-send must not leave the prompt behind as the next
 * blank chat's draft), and it only deletes the draft that carries this very request.
 */
export async function settleSentDraft(
  store: DraftStore,
  draftKey: string,
  requestId: string,
): Promise<void> {
  try {
    const draft = await store.read<{ request?: { id?: string } }>(draftKey);
    if (draft?.request?.id === requestId) await store.remove(draftKey);
  } catch { /* the draft is only crash-safety; a failed cleanup is retried by the next successful send */ }
}
