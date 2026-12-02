import React, { memo, useLayoutEffect, useRef, useState } from 'react';
import { motion, useTransform, type MotionValue } from 'motion/react';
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
const LABEL_HALF_SHIFT = 18;
const ICON_TO_LABEL_OFFSET = 15;

/**
 * Native Notion iOS 26 top capsule navigation:
 * - 100% GPU-composited pill morphing via clip-path + translate3d + opacity (zero mid-swipe React re-renders).
 * - Locked 1:1 to pager scroll progress for zero-latency finger tracking and instant tab switching.
 */
export const TopCapsuleNav = memo(function TopCapsuleNav({
  activeTab,
  progress,
  userInitial,
  onSelectTab,
  onOpenSettings,
}: TopCapsuleNavProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(280);

  useLayoutEffect(() => {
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

  const expandedWidth = Math.max(COMPACT_PILL_WIDTH + 24, trackWidth - COMPACT_PILL_WIDTH - NAV_GAP);
  const delta = expandedWidth - COMPACT_PILL_WIDTH;

  // Pure GPU clip-path insets + Mode g liquid mid-transit vertical compression (~11% at midpoint)
  const homeClip = useTransform(progress, (p) => {
    const clamped = Math.max(0, Math.min(1, p));
    const splitLeft = expandedWidth - clamped * delta;
    const rightInset = Math.max(0, trackWidth - splitLeft);
    return `inset(0px ${rightInset.toFixed(1)}px 0px 0px round 20px)`;
  });
  const chatsClip = useTransform(progress, (p) => {
    const clamped = Math.max(0, Math.min(1, p));
    const splitRight = expandedWidth - clamped * delta + NAV_GAP;
    const leftInset = Math.max(0, splitRight);
    return `inset(0px 0px 0px ${leftInset.toFixed(1)}px round 20px)`;
  });
  const transitScaleY = useTransform(progress, (p) => {
    const clamped = Math.max(0, Math.min(1, p));
    return 1 - Math.sin(clamped * Math.PI) * 0.11;
  });

  // Smooth GPU opacity crossfades for active capsule fill & icon states (zero mid-swipe state commits)
  const homeActiveOpacity = useTransform(progress, [0.18, 0.72], [1, 0]);
  const homeIdleOpacity = useTransform(progress, [0.18, 0.72], [0, 1]);
  const chatsActiveOpacity = useTransform(progress, [0.28, 0.82], [0, 1]);
  const chatsIdleOpacity = useTransform(progress, [0.28, 0.82], [1, 0]);

  // Pure GPU translateX & opacity for icons and labels
  const homeIconX = useTransform(progress, (p) => {
    const clamped = Math.max(0, Math.min(1, p));
    const cx = (expandedWidth - clamped * delta) / 2;
    const shift = Math.max(0, 1 - clamped * 2.2) * LABEL_HALF_SHIFT;
    return cx - shift;
  });
  const homeLabelX = useTransform(homeIconX, (x) => x + ICON_TO_LABEL_OFFSET);
  const homeLabelOpacity = useTransform(progress, [0, 0.34], [1, 0]);
  const homeLabelScale = useTransform(progress, [0, 0.4], [1, 0.92]);

  const chatsIconX = useTransform(progress, (p) => {
    const clamped = Math.max(0, Math.min(1, p));
    const splitRight = expandedWidth - clamped * delta + NAV_GAP;
    const cx = (splitRight + trackWidth) / 2;
    const shift = Math.max(0, (clamped - 0.54) / 0.46) * LABEL_HALF_SHIFT;
    return cx - shift;
  });
  const chatsLabelX = useTransform(chatsIconX, (x) => x + ICON_TO_LABEL_OFFSET);
  const chatsLabelOpacity = useTransform(progress, [0.66, 1], [0, 1]);
  const chatsLabelScale = useTransform(progress, [0.6, 1], [0.92, 1]);

  const homeSelected = activeTab === 'home';
  const chatsSelected = activeTab === 'chats';

  return (
    <header
      data-ui-header
      data-glass-skip=""
      className="notion-top-fade notion-top-fade-home pointer-events-none absolute inset-x-0 top-0 z-20 px-4 sm:px-5 pb-3.5 flex items-center gap-2"
      style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
    >
      <div aria-hidden="true" className="notion-safe-top-shield notion-safe-top-shield-home" />

      <NotionGlassButton
        variant="ring"
        onClick={onOpenSettings}
        aria-label="打开工作区设置"
        title="设置"
        className="pointer-events-auto shrink-0 w-10 h-10 rounded-full flex items-center justify-center"
      >
        <span className="relative z-10 w-[22px] h-[22px] rounded-[6px] bg-[#37352F]/[0.1] dark:bg-white/[0.13] flex items-center justify-center text-[12.5px] font-semibold tracking-tight text-[#37352F] dark:text-[#EBEBEB]">
          {userInitial}
        </span>
      </NotionGlassButton>

      <nav
        ref={navRef}
        aria-label="主导航"
        role="tablist"
        data-glass-press="subtle"
        className="pointer-events-auto relative flex-1 min-w-0 h-10 select-none rounded-full"
      >
        {/* Home capsule: idle base + GPU-faded active highlight */}
        <motion.div
          aria-hidden="true"
          style={{ clipPath: homeClip, scaleY: transitScaleY }}
          className="notion-capsule pointer-events-none absolute inset-0 rounded-full will-change-[clip-path,transform]"
        >
          <motion.div
            style={{ opacity: homeActiveOpacity }}
            className="absolute inset-0 rounded-full bg-[var(--surface-capsule-active)]"
          />
        </motion.div>

        {/* Chats capsule: idle base + GPU-faded active highlight */}
        <motion.div
          aria-hidden="true"
          style={{ clipPath: chatsClip, scaleY: transitScaleY }}
          className="notion-capsule pointer-events-none absolute inset-0 rounded-full will-change-[clip-path,transform]"
        >
          <motion.div
            style={{ opacity: chatsActiveOpacity }}
            className="absolute inset-0 rounded-full bg-[var(--surface-capsule-active)]"
          />
        </motion.div>

        {/* GPU-composited Home icon (crossfading filled <-> outline) & label */}
        <motion.span
          aria-hidden="true"
          style={{ x: homeIconX }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 -ml-[9px] w-[18px] flex items-center justify-center will-change-transform"
        >
          <motion.span
            style={{ opacity: homeIdleOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#8A8985] dark:text-[#9B9A97]"
          >
            <NotionHomeIcon filled={false} className="w-[18px] h-[18px] shrink-0" />
          </motion.span>
          <motion.span
            style={{ opacity: homeActiveOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionHomeIcon filled className="w-[18px] h-[18px] shrink-0" />
          </motion.span>
        </motion.span>
        <motion.span
          aria-hidden="true"
          style={{ x: homeLabelX, opacity: homeLabelOpacity, scale: homeLabelScale }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 flex items-center text-[15px] font-[550] leading-none tracking-[-0.01em] text-[#191919] dark:text-[#EBEBEB] whitespace-nowrap origin-left will-change-transform"
        >
          主页
        </motion.span>

        {/* GPU-composited Chats icon (crossfading filled <-> outline) & label */}
        <motion.span
          aria-hidden="true"
          style={{ x: chatsIconX }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 -ml-[9px] w-[18px] flex items-center justify-center will-change-transform"
        >
          <motion.span
            style={{ opacity: chatsIdleOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#8A8985] dark:text-[#9B9A97]"
          >
            <NotionChatBubbleIcon filled={false} className="w-[18px] h-[18px] shrink-0" />
          </motion.span>
          <motion.span
            style={{ opacity: chatsActiveOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionChatBubbleIcon filled className="w-[18px] h-[18px] shrink-0" />
          </motion.span>
        </motion.span>
        <motion.span
          aria-hidden="true"
          style={{ x: chatsLabelX, opacity: chatsLabelOpacity, scale: chatsLabelScale }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 flex items-center text-[15px] font-[550] leading-none tracking-[-0.01em] text-[#191919] dark:text-[#EBEBEB] whitespace-nowrap origin-left will-change-transform"
        >
          对话
        </motion.span>

        {/* Accessible hit targets (bound strictly to settled activeTab, zero mid-swipe layout mutation) */}
        <button
          type="button"
          role="tab"
          aria-selected={homeSelected}
          aria-label="主页"
          data-active={homeSelected}
          onClick={() => onSelectTab('home')}
          style={{ width: homeSelected ? expandedWidth : COMPACT_PILL_WIDTH }}
          className="absolute inset-y-0 left-0 z-10 rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-[#2383E2]"
        />
        <button
          type="button"
          role="tab"
          aria-selected={chatsSelected}
          aria-label="对话"
          data-active={chatsSelected}
          onClick={() => onSelectTab('chats')}
          style={{ width: chatsSelected ? expandedWidth : COMPACT_PILL_WIDTH }}
          className="absolute inset-y-0 right-0 z-10 rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-[#2383E2]"
        />
      </nav>
    </header>
  );
});
