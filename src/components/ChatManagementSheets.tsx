import React, { useEffect, useState } from 'react';
import { Edit3, ExternalLink, FolderKanban, Pin, Plus, Trash2 } from 'lucide-react';
import type { AgentCapabilityProfile, ChatThread, PersonalAgent, WorkspaceProject } from '../types/workspace';
import { ActionSheet } from './ActionSheet';
import { AgentAvatarBadge, AiCompanionAvatar } from './NotionIcons';
import { AI_AVATAR_CATALOG, formatAgentAvatarIcon, parseAgentAvatarIcon } from '../lib/aiAvatar';
import { isYoutubeEnabledForAgent } from '../lib/youtube';

const rowClass = 'w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors';
const fieldClass = 'w-full h-11 px-3.5 rounded-xl bg-[var(--surface-tile)] text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none';

export interface ThreadActionHandlers {
  onRename: (thread: ChatThread, title: string) => Promise<void> | void;
  onTogglePin: (thread: ChatThread) => Promise<void> | void;
  onDelete: (thread: ChatThread) => Promise<void> | void;
  onMoveToProject?: (thread: ChatThread, projectId: string | null) => Promise<void> | void;
  onOpenLinkedPage?: (pageId: string) => void;
}

/** One sheet for every place a conversation is listed: rename, pin, move between projects, delete. */
export function ThreadActionsSheet({ thread, projects = [], onClose, ...handlers }: ThreadActionHandlers & {
  thread: ChatThread | null;
  projects?: WorkspaceProject[];
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'actions' | 'rename' | 'delete' | 'move'>('actions');
  const [title, setTitle] = useState('');
  useEffect(() => {
    if (!thread) return;
    setMode('actions');
    setTitle(thread.title || '');
  }, [thread]);
  const close = () => { setMode('actions'); onClose(); };
  const current = thread;
  return (
    <>
      <ActionSheet open={Boolean(current) && mode === 'actions'} title={current?.title || '对话'} onClose={close}>
        {current && (
          <div className="space-y-0.5 px-1 pb-1">
            <button type="button" className={rowClass} onClick={() => setMode('rename')}>
              <Edit3 className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>重命名</span>
            </button>
            <button type="button" className={rowClass} onClick={() => { void handlers.onTogglePin(current); close(); }}>
              <Pin className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
              <span>{current.pinned ? '取消置顶' : '置顶对话'}</span>
            </button>
            {handlers.onMoveToProject && (
              <button type="button" className={rowClass} onClick={() => setMode('move')}>
                <FolderKanban className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
                <span>{current.projectId ? '移到其他项目' : '移到项目'}</span>
              </button>
            )}
            {current.linkedPageId && handlers.onOpenLinkedPage && (
              <button type="button" className={rowClass} onClick={() => { const id = current.linkedPageId!; close(); handlers.onOpenLinkedPage?.(id); }}>
                <ExternalLink className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
                <span>打开关联页面</span>
              </button>
            )}
            <div className="my-1.5 border-t border-[var(--border-hairline)]" />
            <button type="button" className={rowClass + ' !text-red-500'} onClick={() => setMode('delete')}>
              <Trash2 className="w-[18px] h-[18px]" />
              <span>删除对话</span>
            </button>
          </div>
        )}
      </ActionSheet>

      <ActionSheet open={Boolean(current) && mode === 'rename'} title="重命名对话" autoFocusInput onClose={close}>
        <form
          className="p-2 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const next = title.trim();
            if (!current || !next) return;
            void handlers.onRename(current, next);
            close();
          }}
        >
          <input type="text" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="对话标题" aria-label="对话标题" className={fieldClass} />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="h-10 px-4 rounded-full text-[14.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">取消</button>
            <button type="submit" disabled={!title.trim()} className="h-10 px-5 rounded-full text-[14.5px] font-medium bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-40">保存</button>
          </div>
        </form>
      </ActionSheet>

      <ActionSheet open={Boolean(current) && mode === 'move'} title="移到项目" subtitle="对话将按目标项目的指令和权限继续" onClose={close}>
        {current && (
          <div className="space-y-0.5 px-1 pb-1">
            {current.projectId && (
              <button type="button" className={rowClass} onClick={() => { void handlers.onMoveToProject?.(current, null); close(); }}>
                <span className="w-[18px]" />
                <span>移出项目</span>
              </button>
            )}
            {projects.filter((project) => project.id !== current.projectId).map((project) => (
              <button key={project.id} type="button" className={rowClass} onClick={() => { void handlers.onMoveToProject?.(current, project.id); close(); }}>
                <FolderKanban className="w-[18px] h-[18px] text-[var(--text-secondary)]" />
                <span className="truncate">{project.name}</span>
              </button>
            ))}
            {projects.length === 0 && <p className="px-3 py-4 text-[14px] text-[var(--text-tertiary)]">还没有项目</p>}
          </div>
        )}
      </ActionSheet>

      <ActionSheet open={Boolean(current) && mode === 'delete'} title="删除这条对话？" subtitle="删除后无法恢复，对话中 AI 做过的修改仍会保留" onClose={close}>
        <div className="p-2 flex justify-end gap-2">
          <button type="button" onClick={close} className="h-10 px-4 rounded-full text-[14.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">取消</button>
          <button type="button" onClick={() => { if (current) void handlers.onDelete(current); close(); }} className="h-10 px-5 rounded-full text-[14.5px] font-medium bg-red-500 text-white">删除</button>
        </div>
      </ActionSheet>
    </>
  );
}

