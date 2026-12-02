import React, { useEffect, useRef } from 'react';
import { animate, motion, useMotionValue, useTransform, type MotionValue } from 'motion/react';
import { NOTION_SPRINGS } from '../lib/motion';

export interface ModalPullHandlers {
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
}

interface MobileOverlayShellProps {
  presentation: 'push' | 'modal';
  /** Drives underlying shell parallax & dimming scrim (0 = closed, 1 = fully open) */
  overlayProgress: MotionValue<number>;
  onDismiss: () => void;
  children: (modalPullHandlers: ModalPullHandlers) => React.ReactNode;
}

/**
 * Native iOS interactive overlay container:
 * - 'push': slides in from right; supports 1:1 left-edge swipe-back gesture with live
 *   underlying shell parallax (-24% -> 0%) and dimming scrim fade (Video 01:06-01:13, 01:51).
 * - 'modal': rises up from bottom dock; supports 1:1 pull-down card shrink with rounded
 *   corners & scale morph (Video 02:02-02:07).
 */
export const MobileOverlayShell: React.FC<MobileOverlayShellProps> = ({
  presentation,
  overlayProgress,
  onDismiss,
  children,
}) => {
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const dismissingRef = useRef(false);

  // Edge swipe-back touch tracking (push mode)
  const edgeTouchRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    active: boolean;
    lockedOut: boolean;
  } | null>(null);

  // Pull-down card shrink touch tracking (modal mode)
  const pullTouchRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    active: boolean;
    lockedOut: boolean;
  } | null>(null);

  // Animate underlying progress smoothly on mount / unmount
  useEffect(() => {
    dismissingRef.current = false;
    dragX.set(0);
    dragY.set(0);
    const controls = animate(overlayProgress, 1, NOTION_SPRINGS.iosPush);
    return () => {
      controls.stop();
      animate(overlayProgress, 0, { duration: 0.22, ease: [0.22, 1, 0.36, 1] });
    };
  }, [overlayProgress, dragX, dragY]);

  // Modal pull-down visual transforms (Video 02:03-02:07)
  const modalScale = useTransform(dragY, [0, 300], [1, 0.83]);
  const modalRadius = useTransform(dragY, [0, 96], [0, 30]);
  const modalY = useTransform(dragY, (v) => (v > 0 ? v * 0.82 : 0));

  // Push edge-swipe handlers
  const handlePushTouchStart = (e: React.TouchEvent) => {
    if (presentation !== 'push' || dismissingRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    // Left 38px edge zone matches native iOS interactivePopGestureRecognizer
    if (t.clientX <= 38) {
      edgeTouchRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: performance.now(),
        active: false,
        lockedOut: false,
      };
    } else {
      edgeTouchRef.current = null;
    }
  };

  const handlePushTouchMove = (e: React.TouchEvent) => {
    const st = edgeTouchRef.current;
    if (!st || st.lockedOut || dismissingRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;

    if (!st.active) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > dx) {
        st.lockedOut = true;
        return;
      }
      if (dx > 8 && dx > Math.abs(dy) * 1.15) {
        st.active = true;
      } else {
        return;
      }
    }

    const clamped = Math.max(0, dx);
    const width = window.innerWidth || 390;
    dragX.set(clamped);
    overlayProgress.set(Math.max(0, Math.min(1, 1 - clamped / width)));
  };

  const handlePushTouchEnd = (e: React.TouchEvent) => {
    const st = edgeTouchRef.current;
    edgeTouchRef.current = null;
    if (!st || !st.active || dismissingRef.current) return;

    const t = e.changedTouches[0];
    const dx = Math.max(0, (t?.clientX ?? st.startX) - st.startX);
    const elapsed = Math.max(16, performance.now() - st.startTime);
    const velocityX = (dx / elapsed) * 1000;
    const width = window.innerWidth || 390;

    if (dx > width * 0.3 || velocityX > 460) {
      dismissingRef.current = true;
      animate(overlayProgress, 0, { duration: 0.2, ease: [0.22, 1, 0.36, 1] });
      animate(dragX, width, {
        ...NOTION_SPRINGS.iosPush,
        velocity: velocityX,
        onComplete: () => onDismiss(),
      });
    } else {
      animate(dragX, 0, NOTION_SPRINGS.iosSnapBack);
      animate(overlayProgress, 1, NOTION_SPRINGS.iosSnapBack);
    }
  };

  // Modal pull-down handlers (passed to AiChatPanel header / top boundary)
  const modalPullHandlers: ModalPullHandlers = {
    onTouchStart: (e) => {
      if (presentation !== 'modal' || dismissingRef.current || e.touches.length !== 1) return;
      const t = e.touches[0];
      pullTouchRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        startTime: performance.now(),
        active: false,
        lockedOut: false,
      };
    },
    onTouchMove: (e) => {
      const st = pullTouchRef.current;
      if (!st || st.lockedOut || dismissingRef.current || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - st.startX;
      const dy = t.clientY - st.startY;

      if (!st.active) {
        if (Math.abs(dx) > 14 && Math.abs(dx) > dy) {
          st.lockedOut = true;
          return;
        }
        if (dy > 8 && dy > Math.abs(dx) * 1.1) {
          st.active = true;
        } else {
          return;
        }
      }

      const clamped = Math.max(0, dy);
      dragY.set(clamped);
      overlayProgress.set(Math.max(0, Math.min(1, 1 - clamped / 320)));
    },
    onTouchEnd: (e) => {
      const st = pullTouchRef.current;
      pullTouchRef.current = null;
      if (!st || !st.active || dismissingRef.current) return;

      const t = e.changedTouches[0];
      const dy = Math.max(0, (t?.clientY ?? st.startY) - st.startY);
      const elapsed = Math.max(16, performance.now() - st.startTime);
      const velocityY = (dy / elapsed) * 1000;

      if (dy > 110 || velocityY > 520) {
        dismissingRef.current = true;
        const height = window.innerHeight || 844;
        animate(overlayProgress, 0, { duration: 0.22, ease: [0.22, 1, 0.36, 1] });
        animate(dragY, height * 0.65, {
          ...NOTION_SPRINGS.iosSheet,
          velocity: velocityY,
          onComplete: () => onDismiss(),
        });
      } else {
        animate(dragY, 0, NOTION_SPRINGS.iosSheet);
        animate(overlayProgress, 1, NOTION_SPRINGS.iosSheet);
      }
    },
  };

  if (presentation === 'modal') {
    return (
      <motion.div
        initial={{ y: '100%', scale: 0.94, borderRadius: 28 }}
        animate={{ y: 0, scale: 1, borderRadius: 0 }}
        exit={{ y: '100%', scale: 0.92, borderRadius: 28, opacity: 0.85 }}
        transition={NOTION_SPRINGS.iosSheet}
        style={{
          height: 'var(--app-height, 100dvh)',
          y: modalY,
          scale: modalScale,
          borderRadius: modalRadius,
        }}
        className="fixed inset-0 z-40 flex flex-col overflow-hidden bg-[#FFFFFF] dark:bg-[#191919] shadow-[0_18px_56px_rgba(0,0,0,0.22)] will-change-transform origin-bottom"
      >
        {children(modalPullHandlers)}
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ x: '100%' }}
      animate={{ x: 0 }}
      exit={{ x: '100%' }}
      transition={NOTION_SPRINGS.iosPush}
      onTouchStart={handlePushTouchStart}
      onTouchMove={handlePushTouchMove}
      onTouchEnd={handlePushTouchEnd}
      onTouchCancel={handlePushTouchEnd}
      style={{
        height: 'var(--app-height, 100dvh)',
        x: dragX,
      }}
      className="fixed inset-0 z-40 flex flex-col bg-[#FFFFFF] dark:bg-[#191919] shadow-[-12px_0_32px_rgba(0,0,0,0.16)] dark:shadow-[-12px_0_36px_rgba(0,0,0,0.48)] will-change-transform"
    >
      {children(modalPullHandlers)}
    </motion.div>
  );
};
