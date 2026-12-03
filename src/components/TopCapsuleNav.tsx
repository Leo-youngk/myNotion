import React, { memo, useLayoutEffect, useRef, useState } from 'react';
import { motion, useMotionValue, useSpring, useTransform, type MotionValue } from 'motion/react';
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
  onScrubStart?: () => void;
  onScrubProgress?: (progress: number) => void;
  onScrubEnd?: (targetTab: MainTab) => void;
}

// Measured on native Notion iOS (440pt Pro Max): 44pt tall capsules, 53pt icon-only pills, 8pt gaps,
// 22pt glyph boxes with the 16pt label 6pt after the icon.
const COMPACT_PILL_WIDTH = 53;
const NAV_GAP = 8;
const PILL_RADIUS = 22;
const LABEL_HALF_SHIFT = 19;
const ICON_TO_LABEL_OFFSET = 17;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function expandedWidthFor(trackWidth: number): number {
  return Math.max(COMPACT_PILL_WIDTH + 24, trackWidth - COMPACT_PILL_WIDTH - NAV_GAP);
}

/**
 * Native Notion iOS 26 top capsule navigation:
 * - 100% GPU-composited liquid pill morphing via clip-path + translate3d + scaleY + opacity.
 * - Reactive `trackWidthMv` MotionValue ensures exact geometry on any width (including 440pt Pro Max)
 *   from frame 0 without waiting for a scroll event.
 * - Supports both body swipe-to-morph (synced to pager scroll) and direct horizontal scrub on the bar.
 */
