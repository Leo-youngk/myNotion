/** Incremental ("render more as you scroll") list helpers. Native scrolling and row layout stay untouched. */
export const LIST_CHUNK_ROWS = 60;
const ESTIMATED_ROW_PX = 46;

/** Rows to mount first. A restored scroll position needs enough rows below it to exist already. */
export function initialRowLimit(savedScrollTop: number, chunk = LIST_CHUNK_ROWS, rowPx = ESTIMATED_ROW_PX): number {
  if (!Number.isFinite(savedScrollTop) || savedScrollTop <= 0) return chunk;
  return Math.max(chunk, Math.ceil(savedScrollTop / rowPx) + chunk);
}

export function nextRowLimit(limit: number, total: number, chunk = LIST_CHUNK_ROWS): number {
  return Math.min(total, limit + chunk);
}

/** True when the unrendered rows are within `thresholdPx` of the viewport bottom. Hidden panes (height 0) never ask. */
export function needsMoreRows(metrics: { scrollTop: number; clientHeight: number; scrollHeight: number }, thresholdPx = 900): boolean {
  if (metrics.clientHeight <= 0) return false;
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < thresholdPx;
}

/** Keeps at most `limit` rows across date groups; groups that end up empty are dropped, the cut group is shortened. */
export function sliceGroupsByRows<T, G extends { threads: T[] }>(groups: readonly G[], limit: number): G[] {
  const out: G[] = [];
  let left = limit;
  for (const group of groups) {
    if (left <= 0) break;
    if (group.threads.length <= left) {
      out.push(group);
      left -= group.threads.length;
    } else {
      out.push({ ...group, threads: group.threads.slice(0, left) });
      left = 0;
    }
  }
  return out;
}
