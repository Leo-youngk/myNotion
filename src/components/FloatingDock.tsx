import React, { memo } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Search } from 'lucide-react';
import { NOTION_SPRINGS } from '../lib/motion';
import { useVisualViewport } from '../lib/viewport';
import type { RectLike } from './MobileOverlayShell';
import { NotionAiAvatar, NotionComposeIcon } from './NotionIcons';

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
 * Native Notion iOS floating 3-piece Liquid Glass dock (Video 00:00, 01:07, 01:52).
 * Owns its keyboard subscription so the rest of the app doesn't re-render while the
 * iOS keyboard animates.
 */
export const FloatingDock = memo(function FloatingDock({ composeLabel, onSearch, onAskAi, onCompose }: FloatingDockProps) {
  const { isKeyboardOpen } = useVisualViewport();

  return (
    <AnimatePresence initial={false}>
      {!isKeyboardOpen && (
        <motion.div
          key="floating-dock"
          initial={{ y: 20, opacity: 0, scale: 0.96 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 20, opacity: 0, scale: 0.96 }}
          transition={NOTION_SPRINGS.dock}
          className="notion-bottom-fade notion-bottom-fade-home pointer-events-none absolute inset-x-0 bottom-0 z-30 pt-6 px-4 sm:px-5 flex items-center gap-2.5"
          style={{ paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
        >
          <button
            type="button"
            onClick={onSearch}
            aria-label="全局搜索"
            className="pointer-events-auto notion-glass notion-press shrink-0 w-[46px] h-[46px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <Search className="w-[19px] h-[19px]" strokeWidth={1.85} />
          </button>

          <button
            type="button"
            onClick={(e) => onAskAi(rectOf(e.currentTarget))}
            aria-label="万事问 AI"
            className="pointer-events-auto notion-glass notion-press flex-1 h-[46px] rounded-full px-3 flex items-center gap-2 text-left min-w-0"
          >
            <NotionAiAvatar size={26} className="shrink-0" />
            <span className="notion-ui-text text-[#8E8D89] dark:text-[#9B9A97] truncate select-none">万事问 AI</span>
          </button>

          <button
            type="button"
            onClick={onCompose}
            aria-label={composeLabel}
            title={composeLabel}
            className="pointer-events-auto notion-glass notion-press shrink-0 w-[46px] h-[46px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <NotionComposeIcon className="w-[19px] h-[19px]" />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
});
