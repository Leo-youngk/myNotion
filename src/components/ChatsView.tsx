import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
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
import { AgentAvatarBadge, AiCompanionAvatar, NotionAiAvatar } from './NotionIcons';
import {
  AI_AVATAR_CATALOG,
  formatAgentAvatarIcon,
  parseAgentAvatarIcon,
} from '../lib/aiAvatar';
import { AiActivityIndicator } from './AiActivityIndicator';
import { ActionSheet } from './ActionSheet';
import { isYoutubeEnabledForAgent } from '../lib/youtube';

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
    enableYoutube?: boolean;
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
  const agentSummary = useMemo(() => {
    const names = agents.map((a) => a.name).filter(Boolean);
    if (names.length === 0) return '';
    return names.slice(0, 2).join('、') + (names.length > 2 ? ` 等 ${names.length} 个` : '');
  }, [agents]);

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
        enableYoutube: isYoutubeEnabledForAgent({
          id: editingAgent.id || '',
          name: editingAgent.name.trim(),
          enableYoutube: editingAgent.enableYoutube,
        }),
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
        paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 6px) + 53px)',
        paddingBottom: 'calc(var(--dock-bottom) + 72px)',
      }}
    >
      {/* Date-grouped conversation history first (clean list rows, NO cards - Video 00:01, 01:55) */}
      {grouped.length === 0 ? (
        <div className="px-3 pt-6 pb-8">
          <p className="notion-ui-text font-medium text-[#191919] dark:text-[#EBEBEB]">还没有对话</p>
          <p className="mt-1 text-[14.5px] leading-[1.5] text-[#8A8985] dark:text-[#8E8C87]">
            点下方“万事问 AI”开始，或者在下面选一个 AI 助手。
          </p>
        </div>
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
                      <span className="ml-auto w-5 h-5 shrink-0 flex items-center justify-center">{thread.state === 'streaming' && <AiActivityIndicator compact />}</span>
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

      {/* AI assistants collapsed into one row after the conversation list */}
      <section aria-label="AI 助手" className="mb-5">
        <button
          type="button"
          onClick={() => setShowAllAgents(true)}
          className="notion-row w-full min-h-[44px] md:min-h-[36px] px-2.5 py-1.5 rounded-[11px] flex items-center gap-2.5 text-left hover:bg-black/[0.036] dark:hover:bg-white/[0.045]"
        >
          <span className="shrink-0 w-6 h-6 flex items-center justify-center">
            <NotionAiAvatar size={23} className="shrink-0" />
          </span>
          <span className="notion-ui-text text-[#191919] dark:text-[#EBEBEB] shrink-0">AI 助手</span>
          <span className="min-w-0 flex-1 truncate text-right text-[14px] text-[#8A8985] dark:text-[#8E8C87]">{agentSummary}</span>
          <ChevronRight className="shrink-0 w-4 h-4 text-[#C0BFBA] dark:text-[#656460]" strokeWidth={2.2} />
        </button>
      </section>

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
        autoFocusInput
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

      {/* AI 助手 sheet: start a chat with a specific assistant, edit or create assistants */}
      <ActionSheet
        open={showAllAgents}
        title={editingAgent ? (editingAgent.id ? '编辑 AI 助手' : '新建 AI 助手') : 'AI 助手'}
        subtitle={editingAgent ? undefined : '选一个助手开始对话'}
        onClose={() => {
          setShowAllAgents(false);
          setEditingAgent(null);
        }}
      >
        {editingAgent ? (
          <form onSubmit={handleAgentSubmit} className="p-2 space-y-3">
            <div className="flex gap-2">
              {parseAgentAvatarIcon(editingAgent.icon).kind === 'emoji' ? (
                <input
                  type="text"
                  value={editingAgent.icon || ''}
                  onChange={(e) => setEditingAgent({ ...editingAgent, icon: e.target.value })}
                  placeholder="图标"
                  aria-label="AI 助手图标"
                  className="w-14 h-11 px-2 text-center rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
                />
              ) : (
                <div
                  title="灵动头像"
                  className="shrink-0 w-12 h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] flex items-center justify-center"
                >
                  <AgentAvatarBadge icon={editingAgent.icon} size={28} />
                </div>
              )}
              <input
                type="text"
                required
                value={editingAgent.name || ''}
                onChange={(e) => setEditingAgent({ ...editingAgent, name: e.target.value })}
                placeholder="名称，例如：英文翻译"
                aria-label="AI 助手名称"
                className="flex-1 min-w-0 h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[12.5px] text-[#777773] dark:text-[#ABA9A4]">
                <span>助手头像</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditingAgent({ ...editingAgent, icon: 'notion-ai' })}
                    className={`h-6 px-2 rounded-md text-[12px] transition-colors ${
                      editingAgent.icon === 'notion-ai'
                        ? 'bg-[#2383E2] text-white'
                        : 'bg-black/[0.05] dark:bg-white/[0.08] text-[#555552] dark:text-[#CFCFC9]'
                    }`}
                  >
                    跟随全局
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (parseAgentAvatarIcon(editingAgent.icon).kind !== 'emoji') {
                        setEditingAgent({ ...editingAgent, icon: '✦' });
                      }
                    }}
                    className={`h-6 px-2 rounded-md text-[12px] transition-colors ${
                      parseAgentAvatarIcon(editingAgent.icon).kind === 'emoji'
                        ? 'bg-[#2383E2] text-white'
                        : 'bg-black/[0.05] dark:bg-white/[0.08] text-[#555552] dark:text-[#CFCFC9]'
                    }`}
                  >
                    自定义符号
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-9 gap-1.5" role="radiogroup" aria-label="选择助手专属头像">
                {AI_AVATAR_CATALOG.map((item) => {
                  const iconToken = formatAgentAvatarIcon(item.id);
                  const selected = editingAgent.icon === iconToken;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={item.name}
                      title={item.name}
                      onClick={() => setEditingAgent({ ...editingAgent, icon: iconToken })}
                      className={`aspect-square rounded-full flex items-center justify-center transition-all ${
                        selected
                          ? 'ring-2 ring-[#2383E2] ring-offset-2 ring-offset-white dark:ring-offset-[#262624] scale-[1.04]'
                          : 'opacity-85 hover:opacity-100'
                      }`}
                    >
                      <AiCompanionAvatar avatar={item.id} size={30} />
                    </button>
                  );
                })}
              </div>
            </div>

            <input
              type="text"
              value={editingAgent.description || ''}
              onChange={(e) => setEditingAgent({ ...editingAgent, description: e.target.value })}
              placeholder="一句话说明用途（可选）"
              aria-label="AI 助手简介"
              className="w-full h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10]"
            />

            <textarea
              rows={4}
              value={editingAgent.instructions || ''}
              onChange={(e) => setEditingAgent({ ...editingAgent, instructions: e.target.value })}
              placeholder="可选：告诉它怎么回答，例如「简短、用中文」"
              aria-label="回答要求"
              className="w-full p-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] resize-none"
            />

            <div className="space-y-2.5 pt-1">
              <div className="flex items-center justify-between gap-3">
                <label className="shrink-0 whitespace-nowrap text-[14px] text-[#777773] dark:text-[#ABA9A4]">允许它做什么</label>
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
                  <option value="workspace_admin">可以修改所有页面</option>
                  <option value="dialogue_notes">只能新建笔记</option>
                </select>
              </div>

              <div className="flex items-center justify-between gap-3">
                <label className="shrink-0 whitespace-nowrap text-[14px] text-[#777773] dark:text-[#ABA9A4]">默认参考</label>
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
                  <option value="workspace">全部页面</option>
                  <option value="page">当前页面</option>
                </select>
              </div>

              <label className="flex items-center justify-between gap-3 pt-0.5 cursor-pointer select-none">
                <span className="min-w-0">
                  <span className="block text-[14px] text-[#272725] dark:text-[#EBEBEB]">YouTube 视频原文解读</span>
                  <span className="block text-[12px] text-[#8A8985] dark:text-[#8E8C87]">
                    对话中可搜索视频或粘贴链接，自动提取字幕原文
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={isYoutubeEnabledForAgent({
                    id: editingAgent.id || '',
                    name: editingAgent.name || '',
                    enableYoutube: editingAgent.enableYoutube,
                  })}
                  onChange={(e) =>
                    setEditingAgent({
                      ...editingAgent,
                      enableYoutube: e.target.checked,
                    })
                  }
                  className="w-5 h-5 accent-[#2383E2] shrink-0 rounded"
                />
              </label>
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
                {savingAgent ? '正在保存…' : '保存'}
              </button>
            </div>
          </form>
        ) : (
          <div className="p-1 space-y-1">
            {agents.map((agent) => {
              const isDialogue = agent.capabilityProfile === 'dialogue_notes' || agent.id === 'agent-deep-chat';
              const hasYoutube = isYoutubeEnabledForAgent(agent);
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
                      <AgentAvatarBadge icon={agent.icon} size={28} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[15.5px] font-medium text-[#272725] dark:text-[#EBEBEB] truncate">
                          {agent.name}
                        </span>
                        {hasYoutube && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-[#FF0033]/10 text-[#D91B1B] dark:text-[#FF6B63] text-[10.5px] font-medium leading-none">
                            YouTube
                          </span>
                        )}
                      </div>
                      <div className="text-[12.5px] text-[#777773] dark:text-[#ABA9A4] truncate">
                        {agent.description || (isDialogue ? '只能新建笔记' : '可以修改所有页面')}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingAgent(agent)}
                    aria-label={`编辑 AI 助手 ${agent.name}`}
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
                      aria-label={`删除 AI 助手 ${agent.name}`}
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
                  icon: 'notion-ai',
                  description: '',
                  instructions: '',
                  defaultScope: 'workspace',
                  capabilityProfile: 'dialogue_notes',
                  enableYoutube: false,
                })
              }
              className="mt-2 w-full min-h-[46px] px-3 rounded-xl flex items-center justify-center gap-2 text-[15px] font-medium bg-[#F4F4F3] dark:bg-[#333331] text-[#272725] dark:text-[#EBEBEB] hover:bg-[#E8E8E6] dark:hover:bg-[#3D3D3A]"
            >
              <Plus className="w-4 h-4" />
              <span>新建 AI 助手</span>
            </button>
          </div>
        )}
      </ActionSheet>
    </div>
  );
});
