import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Search } from 'lucide-react';
import { NOTION_SPRINGS } from '../lib/motion';
import { NotionAiAvatar, NotionComposeIcon } from './NotionIcons';

interface FloatingDockProps {
  visible?: boolean;
  composeLabel: string;
  onSearch: () => void;
  onAskAi: () => void;
  onCompose: () => void;
}

/**
 * Native Notion iOS Floating 3-Piece Liquid Glass Dock (Video 00:00, 01:07, 01:52).
 * Content scrolls smoothly beneath the frosted white/dark pills with a soft bottom fade.
 */
export const FloatingDock: React.FC<FloatingDockProps> = ({
  visible = true,
  composeLabel,
  onSearch,
  onAskAi,
  onCompose,
}) => {
  return (
    <AnimatePresence initial={false}>
      {visible && (
        <motion.div
          key="floating-dock"
          initial={{ y: 20, opacity: 0, scale: 0.96 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 20, opacity: 0, scale: 0.96 }}
          transition={NOTION_SPRINGS.dock}
          className="notion-bottom-fade pointer-events-none absolute inset-x-0 bottom-0 z-30 pt-6 px-4 sm:px-5 flex items-center gap-2.5"
          style={{ paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
        >
          {/* Left: Search circular Liquid Glass button */}
          <button
            type="button"
            onClick={onSearch}
            aria-label="全局搜索"
            className="pointer-events-auto notion-glass notion-press shrink-0 w-[46px] h-[46px] rounded-full flex items-center justify-center text-[#191919] dark:text-[#EBEBEB]"
          >
            <Search className="w-[19px] h-[19px]" strokeWidth={1.85} />
          </button>

          {/* Center: Ask AI floating Liquid Glass pill */}
          <button
            type="button"
            onClick={onAskAi}
            aria-label="万事问 AI"
            className="pointer-events-auto notion-glass notion-press flex-1 h-[46px] rounded-full px-3 flex items-center gap-2 text-left min-w-0"
          >
            <NotionAiAvatar size={26} className="shrink-0" />
            <span className="text-[15.5px] text-[#8E8D89] dark:text-[#9B9A97] truncate select-none">
              万事问 AI
            </span>
          </button>

          {/* Right: Compose circular Liquid Glass button */}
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
};
