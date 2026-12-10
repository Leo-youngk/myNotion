import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, useDragControls } from 'motion/react';
import { NOTION_SPRINGS } from '../lib/motion';
import {
  computeSheetMaxHeight,
  scrollFocusedFieldIntoView,
  useViewportMetrics,
} from '../lib/viewport';

const sheetStack: HTMLElement[] = [];
const inertBefore = new Map<HTMLElement, boolean>();

function syncSheetInertness() {
  inertBefore.forEach((value, el) => {
    el.inert = value;
  });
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

export interface ViewportSheetProps {
  onClose: () => void;
  ariaLabel?: string;
  maxWidthClass?: string;
  /** Optional element ref to focus gently once the sheet entrance settles (avoids iOS mid-spring jumps). */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** Sticky header rendered above the scrollable body. Receives a drag starter for swipe-down dismiss. */
  header?: (startDrag: (e: React.PointerEvent) => void) => React.ReactNode;
  /** Optional sticky footer pinned below the scrollable body. */
  footer?: React.ReactNode;
  /** Main sheet content rendered inside a keyboard-aware scrollable container. */
  children: React.ReactNode;
  /** Optional wrapper element for `<form>` semantics spanning header + body + footer. */
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
  /** Extra classes for the scrollable body container. */
  bodyClassName?: string;
  /** Extra classes for the sheet card itself. */
  sheetClassName?: string;
  /** Z-index layer (default 1200). */
  zIndexClass?: string;
}

/**
 * Unified keyboard- and VisualViewport-aware bottom/center sheet.
 *
 * Mounts via portal into `#root` using `absolute inset-0` (never `position: fixed`),
 * because `#root` tracks `VisualViewport.height` & `VisualViewport.offsetTop` on iOS Safari
 * and Standalone PWAs. As a result, when the iOS software keyboard opens:
 * - The sheet automatically rides cleanly above the keyboard.
 * - Sticky header actions (Close / Save) stay reachable inside the visible area.
 * - The body scrolls smoothly within the remaining height and scrolls focused inputs into view
 *   without interrupting IME composition.
 */
export const ViewportSheet: React.FC<ViewportSheetProps> = ({
  onClose,
  ariaLabel = '弹窗',
  maxWidthClass = 'sm:max-w-[480px]',
  initialFocusRef,
  header,
  footer,
  children,
  onSubmit,
  bodyClassName = 'px-5 pb-5',
  sheetClassName = '',
  zIndexClass = 'z-[1200]',
}) => {
  const dragControls = useDragControls();
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const didInitialFocusRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const viewport = useViewportMetrics();
  const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 640;
  const maxSheetHeight = computeSheetMaxHeight({
    viewportHeight: viewport.height,
    safeTop: viewport.safeTop,
    keyboardOpen: viewport.keyboardOpen,
    isDesktop,
  });

  const startDrag = useCallback(
    (e: React.PointerEvent) => {
      dragControls.start(e);
    },
    [dragControls],
  );

  // Track IME composition and keep focused fields visible inside the sheet body.
  const ensureFocusedVisible = useCallback(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!active || !bodyRef.current?.contains(active)) return;
    scrollFocusedFieldIntoView(bodyRef.current, active, isComposingRef.current);
  }, []);

  useEffect(() => {
    if (!viewport.keyboardOpen) return;
    const raf = window.requestAnimationFrame(ensureFocusedVisible);
    const timer = window.setTimeout(ensureFocusedVisible, 120);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [viewport.keyboardOpen, viewport.height, ensureFocusedVisible]);

  // Modal stack inertness + Escape key + focus restoration.
  useLayoutEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheetStack.push(node);
    syncSheetInertness();

    const onKeyDown = (e: KeyboardEvent) => {
      if (sheetStack.at(-1) !== node) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      const idx = sheetStack.indexOf(node);
      if (idx !== -1) sheetStack.splice(idx, 1);
      syncSheetInertness();
      if (previouslyFocused?.isConnected && !previouslyFocused.closest('[inert]')) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  // Focus initial field gently once mounted on desktop (on touch phones, let user tap or wait until spring settles to avoid mid-transition jump).
  useEffect(() => {
    if (!initialFocusRef || didInitialFocusRef.current) return;
    const isCoarsePointer = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isCoarsePointer) return;
    didInitialFocusRef.current = true;
    const timer = window.setTimeout(() => {
      const target = initialFocusRef.current;
      if (target && target.isConnected) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [initialFocusRef]);

  const portalTarget = typeof document !== 'undefined' ? document.getElementById('root') || document.body : null;
  if (!portalTarget) return null;

  const innerContent = (
    <>
      <div
        onPointerDown={startDrag}
        className="shrink-0 pt-2.5 pb-1 flex justify-center cursor-grab active:cursor-grabbing touch-none sm:hidden"
        aria-hidden="true"
      >
        <span className="w-10 h-1 rounded-full bg-[var(--border-strong)]" />
      </div>

      {header && <div className="shrink-0">{header(startDrag)}</div>}

      <div
        ref={bodyRef}
        data-sheet-scroll=""
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
          window.requestAnimationFrame(ensureFocusedVisible);
        }}
        onFocusCapture={() => {
          window.requestAnimationFrame(ensureFocusedVisible);
          window.setTimeout(ensureFocusedVisible, 160);
        }}
        className={`notion-scroll flex-1 min-h-0 overflow-y-auto overscroll-contain scroll-pb-6 ${bodyClassName}`}
      >
        {children}
      </div>

      {footer && <div className="shrink-0">{footer}</div>}
    </>
  );

  return createPortal(
    <motion.div
      ref={dialogRef}
      data-viewport-sheet=""
      data-glass-skip=""
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      className={`absolute inset-0 ${zIndexClass} bg-black/40 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4`}
      style={{
        paddingTop: isDesktop ? undefined : 'max(10px, var(--safe-top))',
      }}
      onClick={onClose}
    >
      <motion.div
        initial={{ y: '100%', opacity: 0.94 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: '100%', opacity: 0.94 }}
        transition={NOTION_SPRINGS.iosSheet}
        drag="y"
        dragControls={dragControls}
        dragListener={false}
        dragConstraints={{ top: 0, bottom: 0 }}
        dragElastic={{ top: 0.04, bottom: 0.45 }}
        onDragEnd={(_e, info) => {
          if (info.offset.y > 90 || info.velocity.y > 500) onClose();
        }}
        onClick={(e) => e.stopPropagation()}
        style={{
          maxHeight: `${maxSheetHeight}px`,
          paddingBottom: viewport.keyboardOpen ? '8px' : 'var(--sheet-bottom)',
        }}
        className={`w-full ${maxWidthClass} flex flex-col rounded-t-[28px] sm:rounded-[28px] bg-[var(--surface-composer)] shadow-2xl overflow-hidden will-change-transform ${sheetClassName}`}
      >
        {onSubmit ? (
          <form onSubmit={onSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            {innerContent}
          </form>
        ) : (
          innerContent
        )}
      </motion.div>
    </motion.div>,
    portalTarget,
  );
};