export const TopCapsuleNav = memo(function TopCapsuleNav({
  activeTab,
  progress,
  userInitial,
  onSelectTab,
  onOpenSettings,
  onScrubStart,
  onScrubProgress,
  onScrubEnd,
}: TopCapsuleNavProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const trackWidthMv = useMotionValue(280);
  const [trackWidth, setTrackWidth] = useState(280);

  // Spring-damped liquid progress for organic pill expansion/contraction and zero frame-step jitter
  const smooth = useSpring(progress, { stiffness: 520, damping: 38, mass: 0.55 });

  useLayoutEffect(() => {
    const el = navRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 100) {
        trackWidthMv.set(w);
        setTrackWidth(w);
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [trackWidthMv]);

  const expandedWidth = expandedWidthFor(trackWidth);

  // Pure GPU clip-path insets + Mode g liquid mid-transit vertical compression (~11% at midpoint)
  const homeClip = useTransform([smooth, trackWidthMv], ([p, w]: number[]) => {
    const clamped = clamp01(p);
    const exp = expandedWidthFor(w);
    const delta = exp - COMPACT_PILL_WIDTH;
    const splitLeft = exp - clamped * delta;
    const rightInset = Math.max(0, w - splitLeft);
    return `inset(0px ${rightInset.toFixed(1)}px 0px 0px round ${PILL_RADIUS}px)`;
  });
  const chatsClip = useTransform([smooth, trackWidthMv], ([p, w]: number[]) => {
    const clamped = clamp01(p);
    const exp = expandedWidthFor(w);
    const delta = exp - COMPACT_PILL_WIDTH;
    const splitRight = exp - clamped * delta + NAV_GAP;
    const leftInset = Math.max(0, splitRight);
    return `inset(0px 0px 0px ${leftInset.toFixed(1)}px round ${PILL_RADIUS}px)`;
  });
  const transitScaleY = useTransform(smooth, (p) => {
    const clamped = clamp01(p);
    return 1 - Math.sin(clamped * Math.PI) * 0.09;
  });

  // Smooth GPU opacity crossfades for active capsule fill & icon states (zero mid-swipe state commits)
  const homeActiveOpacity = useTransform(smooth, [0.18, 0.72], [1, 0]);
  const homeIdleOpacity = useTransform(smooth, [0.18, 0.72], [0, 1]);
  const chatsActiveOpacity = useTransform(smooth, [0.28, 0.82], [0, 1]);
  const chatsIdleOpacity = useTransform(smooth, [0.28, 0.82], [1, 0]);

  // Pure GPU translateX & opacity for icons and labels
  const homeIconX = useTransform([smooth, trackWidthMv], ([p, w]: number[]) => {
    const clamped = clamp01(p);
    const exp = expandedWidthFor(w);
    const delta = exp - COMPACT_PILL_WIDTH;
    const cx = (exp - clamped * delta) / 2;
    const shift = Math.max(0, 1 - clamped * 2.2) * LABEL_HALF_SHIFT;
    return cx - shift;
  });
  const homeLabelX = useTransform(homeIconX, (x) => x + ICON_TO_LABEL_OFFSET);
  const homeLabelOpacity = useTransform(smooth, [0, 0.34], [1, 0]);
  const homeLabelScale = useTransform(smooth, [0, 0.4], [1, 0.92]);

  const chatsIconX = useTransform([smooth, trackWidthMv], ([p, w]: number[]) => {
    const clamped = clamp01(p);
    const exp = expandedWidthFor(w);
    const delta = exp - COMPACT_PILL_WIDTH;
    const splitRight = exp - clamped * delta + NAV_GAP;
    const cx = (splitRight + w) / 2;
    const shift = Math.max(0, (clamped - 0.54) / 0.46) * LABEL_HALF_SHIFT;
    return cx - shift;
  });
  const chatsLabelX = useTransform(chatsIconX, (x) => x + ICON_TO_LABEL_OFFSET);
  const chatsLabelOpacity = useTransform(smooth, [0.66, 1], [0, 1]);
  const chatsLabelScale = useTransform(smooth, [0.6, 1], [0.92, 1]);

  // Direct horizontal scrub gesture on the top capsule track
  const scrubRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastT: number;
    vx: number;
    startProgress: number;
    dragging: boolean;
    lockedOut: boolean;
  } | null>(null);
  const suppressClickUntilRef = useRef(0);

  const handleNavTouchStart = (e: React.TouchEvent) => {
    if (!onScrubProgress || e.touches.length !== 1) return;
    const t = e.touches[0];
    scrubRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      lastX: t.clientX,
      lastT: performance.now(),
      vx: 0,
      startProgress: clamp01(progress.get()),
      dragging: false,
      lockedOut: false,
    };
  };

  const handleNavTouchMove = (e: React.TouchEvent) => {
    const st = scrubRef.current;
    if (!st || st.lockedOut || !onScrubProgress || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;
    const now = performance.now();
    const dt = Math.max(8, now - st.lastT);
    st.vx = ((t.clientX - st.lastX) / dt) * 1000;
    st.lastX = t.clientX;
    st.lastT = now;

    if (!st.dragging) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        st.lockedOut = true;
        return;
      }
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.1) {
        st.dragging = true;
        onScrubStart?.();
      } else {
        return;
      }
    }

    const span = Math.max(120, trackWidthMv.get() - COMPACT_PILL_WIDTH);
    const nextProgress = clamp01(st.startProgress + dx / span);
    onScrubProgress(nextProgress);
  };

  const finishScrub = () => {
    const st = scrubRef.current;
    scrubRef.current = null;
    if (!st || !st.dragging) return;
    suppressClickUntilRef.current = performance.now() + 260;
    const current = clamp01(progress.get());
    const vx = performance.now() - st.lastT > 90 ? 0 : st.vx;
    let target: MainTab;
    if (vx > 220) target = 'chats';
    else if (vx < -220) target = 'home';
    else target = current >= 0.5 ? 'chats' : 'home';
    onScrubEnd?.(target);
  };

  const handleTabClick = (tab: MainTab) => {
    if (performance.now() < suppressClickUntilRef.current) return;
    onSelectTab(tab);
  };

  const homeSelected = activeTab === 'home';
  const chatsSelected = activeTab === 'chats';

  return (
    <header
      data-ui-header
      data-glass-skip=""
      className="notion-top-fade notion-top-fade-home pointer-events-none absolute inset-x-0 top-0 z-20 pl-[18px] pr-4 sm:px-5 pb-3.5 flex items-center gap-1"
      style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 6px))' }}
    >
      <div aria-hidden="true" className="notion-safe-top-shield notion-safe-top-shield-home" />

      {/* Native workspace avatar: frosted ring with a hairline outline around a soft gray disc. */}
      <NotionGlassButton
        variant="ring"
        onClick={onOpenSettings}
        aria-label="打开设置"
        title="设置"
        className="pointer-events-auto shrink-0 w-11 h-11 mr-[3px] rounded-full flex items-center justify-center bg-white/75 dark:bg-white/[0.06] shadow-[inset_0_0_0_0.75px_rgba(0,0,0,0.17),0_1px_2px_rgba(0,0,0,0.04)] dark:shadow-[inset_0_0_0_0.75px_rgba(255,255,255,0.16)]"
      >
        <span className="relative z-10 w-[30px] h-[30px] rounded-full bg-[#ECECEA] dark:bg-white/[0.1] flex items-center justify-center text-[18px] font-normal leading-none text-[#76756F] dark:text-[#BDBCB8]">
          {userInitial}
        </span>
      </NotionGlassButton>

      <nav
        ref={navRef}
        aria-label="主导航"
        role="tablist"
        data-glass-press="subtle"
        onTouchStart={handleNavTouchStart}
        onTouchMove={handleNavTouchMove}
        onTouchEnd={finishScrub}
        onTouchCancel={finishScrub}
        className="pointer-events-auto relative flex-1 min-w-0 h-11 select-none rounded-full touch-none"
      >
        {/* Home capsule: idle base + GPU-faded active highlight */}
        <motion.div
          aria-hidden="true"
          data-capsule-home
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
          data-capsule-chats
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
          className="pointer-events-none absolute top-0 bottom-0 left-0 -ml-[11px] w-[22px] flex items-center justify-center will-change-transform"
        >
          <motion.span
            style={{ opacity: homeIdleOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#8A8985] dark:text-[#9B9A97]"
          >
            <NotionHomeIcon filled={false} className="w-[22px] h-[22px] shrink-0" />
          </motion.span>
          <motion.span
            style={{ opacity: homeActiveOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionHomeIcon filled className="w-[22px] h-[22px] shrink-0" />
          </motion.span>
        </motion.span>
        <motion.span
          aria-hidden="true"
          style={{ x: homeLabelX, opacity: homeLabelOpacity, scale: homeLabelScale }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 flex items-center text-[16px] font-[560] leading-none tracking-[-0.005em] text-[#191919] dark:text-[#EBEBEB] whitespace-nowrap origin-left will-change-transform"
        >
          主页
        </motion.span>

        {/* GPU-composited Chats icon (crossfading filled <-> outline) & label */}
        <motion.span
          aria-hidden="true"
          style={{ x: chatsIconX }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 -ml-[11px] w-[22px] flex items-center justify-center will-change-transform"
        >
          <motion.span
            style={{ opacity: chatsIdleOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#8A8985] dark:text-[#9B9A97]"
          >
            <NotionChatBubbleIcon filled={false} className="w-[22px] h-[22px] shrink-0" />
          </motion.span>
          <motion.span
            style={{ opacity: chatsActiveOpacity }}
            className="absolute inset-0 flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionChatBubbleIcon filled className="w-[22px] h-[22px] shrink-0" />
          </motion.span>
        </motion.span>
        <motion.span
          aria-hidden="true"
          style={{ x: chatsLabelX, opacity: chatsLabelOpacity, scale: chatsLabelScale }}
          className="pointer-events-none absolute top-0 bottom-0 left-0 flex items-center text-[16px] font-[560] leading-none tracking-[-0.005em] text-[#191919] dark:text-[#EBEBEB] whitespace-nowrap origin-left will-change-transform"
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
          onClick={() => handleTabClick('home')}
          style={{ width: homeSelected ? expandedWidth : COMPACT_PILL_WIDTH }}
          className="absolute inset-y-0 left-0 z-10 rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-[#2383E2]"
        />
        <button
          type="button"
          role="tab"
          aria-selected={chatsSelected}
          aria-label="对话"
          data-active={chatsSelected}
          onClick={() => handleTabClick('chats')}
          style={{ width: chatsSelected ? expandedWidth : COMPACT_PILL_WIDTH }}
          className="absolute inset-y-0 right-0 z-10 rounded-full cursor-pointer focus-visible:outline-2 focus-visible:outline-[#2383E2]"
        />
      </nav>
    </header>
  );
});
