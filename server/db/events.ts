import type { WorkspaceChange, WorkspaceEvent } from '../../src/types/workspace';
import type { WorkspaceDatabase } from './seed';

export type WorkspaceField = keyof WorkspaceDatabase;
type Unsequenced<T> = T extends unknown ? Omit<T, 'seq'> : never;
type Change = Unsequenced<WorkspaceChange>;
type EventContext = Pick<WorkspaceEvent, 'source' | 'operationId'>;

export class WorkspaceEvents {
  private snapshots = new Map<string, string>();

  constructor(db: WorkspaceDatabase) {
    this.capture(db, new Set(['pages', 'blocks', 'threads', 'agents', 'attachments', 'theme', 'recent']));
  }

  append(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>, context: EventContext) {
    const changes = this.capture(db, fields);
    if (!changes.length) return;
    let cursor = db.eventCursor ?? 0;
    const events: WorkspaceEvent[] = changes.map((change) => ({ ...change, ...context, seq: ++cursor }));
    db.eventCursor = cursor;
    db.workspaceEvents = [...(db.workspaceEvents || []), ...events].slice(-1024);
  }

  private capture(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>): Change[] {
    const changes: Change[] = [];
    const diff = <T extends { id: string }>(
      prefix: string,
      records: T[],
      update: (item: T, previous?: T) => Change,
      remove: (item: T) => Change,
    ) => {
      const seen = new Set<string>();
      for (const item of records) {
        const key = prefix + item.id;
        seen.add(key);
        const prior = this.snapshots.get(key);
        const json = JSON.stringify(item);
        if (prior === json) continue;
        this.snapshots.set(key, json);
        changes.push(update(JSON.parse(json) as T, prior ? JSON.parse(prior) as T : undefined));
      }
      for (const [key, value] of this.snapshots) {
        if (!key.startsWith(prefix) || seen.has(key)) continue;
        changes.push(remove(JSON.parse(value) as T));
        this.snapshots.delete(key);
      }
    };
    if (fields.has('pages')) {
      diff('page:', db.pages, (page, prior) => ({
        type: !prior ? 'page.created' : page.deletedAt && !prior.deletedAt ? 'page.trashed'
          : !page.deletedAt && prior.deletedAt ? 'page.restored' : page.parentId !== prior.parentId ? 'page.moved' : 'page.updated',
        entityId: page.id, revision: page.revision, page,
      }), (page) => ({ type: 'page.deleted', entityId: page.id }));
    }
    if (fields.has('blocks')) {
      const revisions = new Map(db.pages.map((page) => [page.id, page.revision]));
      const event = (block: WorkspaceDatabase['blocks'][number], type: 'block.created' | 'block.updated' | 'block.deleted'): Change => ({
        type, entityId: block.id, pageId: block.pageId, revision: revisions.get(block.pageId) || 0,
      });
      diff('block:', db.blocks, (block, prior) => event(block, prior ? 'block.updated' : 'block.created'), (block) => event(block, 'block.deleted'));
    }
    if (fields.has('threads')) {
      diff('thread:', db.threads, (thread) => ({ type: 'thread.updated', entityId: thread.id, thread }),
        (thread) => ({ type: 'thread.deleted', entityId: thread.id }));
    }
    if (fields.has('agents')) {
      diff('agent:', db.agents, (agent) => ({ type: 'agent.updated', entityId: agent.id, agent }),
        (agent) => ({ type: 'agent.deleted', entityId: agent.id }));
    }
    if (fields.has('attachments')) {
      diff('attachment:', db.attachments.map(({ id, parseStatus, parseError }) => ({ id, parseStatus, parseError })),
        ({ id }) => ({ type: 'attachment.updated', entityId: id }), ({ id }) => ({ type: 'attachment.updated', entityId: id }));
    }
    if (fields.has('theme') || fields.has('defaultModelRef') || fields.has('fastModelRef')) {
      changes.push({ type: 'settings.updated', entityId: 'workspace', settings: {
        theme: db.theme, defaultModelRef: db.defaultModelRef, fastModelRef: db.fastModelRef || '',
      } });
    }
    if (fields.has('recent')) changes.push({ type: 'recent.updated', entityId: 'workspace', recent: db.recent.slice() });
    return changes;
  }
}
