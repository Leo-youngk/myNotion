import React from 'react';
import { motion } from 'motion/react';
import { NOTION_SPRINGS } from '../lib/motion';
import {
  ClaudeTabChatsIcon,
  ClaudeTabNotesIcon,
  ClaudeTabProjectsIcon,
} from './ClaudeIcons';

export type ClaudePrimaryTab = 'chats' | 'projects' | 'notes';

interface ClaudeBottomTabsProps {
  activeTab: ClaudePrimaryTab;
  onSelectTab: (tab: ClaudePrimaryTab) => void;
}

export function ClaudeBottomTabs({ activeTab, onSelectTab }: ClaudeBottomTabsProps) {
  const items: Array<{
    id: ClaudePrimaryTab;
    label: string;
    renderIcon: (active: boolean) => React.ReactNode;
  }> = [
    {
      id: 'chats',
      label: '对话',
      renderIcon: (active) => <ClaudeTabChatsIcon active={active} />,
    },
    {
      id: 'projects',
      label: '项目',
      renderIcon: (active) => <ClaudeTabProjectsIcon active={active} />,
    },
    {
      id: 'notes',
      label: '笔记',
      renderIcon: (active) => <ClaudeTabNotesIcon active={active} />,
    },
  ];

  return (
    <nav
      aria-label="主导航"
      data-tabbar
      className="claude-tabbar lg:hidden shrink-0 bg-[var(--surface-canvas)] px-6 pt-2"
      style={{ paddingBottom: 'max(10px, var(--safe-bottom))' }}
    >
      <div className="max-w-[340px] mx-auto flex items-center justify-around">
        {items.map((item) => {
          const active = activeTab === item.id;
          return (
            <motion.button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              whileTap={{ scale: 0.91 }}
              transition={NOTION_SPRINGS.capsule}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              className={`relative w-[68px] h-[44px] rounded-full flex items-center justify-center transition-colors ${
                active
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]'
              }`}
            >
              {active && (
                <motion.span
                  layoutId="claude-bottom-tab-pill"
                  transition={NOTION_SPRINGS.capsule}
                  className="absolute inset-x-0 inset-y-[2px] rounded-full bg-[var(--surface-tile)]"
                  aria-hidden="true"
                />
              )}
              <motion.span
                animate={{ scale: active ? 1.04 : 1 }}
                transition={NOTION_SPRINGS.capsule}
                className="relative z-10 flex items-center justify-center"
              >
                {item.renderIcon(active)}
              </motion.span>
            </motion.button>
          );
        })}
      </div>
    </nav>
  );
}
