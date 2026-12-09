import React, { useMemo } from 'react';
import { motion } from 'motion/react';
import {
  ChevronRight,
  FileText,
  FolderKanban,
  MessageSquare,
  PanelLeftClose,
  Plus,
  Settings,
  SquarePen,
} from 'lucide-react';
import type { ChatThread, Page, WorkspaceProject } from '../types/workspace';
import { NOTION_SPRINGS } from '../lib/motion';
import type { ClaudePrimaryTab } from './ClaudeBottomTabs';
import { AiActivityIndicator } from './AiActivityIndicator';
import { useLongPress } from '../lib/longPress';

export interface ClaudeSidebarProps {
  threads: ChatThread[];
  projects: WorkspaceProject[];
  pages: Page[];
  activeTab: ClaudePrimaryTab;
  activeThreadId: string | null;
  activeProjectId: string | null;
  isMobileDrawer?: boolean;
  onCloseMobile?: () => void;
  onCollapseDesktop?: () => void;
  onNewChat: () => void;
  onSelectThread: (thread: ChatThread) => void;
  onViewAllChats: () => void;
  onSelectTab: (tab: ClaudePrimaryTab) => void;
  onSelectProject: (projectId: string) => void;
  onCreateProject: () => void;
  onOpenSettings: () => void;
  onThreadActions?: (thread: ChatThread) => void;
}

