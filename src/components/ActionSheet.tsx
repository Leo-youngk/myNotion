import React, { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { animate, AnimatePresence, motion, useDragControls, useMotionValue, type PanInfo } from 'motion/react';
import { X } from 'lucide-react';
import { NOTION_SPRINGS } from '../lib/motion';
import { computeSheetMaxHeight, scrollFocusedFieldIntoView, useViewportMetrics } from '../lib/viewport';

const sheetStack: HTMLElement[] = [];
const inertBefore = new Map<HTMLElement, boolean>();
const focusSelector = 'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]';
function updateSheetInertness() {
  inertBefore.forEach((value, el) => { el.inert = value; });
  inertBefore.clear();
  const top = sheetStack.at(-1);
  if (!top?.parentElement) return;
  Array.from(top.parentElement.children).forEach((el) => {
    if (el instanceof HTMLElement && el !== top) {
      inertBefore.set(el, el.inert);
      el.inert = true;
    }
  });
}

interface ActionSheetProps {
  open: boolean;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  maxWidthClass?: string;
  autoFocusInput?: boolean;
  heightClass?: string;
}

export const ActionSheet: React.FC<ActionSheetProps> = ({
  open,
  title,
  subtitle,
  onClose,
  children,
  maxWidthClass = 'sm:max-w-[460px]',
  autoFocusInput = false,
  heightClass = '',
}) => {
  const controls = useDragControls();
  const dialog = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sheetY = useMotionValue(0);
  const suppressClickUntil = useRef(0);
  const isComposingRef = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  const viewport = useViewportMetrics();
  const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 640;
  const maxSheetHeight = computeSheetMaxHeight({
    viewportHeight: viewport.height,
    safeTop: viewport.safeTop,
    keyboardOpen: viewport.keyboardOpen,
    isDesktop,
    preferredRatio: 0.85,
  });

  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    const node = dialog.current;
    const focusWas = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetStack.push(node);
    updateSheetInertness();
    const frame = requestAnimationFrame(() => {
      const autoInput = autoFocusInput ? dialog.current?.querySelector<HTMLElement>('[autofocus], input, textarea') : null;
      if (autoInput) autoInput.focus({ preventScroll: true });
      else dialog.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (sheetStack.at(-1) !== node) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close.current(); }
      if (e.key !== 'Tab') return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(focusSelector)).filter((el) => !el.closest('[inert]') && el.getClientRects().length > 0);
      const first = items[0];
      const last = items.at(-1);
      if (!first) { e.preventDefault(); node.focus({ preventScroll: true }); }
      else if (e.shiftKey && (document.activeElement === first || !node.contains(document.activeElement))) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !node.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      cancelAnimationFrame(frame);
      const index = sheetStack.indexOf(node);
      if (index !== -1) sheetStack.splice(index, 1);
      updateSheetInertness();
      if (focusWas?.isConnected && !focusWas.closest('[inert]')) focusWas.focus({ preventScroll: true });
    };
  }, [open, autoFocusInput]);

  useLayoutEffect(() => {
    const el = content.current;
    if (!open || !el) return;
    let gesture: { x: number; y: number; lastY: number; lastT: number; velocity: number; active: boolean; blocked: boolean } | null = null;
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1 || sheetStack.at(-1) !== dialog.current) return;
      const target = e.target instanceof Element ? e.target : null;
      const editable = target?.closest('[data-sheet-scroll], textarea, input, select, [contenteditable=true]');
      const nestedScroll = target?.closest('.notion-scroll');
      if (editable || nestedScroll && nestedScroll !== el || el.scrollTop > 1) return;
      const t = e.touches[0];
      gesture = { x: t.clientX, y: t.clientY, lastY: t.clientY, lastT: performance.now(), velocity: 0, active: false, blocked: false };
    };
    const move = (e: TouchEvent) => {
      if (!gesture || gesture.blocked || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dy = t.clientY - gesture.y;
      const dx = t.clientX - gesture.x;
      if (!gesture.active) {
        if (dy < -6 || Math.abs(dx) > 10 && Math.abs(dx) > dy) { gesture.blocked = true; return; }
        if (dy < 8 || dy < Math.abs(dx) * 1.2) return;
        gesture.active = true;
        sheetY.stop();
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      gesture.velocity = (t.clientY - gesture.lastY) / Math.max(8, now - gesture.lastT) * 1000;
      gesture.lastY = t.clientY;
      gesture.lastT = now;
      sheetY.set(Math.max(0, dy));
    };
    const end = (e: TouchEvent) => {
      const g = gesture;
      gesture = null;
      if (!g?.active) return;
      suppressClickUntil.current = performance.now() + 300;
      const velocity = performance.now() - g.lastT > 90 ? 0 : g.velocity;
      if (e.type !== 'touchcancel' && (sheetY.get() > 84 && velocity > -220 || velocity > 400)) close.current();
      else animate(sheetY, 0, NOTION_SPRINGS.actionSheet);
    };
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
    };
  }, [open, sheetY]);

  const handleDragEnd = (_event: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) => {
    if (info.offset.y > 84 && info.velocity.y > -220 || info.velocity.y > 400) {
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
          tabIndex={-1}
          onClickCapture={(e) => {
            if (performance.now() < suppressClickUntil.current) { e.preventDefault(); e.stopPropagation(); }
          }}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="absolute inset-0 bg-black/24 dark:bg-black/42"
            onClick={onClose}
          />
          <motion.div
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0 }}
            transition={NOTION_SPRINGS.actionSheet}
            drag="y"
            dragListener={false}
            dragControls={controls}
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0, bottom: 1 }}
            onDragEnd={handleDragEnd}
            className={`relative z-10 w-full ${maxWidthClass} ${heightClass} flex flex-col will-change-transform rounded-t-[26px] sm:rounded-[22px] bg-[#FFFFFF] dark:bg-[#252523] border-t sm:border border-black/[0.08] dark:border-white/[0.10] shadow-[0_-12px_42px_rgba(0,0,0,0.16)] sm:shadow-[0_20px_56px_rgba(0,0,0,0.24)] overflow-hidden`}
            style={{
              y: sheetY,
              maxHeight: `${maxSheetHeight}px`,
              paddingBottom: viewport.keyboardOpen ? '8px' : 'var(--sheet-bottom)',
            }}
          >
            {/* Mobile iOS drag grabber */}
            <div
              onPointerDown={(event) => controls.start(event)}
              className="sm:hidden shrink-0 flex justify-center pt-2.5 pb-1 touch-none cursor-grab active:cursor-grabbing"
            >
              <div className="w-9 h-[4.5px] rounded-full bg-black/[0.16] dark:bg-white/[0.22]" />
            </div>

            {(title || subtitle) && (
              <div className="shrink-0 px-4 pt-2 pb-3 flex items-center justify-between gap-3 border-b border-black/[0.06] dark:border-white/[0.07]">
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
                  data-glass-press="subtle"
                  onClick={onClose}
                  aria-label="关闭弹窗"
                  className="notion-press shrink-0 w-8 h-8 rounded-full bg-black/[0.045] dark:bg-white/[0.07] flex items-center justify-center text-[#787774] dark:text-[#ABA9A4] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                >
                  <X className="w-4 h-4" strokeWidth={2.1} />
                </button>
              </div>
            )}

            <div
              ref={content}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
                const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                window.requestAnimationFrame(() => scrollFocusedFieldIntoView(content.current, active, false));
              }}
              onFocusCapture={(e) => {
                const target = e.target instanceof HTMLElement ? e.target : null;
                window.requestAnimationFrame(() => scrollFocusedFieldIntoView(content.current, target, isComposingRef.current));
                window.setTimeout(() => scrollFocusedFieldIntoView(content.current, target, isComposingRef.current), 150);
              }}
              className="notion-scroll flex-1 min-h-0 px-2 py-2 scroll-pb-6"
            >
              {children}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    portalTarget
  );
};
