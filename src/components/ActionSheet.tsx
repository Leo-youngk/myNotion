import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useDragControls, type PanInfo } from 'motion/react';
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
  const controls = useDragControls();
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (!open) return;
    const focusWas = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => {
      const autoInput = dialog.current?.querySelector<HTMLElement>('[autofocus], input, textarea');
      if (autoInput) autoInput.focus({ preventScroll: true });
      else dialog.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      const top = Array.from(document.querySelectorAll('[aria-modal=true]')).at(-1);
      if (e.key === 'Escape' && top === dialog.current) close.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      cancelAnimationFrame(frame);
      if (focusWas?.isConnected && !focusWas.closest('[inert]')) focusWas.focus({ preventScroll: true });
    };
  }, [open]);

  const handleDragEnd = (_event: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) => {
    if (info.offset.y > 84 || info.velocity.y > 400) {
      onClose();
    }
  };

  const portalTarget = typeof document !== 'undefined' ? document.getElementById('root') || document.body : null;
  if (!portalTarget) return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <div
          ref={dialog}
          data-glass-skip=""
          className="absolute inset-0 z-[220] flex items-end sm:items-center justify-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label={title || '操作菜单'}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="absolute inset-0 bg-black/36 dark:bg-black/55 backdrop-blur-[2px]"
            onClick={onClose}
          />
          <motion.div
            initial={{ y: '100%', opacity: 0.9 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.78 }}
            transition={NOTION_SPRINGS.actionSheet}
            drag="y"
            dragListener={false}
            dragControls={controls}
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0.04, bottom: 0.38 }}
            onDragEnd={handleDragEnd}
            className={`relative z-10 w-full ${maxWidthClass} max-h-[85%] flex flex-col rounded-t-[26px] sm:rounded-[22px] bg-[#FFFFFF]/98 dark:bg-[#252523]/98 backdrop-blur-2xl border-t sm:border border-black/[0.08] dark:border-white/[0.10] shadow-[0_-12px_42px_rgba(0,0,0,0.16)] sm:shadow-[0_20px_56px_rgba(0,0,0,0.24)] overflow-hidden`}
            style={{ paddingBottom: 'var(--sheet-bottom)' }}
          >
            {/* Mobile iOS drag grabber */}
            <div
              onPointerDown={(event) => controls.start(event)}
              className="sm:hidden flex justify-center pt-2.5 pb-1 touch-none cursor-grab active:cursor-grabbing"
            >
              <div className="w-9 h-[4.5px] rounded-full bg-black/[0.16] dark:bg-white/[0.22]" />
            </div>

            {(title || subtitle) && (
              <div className="px-4 pt-2 pb-3 flex items-center justify-between gap-3 border-b border-black/[0.06] dark:border-white/[0.07]">
                <div className="min-w-0">
                  {title && (
                    <h2 className="text-[16px] font-semibold text-[#191919] dark:text-[#EBEBEB] truncate">
                      {title}
                    </h2>
                  )}
                  {subtitle && (
                    <p className="text-[12.5px] text-[#787774] dark:text-[#9B9A97] truncate mt-0.5">
                      {subtitle}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭弹窗"
                  className="notion-press shrink-0 w-8 h-8 rounded-full bg-black/[0.045] dark:bg-white/[0.07] flex items-center justify-center text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                >
                  <X className="w-4 h-4" strokeWidth={2.1} />
                </button>
              </div>
            )}

            <div className="notion-scroll flex-1 px-2 py-2">{children}</div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    portalTarget
  );
};
