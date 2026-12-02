import type { BlockOperation } from '../types/workspace';
import { api, ApiConflictError, ApiError } from './api';
import { liveEditors, offlineStore, type PendingSyncItem } from './offlineStore';
import { cloneBlocksWithFreshIds } from './workspaceLogic';

export interface ReplayResult {
  synced: number;
  /** Drafts that conflicted with newer server content and were saved as separate pages. */
  conflictCopies: number;
  /** Items left in the queue because the server was unreachable. */
  pending: number;
}

const freshId = () => `blk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function operationsForCopy(ops: BlockOperation[]): BlockOperation[] {
  return ops.map((op) =>
    op.type === 'replace_all' ? { ...op, blocks: cloneBlocksWithFreshIds(op.blocks, freshId) } : op
  );
}

let running: Promise<ReplayResult> | null = null;

/**
 * Pushes queued offline edits to the server. Never overwrites newer server content: a revision
 * conflict saves the offline draft as a sibling "(离线副本)" page instead of dropping it or
 * blocking the queue forever (the old behaviour stopped at the first conflict, permanently).
 */
export function replayOfflineQueue(): Promise<ReplayResult> {
  if (running) return running;
  running = (async (): Promise<ReplayResult> => {
    const result: ReplayResult = { synced: 0, conflictCopies: 0, pending: 0 };
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      result.pending = (await offlineStore.listQueuedOps()).length;
      return result;
    }
    const queued = await offlineStore.listQueuedOps();

    // Every queued op is a full replace_all: only the newest snapshot per page matters.
    const latestByPage = new Map<string, PendingSyncItem>();
    for (const item of queued) {
      const prev = latestByPage.get(item.pageId);
      if (prev) await offlineStore.removeQueuedOp(prev.id);
      latestByPage.set(item.pageId, item);
    }

    const items = [...latestByPage.values()];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      // An open editor holds newer content than the queue and syncs it itself.
      if (liveEditors.has(item.pageId)) continue;
      try {
        await api.applyPageOps(item.pageId, {
          baseRevision: item.baseRevision,
          title: item.title,
          operations: item.operations,
          opId: item.opId,
          summary: '离线草稿自动同步',
        });
        await offlineStore.removeQueuedOp(item.id);
        result.synced += 1;
      } catch (err) {
        if (err instanceof ApiConflictError) {
          try {
            const server = err.currentPage;
            const copyTitle = `${item.title || server.title || '无标题'}（离线副本）`;
            const copy = await api.createPage({ parentId: server.parentId, title: copyTitle, icon: server.icon });
            await api.applyPageOps(copy.id, {
              title: copyTitle,
              operations: operationsForCopy(item.operations),
              summary: '保留离线草稿（与线上版本冲突）',
            });
            await offlineStore.removeQueuedOp(item.id);
            result.conflictCopies += 1;
          } catch {
            result.pending = items.length - i;
            break;
          }
        } else if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
          // Page was deleted permanently on the server; nothing left to sync into.
          await offlineStore.removeQueuedOp(item.id);
        } else {
          result.pending = items.length - i;
          break;
        }
      }
    }
    return result;
  })().finally(() => {
    running = null;
  });
  return running;
}
