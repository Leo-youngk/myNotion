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
          className="pointer-events-none absolute inset-x-0 bottom-0 z-30 px-5 sm:px-6 flex items-center gap-2.5"
          style={{ paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
        >
          {/* Left: Search circular glass button */}
          <button
            type="button"
            onClick={onSearch}
            aria-label="全局搜索"
            className="pointer-events-auto notion-glass notion-press shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] focus-visible:outline-2 focus-visible:outline-[#2383E2]"
          >
            <Search className="w-[20px] h-[20px]" strokeWidth={1.85} />
          </button>

          {/* Center: Ask AI floating glass pill */}
          <button
            type="button"
            onClick={onAskAi}
            aria-label="万事问 AI"
            className="pointer-events-auto notion-glass notion-press flex-1 h-12 rounded-full px-3 flex items-center gap-2.5 text-left min-w-0 focus-visible:outline-2 focus-visible:outline-[#2383E2]"
          >
            <NotionAiAvatar size={28} className="shrink-0" />
            <span className="text-[15.5px] text-[#777773] dark:text-[#ABA9A4] truncate select-none">
              万事问 AI
            </span>
          </button>

          {/* Right: Compose circular glass button */}
          <button
            type="button"
            onClick={onCompose}
            aria-label={composeLabel}
            title={composeLabel}
            className="pointer-events-auto notion-glass notion-press shrink-0 w-12 h-12 rounded-full flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] focus-visible:outline-2 focus-visible:outline-[#2383E2]"
          >
            <NotionComposeIcon className="w-[20px] h-[20px]" />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
