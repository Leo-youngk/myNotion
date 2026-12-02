import React, { memo, useEffect, useState } from 'react';
import { motion, useMotionValueEvent, useTransform, type MotionValue } from 'motion/react';
import { NotionChatBubbleIcon, NotionHomeIcon } from './NotionIcons';

export type MainTab = 'home' | 'chats';

interface TopCapsuleNavProps {
  activeTab: MainTab;
  /** Live pager position: 0 = home, 1 = chats. Read without React re-renders. */
  progress: MotionValue<number>;
  userInitial: string;
  onSelectTab: (tab: MainTab) => void;
  onOpenSettings: () => void;
}

const PILL_BASIS = 52;
const LABEL_WIDTH = 34;

/**
 * Native Notion iOS top capsules (Video 00:00-00:05, 01:52-01:55): avatar circle, then one pill per
 * tab. The active pill grows to fill the row and reveals its label; the others shrink to icon-only
 * pills. Width, label and colour follow the horizontal pager 1:1.
 */
export const TopCapsuleNav = memo(function TopCapsuleNav({
  activeTab,
  progress,
  userInitial,
  onSelectTab,
  onOpenSettings,
}: TopCapsuleNavProps) {
  const [visualTab, setVisualTab] = useState<MainTab>(activeTab);
  useEffect(() => setVisualTab(activeTab), [activeTab]);
  useMotionValueEvent(progress, 'change', (v) => {
    const next: MainTab = v >= 0.5 ? 'chats' : 'home';
    setVisualTab((prev) => (prev === next ? prev : next));
  });

  const homeGrow = useTransform(progress, (p) => 1 - p);
  const chatsGrow = useTransform(progress, (p) => p);
  const homeLabelOpacity = useTransform(progress, [0, 0.5], [1, 0]);
  const chatsLabelOpacity = useTransform(progress, [0.5, 1], [0, 1]);
  const homeLabelWidth = useTransform(progress, [0, 0.62], [LABEL_WIDTH, 0]);
  const chatsLabelWidth = useTransform(progress, [0.38, 1], [0, LABEL_WIDTH]);
  const homeLabelGap = useTransform(progress, [0, 0.62], [6, 0]);
  const chatsLabelGap = useTransform(progress, [0.38, 1], [0, 6]);

  const tabs = [
    {
      id: 'home' as const,
      label: '主页',
      grow: homeGrow,
      labelOpacity: homeLabelOpacity,
      labelWidth: homeLabelWidth,
      labelGap: homeLabelGap,
      Icon: NotionHomeIcon,
    },
    {
      id: 'chats' as const,
      label: '对话',
      grow: chatsGrow,
      labelOpacity: chatsLabelOpacity,
      labelWidth: chatsLabelWidth,
      labelGap: chatsLabelGap,
      Icon: NotionChatBubbleIcon,
    },
  ];

  return (
    <header
      data-ui-header
      className="notion-top-fade notion-top-fade-home pointer-events-none absolute inset-x-0 top-0 z-20 px-4 sm:px-5 pb-4 flex items-center gap-2"
      style={{ paddingTop: 'calc(var(--safe-top) + 10px)' }}
    >
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label="打开设置"
        className="pointer-events-auto notion-glass-ring notion-press shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-[15px] font-medium text-[#787774] dark:text-[#9B9A97]"
      >
        {userInitial}
      </button>

      <nav aria-label="主导航" role="tablist" className="pointer-events-auto flex flex-1 min-w-0 items-center gap-2">
        {tabs.map(({ id, label, grow, labelOpacity, labelWidth, labelGap, Icon }) => {
          const active = visualTab === id;
          return (
            <motion.button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={label}
              onClick={() => onSelectTab(id)}
              data-active={active}
              style={{ flexGrow: grow, flexShrink: 1, flexBasis: PILL_BASIS }}
              className="notion-capsule notion-press h-10 min-w-0 rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden"
            >
              <Icon filled={active} className="w-[18px] h-[18px] shrink-0" />
              <motion.span
                aria-hidden={!active}
                style={{ maxWidth: labelWidth, marginLeft: labelGap, opacity: labelOpacity }}
                className="text-[15px] leading-none overflow-hidden inline-block"
              >
                {label}
              </motion.span>
            </motion.button>
          );
        })}
      </nav>
    </header>
  );
});
