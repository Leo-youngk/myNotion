import React, { useEffect } from 'react';
import { AnimatePresence, motion, type PanInfo } from 'motion/react';
import { X } from 'lucide-react';
import { NOTION_SPRINGS } from '../lib/motion';

interface ActionSheetProps {
  open: boolean;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidthClass?: string;
}

export const ActionSheet: React.FC<ActionSheetProps> = ({
  open,
  title,
  subtitle,
  onClose,
  children,
  maxWidthClass = 'sm:max-w-[460px]',
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleDragEnd = (_event: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) => {
    if (info.offset.y > 88 || info.velocity.y > 420) {
      onClose();
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center"
          role="dialog"
          aria-modal="true"
          aria-label={title || '操作菜单'}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="absolute inset-0 bg-black/52 backdrop-blur-[3px]"
            onClick={onClose}
          />
          <motion.div
            initial={{ y: '100%', opacity: 0.85 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.7 }}
            transition={NOTION_SPRINGS.actionSheet}
            drag="y"
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0.04, bottom: 0.38 }}
            onDragEnd={handleDragEnd}
            className={`relative z-10 w-full ${maxWidthClass} max-h-[84dvh] flex flex-col rounded-t-[24px] sm:rounded-[20px] bg-[#FFFFFF] dark:bg-[#262624] border-t sm:border border-black/[0.08] dark:border-white/[0.09] shadow-2xl overflow-hidden will-change-transform`}
            style={{ paddingBottom: 'calc(var(--safe-bottom) + 8px)' }}
          >
            {/* Mobile iOS drag grabber */}
            <div className="sm:hidden flex justify-center pt-2.5 pb-1 cursor-grab active:cursor-grabbing">
              <div className="w-9 h-1 rounded-full bg-black/15 dark:bg-white/22" />
            </div>

            {(title || subtitle) && (
              <div className="px-4 pt-2.5 pb-3 flex items-center justify-between gap-3 border-b border-black/[0.06] dark:border-white/[0.07]">
                <div className="min-w-0">
                  {title && (
                    <h2 className="text-[16px] font-semibold text-[#272725] dark:text-[#EBEBEB] truncate">
                      {title}
                    </h2>
                  )}
                  {subtitle && (
                    <p className="text-[12.5px] text-[#777773] dark:text-[#ABA9A4] truncate mt-0.5">
                      {subtitle}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭弹窗"
                  className="notion-press shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.08]"
                >
                  <X className="w-[18px] h-[18px]" />
                </button>
              </div>
            )}

            <div className="notion-scroll flex-1 px-2 py-2">{children}</div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
