import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Edit3,
  ExternalLink,
  MoreHorizontal,
  Pin,
  Plus,
  Trash2,
} from 'lucide-react';
import type { AgentCapabilityProfile, ChatThread, PersonalAgent } from '../types/workspace';
import { groupThreadsByDate } from '../lib/workspaceLogic';
import { threadCache } from '../lib/workspaceCache';
import { usePersistedScroll } from '../lib/hooks';
import { NotionAiAvatar, NotionAllAgentsIcon } from './NotionIcons';
import { ActionSheet } from './ActionSheet';

interface ChatsViewProps {
  threads: ChatThread[];
  agents: PersonalAgent[];
  activeThreadId: string | null;
  onOpenThread: (threadId: string) => void;
  onStartNewChat: (agentId?: string) => void;
  onOpenLinkedPage: (pageId: string) => void;
  onRenameThread: (threadId: string, title: string) => void;
  onTogglePinThread: (thread: ChatThread) => void;
  onDeleteThread: (threadId: string) => void;
  onSaveAgent: (agent: {
    id?: string;
    name: string;
    icon: string;
    description: string;
    instructions: string;
    defaultScope: 'workspace' | 'page';
    capabilityProfile?: AgentCapabilityProfile;
  }) => Promise<void>;
  onDeleteAgent: (agentId: string) => Promise<void>;
}

