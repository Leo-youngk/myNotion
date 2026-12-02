import React, { memo, useEffect, useRef, useState } from 'react';
import { motion, useMotionValueEvent, useSpring, useTransform, type MotionValue } from 'motion/react';
import { NotionChatBubbleIcon, NotionHomeIcon } from './NotionIcons';
import { NotionGlassButton } from './liquid-glass';

export type MainTab = 'home' | 'chats';

interface TopCapsuleNavProps {
  activeTab: MainTab;
  /** Live pager position: 0 = home, 1 = chats. Read without React re-renders. */
  progress: MotionValue<number>;
  userInitial: string;
  onSelectTab: (tab: MainTab) => void;
  onOpenSettings: () => void;
}

const COMPACT_PILL_WIDTH = 48;
const NAV_GAP = 8;

/**
 * Native Notion iOS 26 top capsule navigation:
 * - Status-bar / Dynamic Island safe-area shield prevents scrolling list content from colliding with system status icons.
 * - Workspace orb (Liquid Glass) + morphing Home / Chats capsules driven by measured GPU-friendly spring widths.
 */
export const TopCapsuleNav = memo(function TopCapsuleNav({
  activeTab,
  progress,
  userInitial,
  onSelectTab,
  onOpenSettings,
}: TopCapsuleNavProps) {
  const [visualTab, setVisualTab] = useState<MainTab>(activeTab);
  const navRef = useRef<HTMLElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(280);

  useEffect(() => setVisualTab(activeTab), [activeTab]);

  useEffect(() => {
    const el = navRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 100) setTrackWidth(w);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const smooth = useSpring(progress, { stiffness: 460, damping: 40, mass: 0.72 });

  useMotionValueEvent(smooth, 'change', (v) => {
    const next: MainTab = v >= 0.5 ? 'chats' : 'home';
    setVisualTab((prev) => (prev === next ? prev : next));
  });

  const expandedWidth = Math.max(COMPACT_PILL_WIDTH + 24, trackWidth - COMPACT_PILL_WIDTH - NAV_GAP);
  const homeWidth = useTransform(smooth, (p) => COMPACT_PILL_WIDTH + (1 - p) * (expandedWidth - COMPACT_PILL_WIDTH));
  const chatsWidth = useTransform(smooth, (p) => COMPACT_PILL_WIDTH + p * (expandedWidth - COMPACT_PILL_WIDTH));
  const homeLabelOpacity = useTransform(smooth, [0, 0.42], [1, 0]);
  const chatsLabelOpacity = useTransform(smooth, [0.58, 1], [0, 1]);
  const homeLabelScale = useTransform(smooth, [0, 0.48], [1, 0.88]);
  const chatsLabelScale = useTransform(smooth, [0.52, 1], [0.88, 1]);

  const tabs = [
    {
      id: 'home' as const,
      label: '主页',
      width: homeWidth,
      labelOpacity: homeLabelOpacity,
      labelScale: homeLabelScale,
      Icon: NotionHomeIcon,
    },
    {
      id: 'chats' as const,
      label: '对话',
      width: chatsWidth,
      labelOpacity: chatsLabelOpacity,
      labelScale: chatsLabelScale,
      Icon: NotionChatBubbleIcon,
    },
  ];

  return (
    <header
      data-ui-header
      data-glass-skip=""
      className="notion-top-fade notion-top-fade-home pointer-events-none absolute inset-x-0 top-0 z-20 px-4 sm:px-5 pb-3.5 flex items-center gap-2"
      style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
    >
      <div aria-hidden="true" className="notion-safe-top-shield notion-safe-top-shield-home" />

      <NotionGlassButton
        variant="header"
        onClick={onOpenSettings}
        aria-label="打开工作区设置"
        title="设置"
        className="pointer-events-auto shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
      >
        <span className="relative z-10 w-[22px] h-[22px] rounded-[6px] bg-[#37352F]/[0.09] dark:bg-white/[0.12] flex items-center justify-center text-[12.5px] font-semibold tracking-tight text-[#37352F] dark:text-[#EBEBEB]">
          {userInitial}
        </span>
      </NotionGlassButton>

      <nav
        ref={navRef}
        aria-label="主导航"
        role="tablist"
        className="pointer-events-auto flex flex-1 min-w-0 items-center justify-between gap-2"
      >
        {tabs.map(({ id, label, width, labelOpacity, labelScale, Icon }) => {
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
              style={{ width }}
              className="notion-capsule notion-press relative h-10 shrink-0 rounded-full flex items-center justify-center whitespace-nowrap overflow-hidden"
            >
              <span className="inline-flex items-center justify-center">
                <Icon filled={active} className="w-[18px] h-[18px] shrink-0" />
                {active && (
                  <motion.span
                    style={{ opacity: labelOpacity, scale: labelScale }}
                    className="ml-1.5 text-[15px] leading-none tracking-[-0.01em] inline-block origin-left"
                  >
                    {label}
                  </motion.span>
                )}
              </span>
            </motion.button>
          );
        })}
      </nav>
    </header>
  );
});
