import React, { memo, useEffect } from 'react';
import { ChevronDown, MessageCirclePlus, PanelLeft, Search, Settings, SquarePen } from 'lucide-react';
import { NotionChatBubbleIcon, NotionHomeIcon } from './NotionIcons';
import type { MainTab } from './TopCapsuleNav';

/**
 * Desktop (>=768px) sidebar chrome, laid out like Notion for Windows/Mac: collapse toggle + new page on
 * the first row, a search field with its shortcut, the Home / Chats switch, quick actions, and the
 * workspace row pinned at the bottom. The page tree itself (HomeView / ChatsView) sits between them.
 */

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

const ICON_BTN =
  'shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.05] dark:hover:bg-white/[0.07] transition-colors';

interface RowProps {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}

function MenuRow({ icon, label, onClick }: RowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full h-[30px] px-2 rounded-lg flex items-center gap-2.5 text-[14px] text-[#5F5E5B] dark:text-[#9B9A97] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors"
    >
      <span className="w-[18px] h-[18px] flex items-center justify-center shrink-0">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

interface TopProps {
  activeTab: MainTab;
  onSelectTab: (tab: MainTab) => void;
  onSearch: () => void;
  onNewPage: () => void;
  onNewChat: () => void;
  onToggleSidebar: () => void;
}

export const DesktopSidebarTop = memo(function DesktopSidebarTop({
  activeTab,
  onSelectTab,
  onSearch,
  onNewPage,
  onNewChat,
  onToggleSidebar,
}: TopProps) {
  // Ctrl/Cmd+K opens search. With text selected inside the editor it stays the link shortcut.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'k') return;
      const sel = window.getSelection();
      const inEditor = (e.target as HTMLElement | null)?.closest?.('.bn-editor');
      if (inEditor && sel && !sel.isCollapsed) return;
      e.preventDefault();
      onSearch();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onSearch]);

  const tabClass = (active: boolean) =>
    active
      ? 'h-8 px-2.5 rounded-lg flex items-center gap-2 text-[14.5px] font-medium text-[#191919] dark:text-[#EBEBEB] bg-black/[0.06] dark:bg-white/[0.085]'
      : 'h-8 w-8 rounded-lg flex items-center justify-center text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors';

  return (
    <div data-glass-skip="" className="shrink-0 px-2.5 pt-2 pb-1 flex flex-col gap-2">
      <div className="flex items-center justify-between h-7 px-0.5">
        <button type="button" onClick={onToggleSidebar} aria-label="收起侧栏" title="收起侧栏" className={ICON_BTN}>
          <PanelLeft className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>
        <button type="button" onClick={onNewPage} aria-label="新页面" title="新页面" className={ICON_BTN}>
          <SquarePen className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>
      </div>

      <button
        type="button"
        onClick={onSearch}
        aria-label="搜索或询问"
        className="w-full h-8 px-2.5 rounded-lg flex items-center gap-2 text-left bg-white/70 dark:bg-white/[0.05] shadow-[inset_0_0_0_1px_rgba(15,15,15,0.085)] dark:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] hover:bg-white dark:hover:bg-white/[0.07] transition-colors"
      >
        <Search className="w-[15px] h-[15px] shrink-0 text-[#9B9A97]" strokeWidth={2} />
        <span className="flex-1 min-w-0 truncate text-[14px] text-[#9B9A97]">搜索或询问</span>
        <kbd className="shrink-0 h-[18px] px-1.5 rounded bg-black/[0.055] dark:bg-white/[0.08] text-[11px] leading-[18px] font-sans text-[#8F8E8A]">
          {IS_MAC ? '⌘K' : 'Ctrl+K'}
        </kbd>
      </button>

      <div role="tablist" aria-label="主导航" className="flex items-center gap-1">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'home'}
          aria-label="主页"
          onClick={() => onSelectTab('home')}
          className={tabClass(activeTab === 'home')}
        >
          <NotionHomeIcon filled={activeTab === 'home'} className="w-[18px] h-[18px] shrink-0" />
          {activeTab === 'home' && <span>主页</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'chats'}
          aria-label="对话"
          onClick={() => onSelectTab('chats')}
          className={tabClass(activeTab === 'chats')}
        >
          <NotionChatBubbleIcon filled={activeTab === 'chats'} className="w-[18px] h-[18px] shrink-0" />
          {activeTab === 'chats' && <span>对话</span>}
        </button>
      </div>

      <div className="flex flex-col">
        <MenuRow icon={<SquarePen className="w-[17px] h-[17px]" strokeWidth={1.7} />} label="新页面" onClick={onNewPage} />
        <MenuRow
          icon={<MessageCirclePlus className="w-[17px] h-[17px]" strokeWidth={1.7} />}
          label="新对话"
          onClick={onNewChat}
        />
      </div>
    </div>
  );
});

interface BottomProps {
  userInitial: string;
  userName: string;
  onOpenSettings: () => void;
}

export const DesktopSidebarBottom = memo(function DesktopSidebarBottom({ userInitial, userName, onOpenSettings }: BottomProps) {
  return (
    <div data-glass-skip="" className="shrink-0 h-[48px] px-2.5 flex items-center gap-1">
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="打开设置"
        className="flex-1 min-w-0 h-8 px-1.5 rounded-lg flex items-center gap-2 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.06] transition-colors"
      >
        <span className="shrink-0 w-5 h-5 rounded-[5px] bg-[#E3E2E0] dark:bg-white/[0.12] flex items-center justify-center text-[12px] leading-none text-[#5F5E5B] dark:text-[#BDBCB8]">
          {userInitial}
        </span>
        <span className="truncate text-[14px] text-[#37352F] dark:text-[#EBEBEB]">{userName ? `${userName}的工作空间` : '我的工作空间'}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#9B9A97]" strokeWidth={2} />
      </button>
      <button type="button" onClick={onOpenSettings} aria-label="设置" title="设置" className={ICON_BTN}>
        <Settings className="w-[17px] h-[17px]" strokeWidth={1.8} />
      </button>
    </div>
  );
});

/** Shown over the page header's left edge while the sidebar is collapsed. */
export function DesktopSidebarReopen({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="展开侧栏"
      title="展开侧栏"
      className={`absolute left-2.5 top-[8px] z-40 ${ICON_BTN}`}
    >
      <PanelLeft className="w-[18px] h-[18px]" strokeWidth={1.8} />
    </button>
  );
}
