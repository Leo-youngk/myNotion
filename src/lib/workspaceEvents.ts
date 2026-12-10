import type { BootstrapPayload, WorkspaceEvent } from '../types/workspace';

const upsert = <T extends { id: string }>(items: T[], item: T) => {
  const index = items.findIndex(({ id }) => id === item.id);
  if (index < 0) return [...items, item];
  const copy = items.slice();
  copy[index] = item;
  return copy;
};

const sameFields = (a: object, b: object) => {
  if (a === b) return true;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) if (left[key] !== right[key]) return false;
  return true;
};

/**
 * Keeps the previous list (and the previous item objects) when an event batch did not change them, so
 * memoized rows and `useMemo` consumers skip work. Changed lists still reuse every unchanged item.
 */
export function reuseUnchanged<T extends object>(previous: readonly T[], next: T[], keyOf: (item: T) => string): T[] {
  if (previous === next) return next;
  const before = new Map<string, T>();
  for (const item of previous) before.set(keyOf(item), item);
  let identical = previous.length === next.length;
  const merged = next.map((item, index) => {
    const old = before.get(keyOf(item));
    const kept = old && sameFields(old, item) ? old : item;
    if (identical && kept !== previous[index]) identical = false;
    return kept;
  });
  return identical ? (previous as T[]) : merged;
}

export function applyWorkspaceEvents(data: BootstrapPayload, events: WorkspaceEvent[], cursor: number): BootstrapPayload {
  const next = { ...data, eventCursor: cursor };
  for (const event of events) {
    if ('page' in event) {
      const page = event.page;
      const current = next.pages.find((item) => item.id === page.id) ?? next.trashedPages.find((item) => item.id === page.id);
      if (current && current.revision > page.revision) continue;
      if (page.deletedAt) {
        next.pages = next.pages.filter((item) => item.id !== page.id);
        next.trashedPages = upsert(next.trashedPages, page).sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || ''));
        next.recent = next.recent.filter((item) => item.kind !== 'page' || item.targetId !== page.id);
      } else {
        next.pages = upsert(next.pages, page).sort((a, b) => a.orderKey - b.orderKey || a.createdAt.localeCompare(b.createdAt));
        next.trashedPages = next.trashedPages.filter((item) => item.id !== page.id);
        if (current && (current.title !== page.title || current.icon !== page.icon)) {
          next.recent = next.recent.map((item) => item.kind === 'page' && item.targetId === page.id ? { ...item, title: page.title || '无标题', icon: page.icon } : item);
        }
      }
    } else if (event.type === 'page.deleted') {
      next.pages = next.pages.filter((page) => page.id !== event.entityId);
      next.trashedPages = next.trashedPages.filter((page) => page.id !== event.entityId);
      next.recent = next.recent.filter((item) => item.kind !== 'page' || item.targetId !== event.entityId);
    } else if (event.type === 'thread.updated') {
      next.threads = upsert(next.threads, event.thread).sort(
        (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)
      );
      next.recent = next.recent.map((item) => item.kind === 'thread' && item.targetId === event.entityId ? { ...item, title: event.thread.title } : item);
    } else if (event.type === 'thread.deleted') {
      next.threads = next.threads.filter((item) => item.id !== event.entityId);
      next.recent = next.recent.filter((item) => item.kind !== 'thread' || item.targetId !== event.entityId);
    } else if (event.type === 'agent.updated') {
      next.agents = upsert(next.agents, event.agent);
    } else if (event.type === 'agent.deleted') {
      next.agents = next.agents.filter((item) => item.id !== event.entityId);
    } else if (event.type === 'project.updated') {
      next.projects = upsert(next.projects || [], event.project).sort(
        (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt)
      );
    } else if (event.type === 'project.deleted') {
      next.projects = (next.projects || []).filter((item) => item.id !== event.entityId);
    } else if (event.type === 'preset.updated') {
      next.rulePresets = upsert(next.rulePresets || [], event.preset);
    } else if (event.type === 'preset.deleted') {
      next.rulePresets = (next.rulePresets || []).filter((item) => item.id !== event.entityId);
    } else if (event.type === 'style.updated') {
      next.outputStyles = upsert(next.outputStyles || [], event.style);
    } else if (event.type === 'style.deleted') {
      next.outputStyles = (next.outputStyles || []).filter((item) => item.id !== event.entityId);
    } else if (event.type === 'settings.updated') {
      Object.assign(next, event.settings);
    } else if (event.type === 'recent.updated') {
      const activePages = new Map(next.pages.map((p) => [p.id, p]));
      const activeThreads = new Map(next.threads.map((t) => [t.id, t]));
      next.recent = event.recent.flatMap((item) => {
        if (item.kind === 'page') {
          const p = activePages.get(item.targetId);
          return p ? [{ ...item, title: p.title || '无标题', icon: p.icon }] : [];
        }
        const t = activeThreads.get(item.targetId);
        return t ? [{ ...item, title: t.title || '新对话' }] : [];
      });
    }
  }
  next.pages = reuseUnchanged(data.pages, next.pages, (page) => page.id);
  next.trashedPages = reuseUnchanged(data.trashedPages, next.trashedPages, (page) => page.id);
  next.threads = reuseUnchanged(data.threads, next.threads, (thread) => thread.id);
  next.agents = reuseUnchanged(data.agents, next.agents, (agent) => agent.id);
  next.recent = reuseUnchanged(data.recent, next.recent, (item) => `${item.kind}:${item.targetId}`);
  return next;
}