export function ClaudeSidebar({
  threads,
  projects,
  activeTab,
  activeThreadId,
  activeProjectId,
  isMobileDrawer = false,
  onCloseMobile,
  onCollapseDesktop,
  onNewChat,
  onSelectThread,
  onViewAllChats,
  onSelectTab,
  onSelectProject,
  onCreateProject,
  onOpenSettings,
  onThreadActions,
}: ClaudeSidebarProps) {
  const pressProps = useLongPress<ChatThread>((thread) => onThreadActions?.(thread));
  const recentThreads = useMemo(() => {
    const pinned = threads.filter((t) => t.pinned);
    const regular = threads.filter((t) => !t.pinned);
    return [...pinned, ...regular].slice(0, 6);
  }, [threads]);

  const closeAfter = (fn: () => void) => {
    fn();
    if (isMobileDrawer) onCloseMobile?.();
  };

  return (
    <aside className="flex flex-col h-full w-full bg-[var(--surface-sidebar)] text-[var(--text-primary)] select-none">
      {/* Top Serif Claude Wordmark */}
      <div
        className="shrink-0 px-6 pb-4 flex items-center justify-between"
        style={{ paddingTop: isMobileDrawer ? 'calc(var(--safe-top) + 18px)' : '20px' }}
      >
        <button
          type="button"
          onClick={() => closeAfter(onNewChat)}
          className="claude-serif text-[25px] font-semibold tracking-[-0.025em] text-[var(--text-primary)] leading-none"
        >
          Claude
        </button>

        {!isMobileDrawer && onCollapseDesktop && (
          <button
            type="button"
            onClick={onCollapseDesktop}
            aria-label="收起侧边栏"
            title="收起侧边栏"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] transition-colors"
          >
            <PanelLeftClose className="w-[17px] h-[17px]" strokeWidth={1.8} />
          </button>
        )}
      </div>

      {/* Scrollable Main Drawer Body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6 space-y-6">
        {/* Desktop Primary Views */}
        {!isMobileDrawer && (
          <div className="space-y-0.5 -mx-2">
            {(
              [
                { id: 'chats', label: '对话', icon: MessageSquare },
                { id: 'projects', label: '项目', icon: FolderKanban },
                { id: 'notes', label: '笔记', icon: FileText },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id && !activeThreadId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  className={`relative w-full h-9 px-2.5 rounded-xl flex items-center gap-2.5 text-[14.5px] transition-colors active:scale-[0.985] ${
                    active
                      ? 'text-[var(--text-primary)] font-medium'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="claude-desktop-nav-pill"
                      transition={NOTION_SPRINGS.capsule}
                      className="absolute inset-0 rounded-xl bg-[var(--surface-tile)]"
                      aria-hidden="true"
                    />
                  )}
                  <Icon className="relative z-10 w-[16px] h-[16px] shrink-0" strokeWidth={1.85} />
                  <span className="relative z-10">{item.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* 最近 — Exact Screenshot 2 Layout */}
        <section>
          <div className="text-[13px] font-medium text-[var(--text-tertiary)] mb-2">最近</div>

          {recentThreads.length === 0 ? (
            <p className="py-2 text-[14.5px] text-[var(--text-tertiary)]">暂无对话</p>
          ) : (
            <div className="space-y-0.5 -mx-2">
              {recentThreads.map((thread) => {
                const active = activeThreadId === thread.id;
                return (
                  <button
                    key={thread.id}
                    type="button"
                    onClick={() => closeAfter(() => onSelectThread(thread))}
                    {...pressProps(thread)}
                    className={`w-full px-2.5 py-2.5 rounded-xl text-left text-[15.5px] leading-snug flex items-center gap-2 transition-[background-color,transform] duration-150 active:scale-[0.985] ${
                      active
                        ? 'bg-[var(--surface-tile)] text-[var(--text-primary)] font-medium'
                        : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)]'
                    }`}
                  >
                    <span className="truncate">{thread.title || '新对话'}</span>
                    {thread.state === 'streaming' && <AiActivityIndicator compact />}
                  </button>
                );
              })}
            </div>
          )}

          {/* Exact Claude "查看全部 >" Soft Pill */}
          <button
            type="button"
            onClick={() => closeAfter(onViewAllChats)}
            className="mt-3 w-full h-11 px-3.5 rounded-xl bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] active:scale-[0.985] flex items-center justify-between text-[14.5px] text-[var(--text-secondary)] transition-[background-color,transform] duration-150"
          >
            <span>查看全部</span>
            <ChevronRight className="w-4 h-4 text-[var(--text-tertiary)]" strokeWidth={2} />
          </button>
        </section>

        {/* 项目 — Quick Access to Your Specialized Assistants */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <span className="text-[13px] font-medium text-[var(--text-tertiary)]">项目</span>
            <button
              type="button"
              onClick={() => closeAfter(onCreateProject)}
              aria-label="新建项目"
              className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] transition-colors"
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={2} />
            </button>
          </div>
          <div className="space-y-0.5 -mx-2">
            {projects.length === 0 ? (
              <button
                type="button"
                onClick={() => closeAfter(onCreateProject)}
                className="w-full px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-[15px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] transition-colors"
              >
                <FolderKanban className="w-[18px] h-[18px] text-[var(--text-tertiary)] shrink-0" strokeWidth={1.75} />
                <span>创建专属项目</span>
              </button>
            ) : (
              projects.slice(0, 5).map((proj) => (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => closeAfter(() => onSelectProject(proj.id))}
                  className={`w-full px-2.5 py-2.5 rounded-xl flex items-center gap-3 text-[15.5px] transition-[background-color,transform] duration-150 active:scale-[0.985] ${
                    activeProjectId === proj.id
                      ? 'bg-[var(--surface-tile)] text-[var(--text-primary)] font-medium'
                      : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)]'
                  }`}
                >
                  <FolderKanban className="w-[18px] h-[18px] text-[var(--text-secondary)] shrink-0" strokeWidth={1.75} />
                  <span className="truncate">{proj.name}</span>
                </button>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Bottom Floating Circular Controls: Settings (Left) + Solid Black Compose (Right) */}
      <div
        className="shrink-0 px-6 pt-2 flex items-center justify-between"
        style={{ paddingBottom: isMobileDrawer ? 'max(18px, calc(var(--safe-bottom) + 6px))' : '18px' }}
      >
        <button
          type="button"
          onClick={() => closeAfter(onOpenSettings)}
          aria-label="设置"
          title="设置"
          className="claude-circle-btn"
        >
          <Settings className="w-[19px] h-[19px]" strokeWidth={1.75} />
        </button>

        <button
          type="button"
          onClick={() => closeAfter(onNewChat)}
          aria-label="新对话"
          title="新对话"
          className="w-[44px] h-[44px] rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] shadow-[0_4px_14px_rgba(0,0,0,0.16)] flex items-center justify-center active:scale-95 transition-transform"
        >
          <SquarePen className="w-[18px] h-[18px]" strokeWidth={1.9} />
        </button>
      </div>
    </aside>
  );
}