export interface AgentDraft {
  id?: string;
  name: string;
  icon: string;
  description: string;
  instructions: string;
  defaultScope: 'workspace' | 'page';
  capabilityProfile?: AgentCapabilityProfile;
  enableYoutube?: boolean;
}

/** Pick, create, edit and delete AI assistants (the entry point the old Chats tab used to host). */
export function AgentManagerSheet({ open, agents, activeAgentId, onClose, onPick, onSave, onDelete }: {
  open: boolean;
  agents: PersonalAgent[];
  activeAgentId?: string;
  onClose: () => void;
  onPick: (agent: PersonalAgent) => void;
  onSave: (agent: AgentDraft) => Promise<void>;
  onDelete: (agent: PersonalAgent) => Promise<void>;
}) {
  const [editing, setEditing] = useState<Partial<PersonalAgent> | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<PersonalAgent | null>(null);
  useEffect(() => { if (!open) { setEditing(null); setConfirmDelete(null); } }, [open]);
  const profileOf = (agent: Partial<PersonalAgent>) => agent.capabilityProfile || (agent.id === 'agent-deep-chat' ? 'dialogue_notes' : agent.id ? 'workspace_admin' : 'dialogue_notes');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing?.name?.trim() || saving) return;
    setSaving(true);
    try {
      await onSave({
        id: editing.id, name: editing.name.trim(), icon: editing.icon?.trim() || '✦',
        description: editing.description?.trim() || '', instructions: editing.instructions?.trim() || '',
        defaultScope: editing.defaultScope || 'workspace', capabilityProfile: profileOf(editing),
        enableYoutube: isYoutubeEnabledForAgent({ id: editing.id || '', name: editing.name.trim(), enableYoutube: editing.enableYoutube }),
      });
      setEditing(null);
    } catch {
      // The parent shows the error and keeps the form open.
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <ActionSheet
        open={open && !confirmDelete}
        title={editing ? (editing.id ? '编辑 AI 助手' : '新建 AI 助手') : 'AI 助手'}
        subtitle={editing ? undefined : '切换后在当前对话中生效'}
        onClose={() => (editing ? setEditing(null) : onClose())}
      >
        {editing ? (
          <form onSubmit={submit} className="p-2 space-y-3">
            <div className="flex gap-2">
              {parseAgentAvatarIcon(editing.icon).kind === 'emoji' ? (
                <input type="text" value={editing.icon || ''} aria-label="AI 助手图标" placeholder="图标"
                  onChange={(event) => setEditing({ ...editing, icon: event.target.value })}
                  className="w-14 h-11 px-2 text-center rounded-xl bg-[var(--surface-tile)] focus:outline-none" />
              ) : (
                <div className="shrink-0 w-12 h-11 rounded-xl bg-[var(--surface-tile)] flex items-center justify-center"><AgentAvatarBadge icon={editing.icon} size={28} /></div>
              )}
              <input type="text" required value={editing.name || ''} aria-label="AI 助手名称" placeholder="名称，例如：英文翻译"
                onChange={(event) => setEditing({ ...editing, name: event.target.value })} className={fieldClass + ' flex-1 min-w-0'} />
            </div>
            <div className="grid grid-cols-9 gap-1.5" role="radiogroup" aria-label="选择助手头像">
              {AI_AVATAR_CATALOG.map((item) => {
                const token = formatAgentAvatarIcon(item.id);
                const selected = editing.icon === token;
                return (
                  <button key={item.id} type="button" role="radio" aria-checked={selected} aria-label={item.name} title={item.name}
                    onClick={() => setEditing({ ...editing, icon: token })}
                    className={`aspect-square rounded-full flex items-center justify-center transition-transform ${selected ? 'ring-2 ring-[var(--accent-brand)] ring-offset-2 ring-offset-[var(--surface-composer)]' : 'opacity-85 hover:opacity-100'}`}>
                    <AiCompanionAvatar avatar={item.id} size={30} />
                  </button>
                );
              })}
            </div>
            <input type="text" value={editing.description || ''} aria-label="AI 助手简介" placeholder="一句话说明用途（可选）"
              onChange={(event) => setEditing({ ...editing, description: event.target.value })} className={fieldClass} />
            <textarea rows={4} value={editing.instructions || ''} aria-label="回答要求" placeholder="可选：告诉它怎么回答，例如「简短、用中文」"
              onChange={(event) => setEditing({ ...editing, instructions: event.target.value })}
              className="w-full p-3.5 rounded-xl bg-[var(--surface-tile)] text-[15px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none resize-none" />
            <div className="flex items-center justify-between gap-3">
              <label className="shrink-0 text-[14px] text-[var(--text-secondary)]">允许它做什么</label>
              <select value={profileOf(editing)} disabled={Boolean(editing.isDefault)}
                onChange={(event) => setEditing({ ...editing, capabilityProfile: event.target.value as AgentCapabilityProfile })}
                className="min-w-0 max-w-[240px] h-9 px-3 rounded-lg bg-[var(--surface-tile)] text-[13.5px] disabled:opacity-60">
                <option value="workspace_admin">可以修改所有页面</option>
                <option value="dialogue_notes">只能新建笔记</option>
              </select>
            </div>
            <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
              <span className="text-[14px] text-[var(--text-primary)]">YouTube 视频原文解读</span>
              <input type="checkbox" className="w-5 h-5 accent-[var(--accent-brand)]"
                checked={isYoutubeEnabledForAgent({ id: editing.id || '', name: editing.name || '', enableYoutube: editing.enableYoutube })}
                onChange={(event) => setEditing({ ...editing, enableYoutube: event.target.checked })} />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={saving} onClick={() => setEditing(null)} className="h-10 px-4 rounded-full text-[14px] text-[var(--text-secondary)] disabled:opacity-40">返回</button>
              <button type="submit" disabled={saving} className="h-10 px-5 rounded-full text-[14px] font-medium bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-40">{saving ? '正在保存…' : '保存'}</button>
            </div>
          </form>
        ) : (
          <div className="p-1 space-y-1">
            {agents.map((agent) => (
              <div key={agent.id} className="flex items-center gap-2 p-1.5 rounded-xl hover:bg-[var(--surface-hover)]">
                <button type="button" onClick={() => onPick(agent)} className="flex-1 min-w-0 flex items-center gap-3 text-left p-1">
                  <span className="shrink-0 w-9 h-9 rounded-full bg-[var(--surface-tile)] flex items-center justify-center"><AgentAvatarBadge icon={agent.icon} size={28} /></span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="text-[15px] font-medium text-[var(--text-primary)] truncate">{agent.name}</span>
                      {agent.id === activeAgentId && <span className="shrink-0 text-[11.5px] text-[var(--accent-brand)]">当前</span>}
                    </span>
                    <span className="block text-[12.5px] text-[var(--text-tertiary)] truncate">
                      {agent.description || (profileOf(agent) === 'dialogue_notes' ? '只能新建笔记' : '可以修改所有页面')}
                    </span>
                  </span>
                </button>
                <button type="button" onClick={() => setEditing(agent)} aria-label={`编辑 AI 助手 ${agent.name}`}
                  className="shrink-0 h-9 px-2.5 rounded-lg text-[13px] text-[var(--text-secondary)] hover:bg-[var(--surface-pressed)]">编辑</button>
                {!agent.isDefault && !['agent-deep-chat', 'agent-deep-read'].includes(agent.id) && (
                  <button type="button" onClick={() => setConfirmDelete(agent)} aria-label={`删除 AI 助手 ${agent.name}`}
                    className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-red-500 hover:bg-red-500/10"><Trash2 className="w-4 h-4" /></button>
                )}
              </div>
            ))}
            <button type="button"
              onClick={() => setEditing({ name: '', icon: 'notion-ai', description: '', instructions: '', defaultScope: 'workspace', capabilityProfile: 'dialogue_notes', enableYoutube: false })}
              className="mt-2 w-full min-h-[46px] px-3 rounded-xl flex items-center justify-center gap-2 text-[15px] font-medium bg-[var(--surface-tile)] text-[var(--text-primary)] hover:bg-[var(--surface-pressed)]">
              <Plus className="w-4 h-4" />
              <span>新建 AI 助手</span>
            </button>
          </div>
        )}
      </ActionSheet>
      <ActionSheet open={open && Boolean(confirmDelete)} title={`删除「${confirmDelete?.name || ''}」？`} subtitle="使用它的对话会改用默认助手" onClose={() => setConfirmDelete(null)}>
        <div className="p-2 flex justify-end gap-2">
          <button type="button" onClick={() => setConfirmDelete(null)} className="h-10 px-4 rounded-full text-[14.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">取消</button>
          <button type="button" onClick={async () => { const target = confirmDelete; setConfirmDelete(null); if (target) await onDelete(target).catch(() => {}); }}
            className="h-10 px-5 rounded-full text-[14.5px] font-medium bg-red-500 text-white">删除</button>
        </div>
      </ActionSheet>
    </>
  );
}
