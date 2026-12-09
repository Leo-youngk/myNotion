import type { WorkspaceChange, WorkspaceEvent } from '../../src/types/workspace';
import { normalizeAiAvatarId } from '../../src/lib/aiAvatar';
import type { WorkspaceDatabase } from './seed';

export type WorkspaceField = keyof WorkspaceDatabase;
type Unsequenced<T> = T extends unknown ? Omit<T, 'seq'> : never;
type Change = Unsequenced<WorkspaceChange>;
type EventContext = Pick<WorkspaceEvent, 'source' | 'operationId'>;

export class WorkspaceEvents {
  private snapshots = new Map<string, string>();

  constructor(db: WorkspaceDatabase) {
    this.capture(db, new Set(['pages', 'threads', 'agents', 'projects', 'rulePresets', 'outputStyles', 'attachments', 'theme', 'globalRules', 'recent']));
  }

  append(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>, context: EventContext, entities?: ReadonlyMap<WorkspaceField, ReadonlySet<string>>): WorkspaceEvent[] {
    const changes = this.capture(db, fields, entities);
    if (!changes.length) return [];
    let cursor = db.eventCursor ?? 0;
    const events: WorkspaceEvent[] = changes.map((change) => ({ ...change, ...context, seq: ++cursor }));
    db.eventCursor = cursor;
    db.workspaceEvents = [...(db.workspaceEvents || []), ...events].slice(-1024);
    return events;
  }

  private capture(db: WorkspaceDatabase, fields: ReadonlySet<WorkspaceField>, entities?: ReadonlyMap<WorkspaceField, ReadonlySet<string>>): Change[] {
    const changes: Change[] = [];
    const diff = <T extends { id: string }>(
      prefix: string,
      records: T[],
      update: (item: T, previous?: T) => Change,
      remove: (item: T) => Change,
    ) => {
      const seen = new Set<string>();
      const field = ({
        'page:': 'pages',
        'thread:': 'threads',
        'agent:': 'agents',
        'project:': 'projects',
        'preset:': 'rulePresets',
        'style:': 'outputStyles',
        'attachment:': 'attachments',
      } as const)[prefix as 'page:'];
      const hint = entities?.get(field);
      for (const item of records) {
        const key = prefix + item.id;
        seen.add(key);
        const prior = this.snapshots.get(key);
        if (hint && prior !== undefined && !hint.has(item.id)) continue;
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
    if (fields.has('threads')) {
      diff('thread:', db.threads, (thread) => ({ type: 'thread.updated', entityId: thread.id, thread }),
        (thread) => ({ type: 'thread.deleted', entityId: thread.id }));
    }
    if (fields.has('agents')) {
      diff('agent:', db.agents, (agent) => ({ type: 'agent.updated', entityId: agent.id, agent }),
        (agent) => ({ type: 'agent.deleted', entityId: agent.id }));
    }
    if (fields.has('projects')) {
      diff('project:', db.projects || [], (project) => ({ type: 'project.updated', entityId: project.id, project }),
        (project) => ({ type: 'project.deleted', entityId: project.id }));
    }
    if (fields.has('rulePresets')) {
      diff('preset:', db.rulePresets || [], (preset) => ({ type: 'preset.updated', entityId: preset.id, preset }),
        (preset) => ({ type: 'preset.deleted', entityId: preset.id }));
    }
    if (fields.has('outputStyles')) {
      diff('style:', db.outputStyles || [], (style) => ({ type: 'style.updated', entityId: style.id, style }),
        (style) => ({ type: 'style.deleted', entityId: style.id }));
    }
    if (fields.has('attachments')) {
      diff('attachment:', db.attachments.map(({ id, parseStatus, parseError }) => ({ id, parseStatus, parseError })),
        ({ id }) => ({ type: 'attachment.updated', entityId: id }), ({ id }) => ({ type: 'attachment.updated', entityId: id }));
    }
    if (fields.has('theme') || fields.has('defaultModelRef') || fields.has('fastModelRef') || fields.has('aiAvatar') || fields.has('globalRules')) {
      changes.push({ type: 'settings.updated', entityId: 'workspace', settings: {
        theme: db.theme,
        globalRules: db.globalRules ?? '',
        defaultModelRef: db.defaultModelRef,
        fastModelRef: db.fastModelRef || '',
        aiAvatar: normalizeAiAvatarId(db.aiAvatar),
      } });
    }
    if (fields.has('recent')) {
      const activePages = new Map(db.pages.filter((p) => !p.deletedAt).map((p) => [p.id, p]));
      const threads = new Map(db.threads.map((t) => [t.id, t]));
      const hydrated = db.recent.flatMap((r) => {
        if (r.kind === 'page') {
          const p = activePages.get(r.targetId);
          return p ? [{ ...r, title: p.title || '无标题', icon: p.icon }] : [];
        }
        const t = threads.get(r.targetId);
        return t ? [{ ...r, title: t.title || '新对话', icon: null }] : [];
      }).sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
      changes.push({ type: 'recent.updated', entityId: 'workspace', recent: hydrated });
    }
    return changes;
  }
}
