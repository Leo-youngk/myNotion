import React from 'react';
import { NotionChatBubbleIcon, NotionHomeIcon } from './NotionIcons';

export type MainTab = 'home' | 'chats';

interface TopCapsuleNavProps {
  activeTab: MainTab;
  /** Continuous horizontal swipe progress: 0 = home, 1 = chats */
  swipeProgress?: number;
  userInitial: string;
  onSelectTab: (tab: MainTab) => void;
  onOpenSettings: () => void;
}

/**
 * Native Notion iOS Top Floating Liquid Glass Capsules (Video 00:00-00:05, 01:52-01:55).
 * Floats cleanly above scrolling content with subtle top fade and tracks horizontal
 * Home <-> Chats swipe gestures in real time.
 */
export const TopCapsuleNav: React.FC<TopCapsuleNavProps> = ({
  activeTab,
  swipeProgress,
  userInitial,
  onSelectTab,
  onOpenSettings,
}) => {
  const progress = swipeProgress ?? (activeTab === 'chats' ? 1 : 0);
  const clamped = Math.max(0, Math.min(1, progress));
  const homeWeight = 1 - clamped;
  const chatsWeight = clamped;
  const homeActive = clamped < 0.5;
  const chatsActive = !homeActive;

  // Smooth pixel interpolation: 42px circle -> 104px labeled pill
  const homeWidth = Math.round(42 + homeWeight * 62);
  const chatsWidth = Math.round(42 + chatsWeight * 62);
  const homeLabelOpacity = Math.max(0, (homeWeight - 0.38) / 0.62);
  const chatsLabelOpacity = Math.max(0, (chatsWeight - 0.38) / 0.62);

  return (
    <header
      className="notion-top-fade pointer-events-none absolute inset-x-0 top-0 z-20 px-4 sm:px-5 pb-4 flex items-center gap-2"
      style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
    >
      {/* Avatar circle -> enters /settings */}
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="打开设置"
        className="pointer-events-auto notion-glass-subtle notion-press shrink-0 w-[42px] h-[42px] rounded-full flex items-center justify-center text-[15.5px] font-medium text-[#787774] dark:text-[#ABA9A4] hover:bg-[#EAEAE8] dark:hover:bg-[#353533]"
      >
        {userInitial}
      </button>

      {/* Dynamic expanding Liquid Glass capsules: Home & Chats */}
      <nav
        aria-label="主导航"
        role="tablist"
        className="pointer-events-auto flex items-center gap-2"
      >
        <button
          type="button"
          role="tab"
          aria-selected={homeActive}
          aria-label="主页"
          onClick={() => onSelectTab('home')}
          style={{
            width: `${homeWidth}px`,
            transition: swipeProgress === undefined
              ? 'width 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)'
              : 'background-color 160ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`notion-press h-[42px] rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden border backdrop-blur-xl ${
            homeActive
              ? 'bg-[#EAEAE8]/92 dark:bg-[#353533]/92 text-[#191919] dark:text-[#EBEBEB] border-black/[0.06] dark:border-white/[0.10] shadow-[0_2px_10px_rgba(0,0,0,0.05),inset_0_0.5px_0_rgba(255,255,255,0.85)] font-medium'
              : 'bg-[#F5F5F4]/86 dark:bg-[#282826]/86 text-[#787774] dark:text-[#9B9A97] border-black/[0.05] dark:border-white/[0.07] hover:bg-[#EAEAE8] dark:hover:bg-[#323230]'
          }`}
        >
          <NotionHomeIcon filled={homeActive} className="w-[18px] h-[18px] shrink-0" />
          <span
            aria-hidden={!homeActive}
            style={{
              maxWidth: `${Math.round(homeWeight * 48)}px`,
              marginLeft: `${Math.round(homeWeight * 7)}px`,
              opacity: homeLabelOpacity,
            }}
            className="text-[15px] leading-none tracking-[-0.01em] overflow-hidden inline-block"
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
            width: `${chatsWidth}px`,
            transition: swipeProgress === undefined
              ? 'width 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)'
              : 'background-color 160ms ease, transform 150ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`notion-press h-[42px] rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden border backdrop-blur-xl ${
            chatsActive
              ? 'bg-[#EAEAE8]/92 dark:bg-[#353533]/92 text-[#191919] dark:text-[#EBEBEB] border-black/[0.06] dark:border-white/[0.10] shadow-[0_2px_10px_rgba(0,0,0,0.05),inset_0_0.5px_0_rgba(255,255,255,0.85)] font-medium'
              : 'bg-[#F5F5F4]/86 dark:bg-[#282826]/86 text-[#787774] dark:text-[#9B9A97] border-black/[0.05] dark:border-white/[0.07] hover:bg-[#EAEAE8] dark:hover:bg-[#323230]'
          }`}
        >
          <NotionChatBubbleIcon filled={chatsActive} className="w-[18px] h-[18px] shrink-0" />
          <span
            aria-hidden={!chatsActive}
            style={{
              maxWidth: `${Math.round(chatsWeight * 48)}px`,
              marginLeft: `${Math.round(chatsWeight * 7)}px`,
              opacity: chatsLabelOpacity,
            }}
            className="text-[15px] leading-none tracking-[-0.01em] overflow-hidden inline-block"
          >
            对话
          </span>
        </button>
      </nav>
    </header>
  );
};
