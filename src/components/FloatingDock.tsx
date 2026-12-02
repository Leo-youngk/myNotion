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
}

export function rectOf(el: Element): RectLike {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/**
 * Native Notion iOS 26 floating 3-piece Liquid Glass dock.
 * Powered by bilalgursen/liquid-glass WebGL2 refracting lenses with spring & gel-pull physics,
 * seated snugly above the Home Indicator via --dock-bottom (eliminating bottom safe-area dead space).
 */
export const FloatingDock = memo(function FloatingDock({
  composeLabel,
  onSearch,
  onAskAi,
  onCompose,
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
          className="notion-bottom-fade notion-bottom-fade-home pointer-events-none absolute inset-x-0 bottom-0 z-30 pt-5 px-4 sm:px-5 flex items-center gap-2.5"
          style={{ paddingBottom: 'var(--dock-bottom)' }}
        >
          <NotionGlassButton
            variant="dock"
            onClick={onSearch}
            aria-label="全局搜索"
            className="pointer-events-auto shrink-0 w-[48px] h-[48px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <Search className="relative z-10 w-[19px] h-[19px]" strokeWidth={1.9} />
          </NotionGlassButton>

          <NotionGlassButton
            variant="dock"
            onClick={(e) => onAskAi(rectOf(e.currentTarget))}
            aria-label="万事问 AI"
            className="pointer-events-auto flex-1 h-[48px] rounded-full px-3.5 flex items-center gap-2.5 text-left min-w-0"
          >
            <NotionAiAvatar size={26} className="relative z-10 shrink-0" />
            <span className="relative z-10 text-[16px] font-normal text-[#787774] dark:text-[#9B9A97] truncate select-none">
              万事问 AI
            </span>
          </NotionGlassButton>

          <NotionGlassButton
            variant="dock"
            onClick={onCompose}
            aria-label={composeLabel}
            title={composeLabel}
            className="pointer-events-auto shrink-0 w-[48px] h-[48px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionComposeIcon className="relative z-10 w-[19px] h-[19px]" />
          </NotionGlassButton>
        </motion.div>
      )}
    </AnimatePresence>
  );
});
