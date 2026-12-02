import React from 'react';
import { NotionChatBubbleIcon, NotionHomeIcon } from './NotionIcons';

export type MainTab = 'home' | 'chats';

interface TopCapsuleNavProps {
  activeTab: MainTab;
  userInitial: string;
  onSelectTab: (tab: MainTab) => void;
  onOpenSettings: () => void;
}

/**
 * Authentic Notion iOS Top Dynamic Expanding Capsules.
 * Uses pure CSS flex-grow + fixed-width transition on Apple's ease curve (220ms)
 * so text NEVER stretches or distorts during rapid tab switching.
 */
export const TopCapsuleNav: React.FC<TopCapsuleNavProps> = ({
  activeTab,
  userInitial,
  onSelectTab,
  onOpenSettings,
}) => {
  const homeActive = activeTab === 'home';
  const chatsActive = activeTab === 'chats';

  return (
    <header
      className="shrink-0 z-20 px-4 sm:px-5 pb-2.5 flex items-center gap-2 bg-[#FFFFFF]/92 dark:bg-[#202020]/92 backdrop-blur-md"
      style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
    >
      {/* Avatar circle -> enters /settings */}
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="打开设置"
        className="notion-press shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-[17px] font-medium bg-[#F4F4F3] dark:bg-[#2B2B29] text-[#272725] dark:text-[#ABA9A4] border border-black/[0.06] dark:border-white/[0.08] hover:bg-[#E8E8E6] dark:hover:bg-[#353533] focus-visible:outline-2 focus-visible:outline-[#2383E2]"
      >
        {userInitial}
      </button>

      {/* Dynamic expanding capsules: Home & Chats only (trailing breathing room preserved) */}
      <nav
        aria-label="主导航"
        role="tablist"
        className="flex items-center gap-2 flex-1 max-w-[270px]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={homeActive}
          aria-label="主页"
          onClick={() => onSelectTab('home')}
          style={{
            flexGrow: homeActive ? 1 : 0,
            flexBasis: homeActive ? '0px' : '50px',
            transition:
              'flex-grow 240ms cubic-bezier(0.22, 1, 0.36, 1), flex-basis 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, border-color 180ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`notion-press h-11 min-w-[50px] rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden border focus-visible:outline-2 focus-visible:outline-[#2383E2] ${
            homeActive
              ? 'px-4 bg-[#E8E8E6] dark:bg-[#373735] text-[#272725] dark:text-[#EBEBEB] border-black/[0.07] dark:border-white/[0.10] font-medium'
              : 'px-0 bg-[#F4F4F3] dark:bg-[#2B2B29] text-[#777773] dark:text-[#ABA9A4] border-black/[0.05] dark:border-white/[0.07] hover:bg-[#E8E8E6] dark:hover:bg-[#333331]'
          }`}
        >
          <NotionHomeIcon filled={homeActive} className="w-[18px] h-[18px] shrink-0" />
          <span
            aria-hidden={!homeActive}
            style={{
              maxWidth: homeActive ? '64px' : '0px',
              marginLeft: homeActive ? '8px' : '0px',
              opacity: homeActive ? 1 : 0,
              transition:
                'max-width 240ms cubic-bezier(0.22, 1, 0.36, 1), margin-left 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease',
            }}
            className="text-[15.5px] leading-none tracking-[-0.01em] overflow-hidden inline-block"
          >
            主页
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={chatsActive}
          aria-label="对话"
          onClick={() => onSelectTab('chats')}
          style={{
            flexGrow: chatsActive ? 1 : 0,
            flexBasis: chatsActive ? '0px' : '50px',
            transition:
              'flex-grow 240ms cubic-bezier(0.22, 1, 0.36, 1), flex-basis 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, border-color 180ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`notion-press h-11 min-w-[50px] rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden border focus-visible:outline-2 focus-visible:outline-[#2383E2] ${
            chatsActive
              ? 'px-4 bg-[#E8E8E6] dark:bg-[#373735] text-[#272725] dark:text-[#EBEBEB] border-black/[0.07] dark:border-white/[0.10] font-medium'
              : 'px-0 bg-[#F4F4F3] dark:bg-[#2B2B29] text-[#777773] dark:text-[#ABA9A4] border-black/[0.05] dark:border-white/[0.07] hover:bg-[#E8E8E6] dark:hover:bg-[#333331]'
          }`}
        >
          <NotionChatBubbleIcon filled={chatsActive} className="w-[18px] h-[18px] shrink-0" />
          <span
            aria-hidden={!chatsActive}
            style={{
              maxWidth: chatsActive ? '64px' : '0px',
              marginLeft: chatsActive ? '8px' : '0px',
              opacity: chatsActive ? 1 : 0,
              transition:
                'max-width 240ms cubic-bezier(0.22, 1, 0.36, 1), margin-left 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease',
            }}
            className="text-[15.5px] leading-none tracking-[-0.01em] overflow-hidden inline-block"
          >
            对话
          </span>
        </button>
      </nav>
    </header>
  );
};
