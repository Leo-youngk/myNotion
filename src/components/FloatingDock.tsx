import React, { memo } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Search } from 'lucide-react';
import { NOTION_SPRINGS } from '../lib/motion';
import { useKeyboardOpen } from '../lib/viewport';
import type { RectLike } from './MobileOverlayShell';
import { NotionAiAvatar, NotionComposeIcon } from './NotionIcons';
import { NotionGlassButton } from './liquid-glass';

interface FloatingDockProps {
  composeLabel: string;
  onSearch: () => void;
  /** Receives the pill's on-screen rect so the AI card can zoom out of it. */
  onAskAi: (origin: RectLike) => void;
  onCompose: () => void;
  /** Finger down on the AI pill: load the chat panel now so the click can mount it synchronously. */
  onAskAiIntent?: () => void;
}

export function rectOf(el: Element): RectLike {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/**
 * Native Notion iOS 26 floating 3-piece dock, measured on a 440pt Pro Max: 48pt clear-glass
 * capsules, 28pt side margins, 12pt gaps, bottom edge 29pt above the glass (`--dock-bottom`).
 * The list keeps scrolling underneath and dissolves into the scroll-edge haze behind it.
 */
export const FloatingDock = memo(function FloatingDock({
  composeLabel,
  onSearch,
  onAskAi,
  onCompose,
  onAskAiIntent,
}: FloatingDockProps) {
  const isKeyboardOpen = useKeyboardOpen();

  return (
    <AnimatePresence initial={false}>
      {!isKeyboardOpen && (
        <motion.div
          key="floating-dock"
          data-glass-skip=""
          initial={{ y: 18, opacity: 0, scale: 0.96 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 18, opacity: 0, scale: 0.96 }}
          transition={NOTION_SPRINGS.dock}
          className="notion-bottom-fade-home pointer-events-none absolute inset-x-0 bottom-0 z-30 pt-5 px-7 sm:px-5 flex items-center gap-3"
          style={{ paddingBottom: 'var(--dock-bottom)' }}
        >
          <NotionGlassButton
            variant="dock"
            onClick={onSearch}
            aria-label="搜索"
            className="notion-glass-clear pointer-events-auto shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <Search className="relative z-10 w-[23px] h-[23px]" strokeWidth={2} />
          </NotionGlassButton>

          <NotionGlassButton
            variant="dock"
            onClick={(e) => onAskAi(rectOf(e.currentTarget))}
            onPointerDown={onAskAiIntent}
            aria-label="万事问 AI"
            className="notion-glass-clear pointer-events-auto flex-1 h-12 rounded-full pl-2 pr-4 flex items-center gap-2.5 text-left min-w-0"
          >
            <NotionAiAvatar size={32} disc="white" className="relative z-10 shrink-0" />
            <span className="relative z-10 text-[17px] font-normal text-[#73726E] dark:text-[#9B9A97] truncate select-none">
              万事问 AI
            </span>
          </NotionGlassButton>

          <NotionGlassButton
            variant="dock"
            onClick={onCompose}
            aria-label={composeLabel}
            title={composeLabel}
            className="notion-glass-clear pointer-events-auto shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionComposeIcon className="relative z-10 w-[24px] h-[24px]" />
          </NotionGlassButton>
        </motion.div>
      )}
    </AnimatePresence>
  );
});
