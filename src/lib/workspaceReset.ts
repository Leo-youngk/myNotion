import { offlineStore } from './offlineStore';
import { clearPageSyncSessions, quarantineLocalPageDrafts, unsyncedDraftKeys } from './offlineSync';
import { pageCache, threadCache } from './workspaceCache';
import { clearPagePresentations } from './pagePresentation';

/** Reset cached views only after every unacknowledged edit has a durable recovery copy. */
export async function resetAfterCloudRestore(): Promise<void> {
  await quarantineLocalPageDrafts();
  clearPageSyncSessions();
  const keep = await unsyncedDraftKeys();
  await offlineStore.clearPrivate(keep);
  pageCache.clear();
  threadCache.clear();
  clearPagePresentations();
}