export const ChatsView = memo(function ChatsView({
  threads,
  agents,
  activeThreadId,
  onOpenThread,
  onStartNewChat,
  onOpenLinkedPage,
  onRenameThread,
  onTogglePinThread,
  onDeleteThread,
  onSaveAgent,
  onDeleteAgent,
}: ChatsViewProps) {
  const [actionThread, setActionThread] = useState<ChatThread | null>(null);
  const [renamingThread, setRenamingThread] = useState<ChatThread | null>(null);
  const [renameText, setRenameText] = useState('');
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [editingAgent, setEditingAgent] = useState<Partial<PersonalAgent> | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);
  const longPressTimer = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressFiredRef = useRef(false);
  const { ref: scrollRef, onScroll } = usePersistedScroll<HTMLDivElement>('notion_scroll_chats');

  const grouped = useMemo(() => groupThreadsByDate(threads), [threads]);
  const defaultAgent = agents.find((a) => a.isDefault) || agents[0];
  const deepChatAgent = agents.find(
    (a) => a.id !== defaultAgent?.id && (a.id === 'agent-deep-chat' || a.capabilityProfile === 'dialogue_notes'),
  );

  const cancelLongPress = () => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
    longPressOriginRef.current = null;
  };

  useEffect(() => () => cancelLongPress(), []);

  const startLongPress = (thread: ChatThread, e: React.TouchEvent) => {
    cancelLongPress();
    if (e.touches.length !== 1) return;
    longPressFiredRef.current = false;
    longPressOriginRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    longPressTimer.current = window.setTimeout(() => {
      longPressTimer.current = null;
      longPressOriginRef.current = null;
      longPressFiredRef.current = true;
      setActionThread(thread);
    }, 480);
  };

  const handleLongPressMove = (e: React.TouchEvent) => {
    const origin = longPressOriginRef.current;
    if (!origin || e.touches.length !== 1) {
      cancelLongPress();
      return;
    }
    const dx = e.touches[0].clientX - origin.x;
    const dy = e.touches[0].clientY - origin.y;
    if (Math.hypot(dx, dy) > 10) cancelLongPress();
  };

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingThread || !renameText.trim()) return;
    onRenameThread(renamingThread.id, renameText.trim());
    setRenamingThread(null);
  };

  const handleAgentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAgent?.name?.trim() || savingAgent) return;
    setSavingAgent(true);
    try {
      await onSaveAgent({
        id: editingAgent.id,
        name: editingAgent.name.trim(),
        icon: editingAgent.icon?.trim() || '✦',
        description: editingAgent.description?.trim() || '',
        instructions: editingAgent.instructions?.trim() || '',
        defaultScope: editingAgent.defaultScope || 'workspace',
        capabilityProfile:
          editingAgent.capabilityProfile || (editingAgent.id === 'agent-deep-chat' ? 'dialogue_notes' : 'workspace_admin'),
      });
      setEditingAgent(null);
    } catch {
      // Error toast is already displayed by parent handler; keep editor open so user can retry.
    } finally {
      setSavingAgent(false);
    }
  };

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="notion-scroll flex-1 px-3 sm:px-4"
      style={{
        paddingTop: 'calc(var(--safe-top) + 66px)',
        paddingBottom: 'calc(var(--dock-bottom) + 74px)',
      }}
    >
      {/* Agents section — Default Workspace Admin + Deep Dialogue + All Agents */}
      <section aria-label="代理" className="mb-5">
        <div className="px-2.5 py-1 text-[13px] font-medium tracking-[0.01em] text-[#8A8985] dark:text-[#8E8C87]">
          代理
        </div>
        <div>
          <button
            type="button"
            onClick={() => onStartNewChat(defaultAgent?.id)}
            className="notion-row w-full min-h-[44px] md:min-h-[36px] px-2.5 py-1.5 rounded-[11px] flex items-center gap-2.5 text-left hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
          >
            <span className="shrink-0 w-6 h-6 flex items-center justify-center">
              {defaultAgent?.icon && defaultAgent.icon !== 'notion-ai' ? (
                <span className="text-[17px] leading-none">{defaultAgent.icon}</span>
              ) : (
                <NotionAiAvatar size={23} className="shrink-0" />
              )}
            </span>
            <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] truncate flex-1">
              {defaultAgent?.name || '工作区总控'}
            </span>
            <span className="text-[12px] text-[#8A8985] dark:text-[#8E8C87] shrink-0">默认</span>
          </button>

          {deepChatAgent && (
            <button
              type="button"
              onClick={() => onStartNewChat(deepChatAgent.id)}
              className="notion-row w-full min-h-[44px] md:min-h-[36px] px-2.5 py-1.5 rounded-[11px] flex items-center gap-2.5 text-left hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
            >
              <span className="shrink-0 w-6 h-6 flex items-center justify-center text-[17px] leading-none">
                {deepChatAgent.icon === 'notion-ai' ? (
                  <NotionAiAvatar size={23} className="shrink-0" />
                ) : (
                  deepChatAgent.icon || '📚'
                )}
              </span>
              <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] truncate flex-1">
                {deepChatAgent.name}
              </span>
              <span className="text-[12px] text-[#8A8985] dark:text-[#8E8C87] shrink-0">自由对话 · 笔记</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowAllAgents(true)}
            className="notion-row w-full min-h-[44px] md:min-h-[36px] px-2.5 py-1.5 rounded-[11px] flex items-center gap-2.5 text-left hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
          >
            <span className="shrink-0 w-6 h-6 flex items-center justify-center text-[#8A8985] dark:text-[#ABA9A4]">
              <NotionAllAgentsIcon className="w-[18px] h-[18px]" />
            </span>
            <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB]">所有代理</span>
          </button>
        </div>
      </section>

      {/* Date-grouped conversation history (clean list rows, NO cards - Video 00:01, 01:55) */}
      {grouped.length === 0 ? (
        <p className="px-3 py-8 text-[14.5px] text-[#8A8985] dark:text-[#8E8C87]">
          还没有对话记录，点击下方“万事问 AI”开始新会话。
        </p>
      ) : (
        grouped.map((group) => (
          <section key={group.key} aria-label={group.label} className="mb-5">
            <div className="px-2.5 py-1 text-[13px] font-medium tracking-[0.01em] text-[#8A8985] dark:text-[#8E8C87]">
              {group.label}
            </div>
            <div>
              {group.threads.map((thread) => {
                const isSelected = activeThreadId === thread.id;
                const untitled = !thread.title.trim() || thread.title === '新对话';
                return (
                  <div
                    key={thread.id}
                    className={`group flex items-center min-h-[44px] md:min-h-[36px] rounded-[11px] transition-colors ${
                      isSelected
                        ? 'bg-black/[0.06] dark:bg-white/[0.085]'
                        : 'hover:bg-black/[0.036] dark:hover:bg-white/[0.045]'
                    }`}
                  >
                    <button
                      type="button"
                      onPointerEnter={() => threadCache.prefetch(thread.id)}
                      onPointerDown={() => threadCache.prefetch(thread.id)}
                      onTouchStart={(e) => startLongPress(thread, e)}
                      onTouchEnd={cancelLongPress}
                      onTouchMove={handleLongPressMove}
                      onTouchCancel={cancelLongPress}
                      onClick={() => {
                        if (longPressFiredRef.current) {
                          longPressFiredRef.current = false;
                          return;
                        }
                        onOpenThread(thread.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setActionThread(thread);
                      }}
                      className="notion-row flex-1 min-w-0 min-h-[44px] md:min-h-[36px] px-2.5 py-1.5 flex items-center gap-2 text-left rounded-[11px]"
                    >
                      {thread.pinned && (
                        <Pin className="w-3.5 h-3.5 shrink-0 text-[#8A8985] dark:text-[#ABA9A4]" />
                      )}
                      <span
                        className={`notion-ui-text truncate ${
                          untitled
                            ? 'text-[#9B9A97] dark:text-[#6E6D69]'
                            : 'text-[#191919] dark:text-[#EBEBEB]'
                        }`}
                      >
                        {thread.title.trim() || '新对话'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setActionThread(thread);
                      }}
                      aria-label={`更多操作：${thread.title}`}
                      className="notion-press shrink-0 w-8 h-8 mr-1 rounded-lg flex items-center justify-center text-[#C0BFBA] dark:text-[#656460] sm:text-[#8F8E8A] dark:sm:text-[#8E8C87] sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 hover:bg-black/[0.06] dark:hover:bg-white/[0.08] transition-opacity"
                    >
                      <MoreHorizontal className="w-[16px] h-[16px]" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}

      {/* Thread Actions Sheet */}
      <ActionSheet
        open={Boolean(actionThread)}
        title={actionThread?.title || '对话操作'}
        onClose={() => setActionThread(null)}
      >
        {actionThread && (
          <div className="space-y-0.5 px-1 pb-1">
            <button
              type="button"
              onClick={() => {
                setRenamingThread(actionThread);
                setRenameText(actionThread.title);
                setActionThread(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Edit3 className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
              <span>重命名</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onTogglePinThread(actionThread);
                setActionThread(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            >
              <Pin className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
              <span>{actionThread.pinned ? '取消置顶' : '置顶对话'}</span>
            </button>

            {actionThread.linkedPageId && (
              <button
                type="button"
                onClick={() => {
                  const pid = actionThread.linkedPageId!;
                  setActionThread(null);
                  onOpenLinkedPage(pid);
                }}
                className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              >
                <ExternalLink className="w-[18px] h-[18px] text-[#777773] dark:text-[#ABA9A4]" />
                <span>打开关联页面</span>
              </button>
            )}

            <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />

            <button
              type="button"
              onClick={() => {
                onDeleteThread(actionThread.id);
                setActionThread(null);
              }}
              className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-red-500 hover:bg-red-500/10"
            >
              <Trash2 className="w-[18px] h-[18px]" />
              <span>删除对话</span>
            </button>
          </div>
        )}
      </ActionSheet>

      {/* Rename Thread Sheet */}
      <ActionSheet
        open={Boolean(renamingThread)}
        title="重命名对话"
        onClose={() => setRenamingThread(null)}
      >
        <form onSubmit={handleRenameSubmit} className="p-2 space-y-3">
          <input
            type="text"
            value={renameText}
            onChange={(e) => setRenameText(e.target.value)}
            autoFocus
            placeholder="输入对话标题"
            className="w-full h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] text-[#272725] dark:text-[#EBEBEB] border border-black/[0.08] dark:border-white/[0.10] focus:outline-none focus:border-[#2383E2]"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setRenamingThread(null)}
              className="h-10 px-4 rounded-xl text-[14.5px] text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
            >
              取消
            </button>
            <button
              type="submit"
              className="h-10 px-5 rounded-xl text-[14.5px] font-medium bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919]"
            >
              保存
            </button>
          </div>
        </form>
      </ActionSheet>

      {/* All Personal Agents Sheet */}
      <ActionSheet
        open={showAllAgents}
        title="所有个人代理"
        subtitle="自定义你的专属 AI 角色与系统指令"
        onClose={() => {
          setShowAllAgents(false);
          setEditingAgent(null);
        }}
      >
        {editingAgent ? (
          <form onSubmit={handleAgentSubmit} className="p-2 space-y-3">
            <div className="flex gap-2">
              {editingAgent.icon === 'notion-ai' ? (
                <div
                  title="默认系统图标"
                  className="shrink-0 w-12 h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] flex items-center justify-center"
                >
                  <NotionAiAvatar size={24} />
                </div>
              ) : (
                <input
                  type="text"
                  value={editingAgent.icon || ''}
                  onChange={(e) => setEditingAgent({ ...editingAgent, icon: e.target.value })}
                  placeholder="图标"
                  aria-label="代理图标"
                  className="w-14 h-11 px-2 text-center rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
                />
              )}
              <input
                type="text"
                required
                value={editingAgent.name || ''}
                onChange={(e) => setEditingAgent({ ...editingAgent, name: e.target.value })}
                placeholder="代理名称（如：英文翻译助手）"
                aria-label="代理名称"
                className="flex-1 min-w-0 h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
              />
            </div>

            <input
              type="text"
              value={editingAgent.description || ''}
              onChange={(e) => setEditingAgent({ ...editingAgent, description: e.target.value })}
              placeholder="简短描述用途"
              aria-label="代理简介"
              className="w-full h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
            />

            <textarea
              rows={4}
              value={editingAgent.instructions || ''}
              onChange={(e) => setEditingAgent({ ...editingAgent, instructions: e.target.value })}
              placeholder="可选；留空则保持模型原生能力，不附加强制系统提示词"
              aria-label="代理系统指令"
              className="w-full p-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] resize-none"
            />

            <div className="space-y-2.5 pt-1">
              <div className="flex items-center justify-between gap-3">
                <label className="shrink-0 whitespace-nowrap text-[14px] text-[#777773] dark:text-[#ABA9A4]">能力权限</label>
                <select
                  value={editingAgent.capabilityProfile || (editingAgent.id === 'agent-deep-chat' ? 'dialogue_notes' : 'workspace_admin')}
                  disabled={Boolean(editingAgent.isDefault)}
                  onChange={(e) =>
                    setEditingAgent({
                      ...editingAgent,
                      capabilityProfile: e.target.value as AgentCapabilityProfile,
                    })
                  }
                  className="min-w-0 max-w-[240px] h-9 px-3 rounded-lg bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] text-[13.5px] disabled:opacity-60"
                >
                  <option value="workspace_admin">工作区总控（全部权限）</option>
                  <option value="dialogue_notes">自由对话（仅创建与排版笔记）</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-3">
                <label className="shrink-0 whitespace-nowrap text-[14px] text-[#777773] dark:text-[#ABA9A4]">默认上下文范围</label>
                <select
                  value={editingAgent.defaultScope || 'workspace'}
                  onChange={(e) =>
                    setEditingAgent({
                      ...editingAgent,
                      defaultScope: e.target.value as 'workspace' | 'page',
                    })
                  }
                  className="h-9 px-3 rounded-lg bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] text-[13.5px]"
                >
                  <option value="workspace">整个工作区</option>
                  <option value="page">当前页面</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={savingAgent}
                onClick={() => setEditingAgent(null)}
                className="h-10 px-4 rounded-xl text-[14px] text-[#777773] dark:text-[#ABA9A4] disabled:opacity-40"
              >
                返回
              </button>
              <button
                type="submit"
                disabled={savingAgent}
                className="h-10 px-5 rounded-xl text-[14px] font-medium bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] disabled:opacity-40"
              >
                {savingAgent ? '保存中…' : '保存代理'}
              </button>
            </div>
          </form>
        ) : (
          <div className="p-1 space-y-1">
            {agents.map((agent) => {
              const isDialogue = agent.capabilityProfile === 'dialogue_notes' || agent.id === 'agent-deep-chat';
              return (
                <div
                  key={agent.id}
                  className="flex items-center gap-3 p-2.5 rounded-xl hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowAllAgents(false);
                      onStartNewChat(agent.id);
                    }}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                    <span className="shrink-0 w-9 h-9 rounded-full bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center text-[17px]">
                      {agent.icon === 'notion-ai' ? <NotionAiAvatar size={26} /> : agent.icon}
                    </span>
                    <div className="min-w-0">
                      <div className="text-[15.5px] font-medium text-[#272725] dark:text-[#EBEBEB] truncate">
                        {agent.name}
                      </div>
                      <div className="text-[12.5px] text-[#777773] dark:text-[#ABA9A4] truncate">
                        {agent.description || (isDialogue ? '自由探讨 · 仅开放笔记创建与排版' : '默认总控 · 全部工作区权限')}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingAgent(agent)}
                    aria-label={`编辑代理 ${agent.name}`}
                    className="shrink-0 h-9 px-2.5 rounded-lg text-[13px] text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08]"
                  >
                    编辑
                  </button>
                  {!agent.isDefault && (
                    <button
                      type="button"
                      disabled={deletingAgentId === agent.id}
                      onClick={async () => {
                        if (deletingAgentId) return;
                        setDeletingAgentId(agent.id);
                        try {
                          await onDeleteAgent(agent.id);
                        } catch {
                          // Error toast shown by parent handler
                        } finally {
                          setDeletingAgentId(null);
                        }
                      }}
                      aria-label={`删除代理 ${agent.name}`}
                      className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-red-500 hover:bg-red-500/10 disabled:opacity-40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              );
            })}

            <button
              type="button"
              onClick={() =>
                setEditingAgent({
                  name: '',
                  icon: '✦',
                  description: '',
                  instructions: '',
                  defaultScope: 'workspace',
                  capabilityProfile: 'dialogue_notes',
                })
              }
              className="mt-2 w-full min-h-[46px] px-3 rounded-xl flex items-center justify-center gap-2 text-[15px] font-medium bg-[#F4F4F3] dark:bg-[#333331] text-[#272725] dark:text-[#EBEBEB] hover:bg-[#E8E8E6] dark:hover:bg-[#3D3D3A]"
            >
              <Plus className="w-4 h-4" />
              <span>新建个人代理</span>
            </button>
          </div>
        )}
      </ActionSheet>
    </div>
  );
});
