import { useSyncExternalStore } from 'react';
import type { Page } from '../types/workspace';

/**
 * Tiny global registry of workspace pages so editor node views (mentions, sub-page rows)
 * can show live titles/icons without threading props through BlockNote's schema.
 */
let pagesById = new Map<string, Pick<Page, 'id' | 'title' | 'icon'>>();
const listeners = new Set<() => void>();

export function setRegisteredPages(pages: Pick<Page, 'id' | 'title' | 'icon'>[]): void {
  const next = new Map(pages.map((page) => {
    const previous = pagesById.get(page.id);
    return [page.id, previous?.title === page.title && previous.icon === page.icon ? previous : { id: page.id, title: page.title, icon: page.icon }] as const;
  }));
  if (next.size === pagesById.size && [...next].every(([id, page]) => pagesById.get(id) === page)) return;
  pagesById = next;
  for (const l of listeners) l();
}

export function getRegisteredPages(): Pick<Page, 'id' | 'title' | 'icon'>[] {
  return Array.from(pagesById.values());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useRegisteredPage(pageId: string): Pick<Page, 'id' | 'title' | 'icon'> | undefined {
  return useSyncExternalStore(
    subscribe,
    () => pagesById.get(pageId),
    () => pagesById.get(pageId)
  );
}

/** Fired by the AI chat when an agent tool wrote to a page, so an open editor can refresh. */
export const PAGE_UPDATED_EVENT = 'mynotion:page-updated';

/** Editor listens for this to insert AI chat output at the cursor; sets detail.handled = true. */
export const INSERT_MARKDOWN_EVENT = 'mynotion:insert-markdown';

/** Editor node views request navigation through this DOM event. */
export const OPEN_PAGE_EVENT = 'mynotion:open-page';

export function requestOpenPage(pageId: string): void {
  window.dispatchEvent(new CustomEvent<string>(OPEN_PAGE_EVENT, { detail: pageId }));
}

export const OPEN_BLOCK_EVENT = 'mynotion:open-block';
const blockTargets = new Map<string, string>();
export function requestBlockNavigation(pageId: string, blockId: string) {
  blockTargets.set(pageId, blockId);
  window.dispatchEvent(new Event(OPEN_BLOCK_EVENT));
}
export function consumeBlockNavigation(pageId: string): string | undefined {
  const blockId = blockTargets.get(pageId);
  blockTargets.delete(pageId);
  return blockId;
}
